import * as fs from 'node:fs';
import * as path from 'node:path';
import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver-protocol';
import { VIEW_ELM } from '../lsp/lspCommands.js';
import { ensureWorkspaceFolder, syncCqlDocument } from '../lsp/documentSync.js';
import { z } from 'zod';
import type { Tool, McpContext } from './defs.js';
import { pathToUri } from '../workspace/paths.js';
import { READ_ONLY } from './annotations.js';

export interface FormattedDiagnostic {
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  code?: string | number;
}

function mapSeverity(sev?: DiagnosticSeverity): 'error' | 'warning' | 'info' | 'hint' {
  switch (sev) {
    case DiagnosticSeverity.Error:
      return 'error';
    case DiagnosticSeverity.Warning:
      return 'warning';
    case DiagnosticSeverity.Information:
      return 'info';
    case DiagnosticSeverity.Hint:
      return 'hint';
    default:
      return 'error';
  }
}

const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Tail of the validation queue. The language server debounces lints with one timer shared by all
 * files (200 ms), so a didChange to file B right after one to file A cancels A's lint and A's
 * diagnostics never arrive. Running validations one at a time keeps their syncs apart.
 */
let validationQueue: Promise<unknown> = Promise.resolve();

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = validationQueue.then(task, task);
  // The queue must keep going whether this task resolves or throws.
  validationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export const validateTool: Tool = {
  name: 'cql_validate',
  description:
    'Validates a CQL file or in-memory CQL content for syntax and type errors without executing patient bundles, returning compiler diagnostics and translation errors. If the compiler does not answer within timeoutMs, the result has timedOut: true and valid: null (unknown, not valid): retry with a larger timeoutMs.',
  annotations: READ_ONLY,
  inputSchema: {
    cqlFile: z.string().min(1).describe('Path to the .cql file'),
    content: z
      .string()
      .optional()
      .describe(
        'Optional in-memory CQL content to validate without saving to disk. Overrides file contents on disk.',
      ),
    timeoutMs: z
      .number()
      .default(DEFAULT_TIMEOUT_MS)
      .describe(
        'Maximum milliseconds to wait for compiler diagnostics. Defaults to 30000. Returns as soon as diagnostics arrive; large libraries with includes can take over 10 seconds on a cold compile.',
      ),
    quiescenceMs: z
      .number()
      .default(100)
      .describe('Milliseconds of quiet time after receiving diagnostics before settling. Defaults to 100.'),
  },
  handler: (ctx: McpContext, args: Record<string, unknown>) => runExclusive(() => validate(ctx, args)),
};

async function validate(ctx: McpContext, args: Record<string, unknown>) {
  const cqlFile = path.resolve(args.cqlFile as string);
  const inMemoryContent = args.content as string | undefined;

  if (inMemoryContent && inMemoryContent.length > 5 * 1024 * 1024) {
    throw new Error('content exceeds maximum size limit of 5MB');
  }

  if (!inMemoryContent && !fs.existsSync(cqlFile)) {
    throw new Error(`CQL file not found: ${cqlFile}`);
  }

  const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : DEFAULT_TIMEOUT_MS;
  const quiescenceMs = typeof args.quiescenceMs === 'number' ? args.quiescenceMs : 100;

  await ctx.process.ensureReady();
  const client = ctx.process.lspClient;

  ensureWorkspaceFolder(client, cqlFile);

  // 1. Sync document (with in-memory override if provided). This marks the file's cached
  //    diagnostics stale, so the wait below only accepts diagnostics for this content.
  syncCqlDocument(client, cqlFile, inMemoryContent);

  // 2. Start waiting for publishDiagnostics to arrive and settle
  const diagnosticsPromise = client.waitForDiagnostics(cqlFile, timeoutMs, quiescenceMs);

  // 3. Trigger compilation via VIEW_ELM as a concurrent verification
  let elmError: string | null = null;
  let elmNoLibrary = false;
  try {
    // The language server returns null (not an error) when the source did not compile to a library.
    elmNoLibrary = (await ctx.process.executeCommand(VIEW_ELM, [pathToUri(cqlFile), 'json'])) === null;
  } catch (err) {
    elmError = err instanceof Error ? err.message : String(err);
  }

  // 4. Gather diagnostics
  const { diagnostics: rawDiagnostics, timedOut } = await diagnosticsPromise;

  const formatted: FormattedDiagnostic[] = rawDiagnostics.map((d) => {
    const msg = typeof d.message === 'string' ? d.message : (d.message as any)?.value ?? String(d.message);
    return {
      severity: mapSeverity(d.severity),
      message: msg,
      range: {
        start: { line: d.range.start.line + 1, character: d.range.start.character },
        end: { line: d.range.end.line + 1, character: d.range.end.character },
      },
      ...(d.code !== undefined ? { code: d.code } : {}),
    };
  });

  // If VIEW_ELM failed with an error not already captured in diagnostics, merge it
  if (elmError) {
    const alreadyReported = formatted.some((f) => f.message.includes(elmError!) || elmError!.includes(f.message));
    if (!alreadyReported) {
      formatted.push({
        severity: 'error',
        message: elmError,
        code: 'MERGED_FROM_VIEW_ELM',
        range: {
          start: { line: 1, character: 0 },
          end: { line: 1, character: 0 },
        },
      });
    }
  }

  // A null View ELM result means the language server could not produce a library. When it has
  // published no error for the current content, report one so `valid` is not true. If the wait
  // also timed out, this is still a definite failure (null is a real answer for this content, not
  // stale), so it wins: valid:false with timedOut:true. A timeout otherwise stays valid:null.
  if (elmNoLibrary && !formatted.some((f) => f.severity === 'error')) {
    formatted.push({
      severity: 'error',
      message: 'The library did not compile to ELM (View ELM returned no library).',
      code: 'NO_LIBRARY_FROM_VIEW_ELM',
      range: {
        start: { line: 1, character: 0 },
        end: { line: 1, character: 0 },
      },
    });
  }

  const errorCount = formatted.filter((d) => d.severity === 'error').length;
  const warningCount = formatted.filter((d) => d.severity === 'warning').length;

  if (timedOut && errorCount === 0) {
    return {
      cqlFile,
      valid: null,
      timedOut: true,
      note: `No diagnostics arrived within ${timeoutMs} ms, so validity is unknown. Retry with a larger timeoutMs.`,
      errorCount: 0,
      warningCount: 0,
      diagnostics: [],
    };
  }

  return {
    cqlFile,
    valid: errorCount === 0,
    timedOut,
    errorCount,
    warningCount,
    diagnostics: formatted,
  };
}
