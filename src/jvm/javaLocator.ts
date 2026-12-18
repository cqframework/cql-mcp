import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { log } from '../log.js';

export const REQUIRED_JDK_VERSION = 17;

/**
 * Upper bound for one `java -version` probe. Generous because a cold JVM start on a busy CI runner
 * or a slow disk can take well over 15 s; it exists so that a hung `java` (a broken JAVA_HOME, a
 * wrapper script waiting on input) cannot block start-up indefinitely.
 */
export const JAVA_PROBE_TIMEOUT_MS = 30_000;

/** The subset of `spawnSync` the probe uses; injectable so tests need no real (slow) process. */
export type JavaProbeSpawn = (
  command: string,
  args: string[],
  options: { encoding: 'utf8'; timeout: number },
) => { stdout?: string | null; stderr?: string | null; error?: Error };

export interface JavaProbeOptions {
  spawn?: JavaProbeSpawn;
  timeoutMs?: number;
}

export interface JavaRuntime {
  javaPath: string;
  version: number;
}

export function javaExecutableName(): string {
  return process.platform === 'win32' ? 'java.exe' : 'java';
}

export function collectJavaCandidates(javaHome?: string): string[] {
  const exe = javaExecutableName();
  const candidates: string[] = [];
  const home = javaHome ?? process.env.JAVA_HOME;
  if (home) {
    candidates.push(path.join(home, 'bin', exe));
  }
  candidates.push(exe);
  return candidates;
}

export function resolveJavaBinary(bin: string, pathEnv?: string): string | null {
  // Host-native (ADR-0003): path.basename understands both separators on Windows, only '/' on POSIX.
  const isPathForm = path.basename(bin) !== bin;
  if (isPathForm) {
    return fs.existsSync(bin) ? path.resolve(bin) : null;
  }
  return whichInPath(bin, pathEnv ?? process.env.PATH);
}

export function whichInPath(bin: string, pathEnv: string | undefined): string | null {
  if (!pathEnv) {
    return null;
  }
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, bin);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function readJavaMajorVersion(javaBinary: string, opts: JavaProbeOptions = {}): number | null {
  const spawn = opts.spawn ?? spawnSync;
  const timeoutMs = opts.timeoutMs ?? JAVA_PROBE_TIMEOUT_MS;
  const res = spawn(javaBinary, ['-version'], { encoding: 'utf8', timeout: timeoutMs });
  if (res.error) {
    // Node reports a spawnSync timeout as an error with code ETIMEDOUT (the child is killed).
    if ((res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
      log.warn(`Java probe timed out after ${timeoutMs} ms; skipping this candidate`, { javaBinary });
    }
    return null;
  }
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  return parseJavaMajorVersion(output);
}

export function parseJavaMajorVersion(versionOutput: string): number | null {
  const match = versionOutput.match(/(?:openjdk\s+version|java\s+version|version)\s*"(\d+)(?:\.(\d+))?/i);
  if (!match) {
    return null;
  }
  const major = parseInt(match[1], 10);
  if (major === 1 && match[2] !== undefined) {
    return parseInt(match[2], 10);
  }
  return major;
}

export function findJavaRuntime(
  javaHomeOverride?: string,
  probe: JavaProbeOptions & { candidates?: string[] } = {},
): JavaRuntime | null {
  const candidates = probe.candidates ?? collectJavaCandidates(javaHomeOverride);
  for (const candidate of candidates) {
    const resolved = resolveJavaBinary(candidate);
    if (!resolved) {
      continue;
    }
    const version = readJavaMajorVersion(resolved, probe);
    if (version !== null && version >= REQUIRED_JDK_VERSION) {
      return { javaPath: resolved, version };
    }
  }
  return null;
}