import * as path from 'node:path';
import type { CqlLsProcess } from '../jvm/cqlLsProcess.js';
import { diffRunsOrNoPrevious } from '../testPipeline/diff.js';
import type { RunRecord } from '../testPipeline/testCaseModel.js';
import {
  listRuns as resultStoreListRuns,
  loadRun as resultStoreLoadRun,
  loadPointedRun,
  readLatestPointer,
  readPreviousPointer,
} from '../testPipeline/resultStore.js';
import { runFile, runSuite } from '../testPipeline/suiteRunner.js';
import type { Tool } from './defs.js';
import { z } from 'zod';
import { cqlParametersSchema } from './schemas.js';
import { READ_ONLY, STATEFUL } from './annotations.js';

// Shared by both run tools so callers read the status the way it is computed (suiteRunner.toCaseResult).
const CASE_STATUS_NOTE =
  'Case status: passed = evaluated with no Error entries; failed = the language server returned Error ' +
  'entries (e.g. compile errors); errored = the language server crashed on this case; skipped = not run ' +
  'after a crash. Status is NOT a comparison against expected results (MeasureReport / TestCaseResult).';

const IG_DEFAULTS_NOTE =
  'For a cqlFile in the IG Publisher default layout (<root>/input/cql/*.cql with an ig.ini at <root> or ' +
  'above), rootDir, terminologyUri and optionsPath default to <root> and the default-layout paths ' +
  '<root>/input/vocabulary/valueset and <root>/input/cql/cql-options.json; explicit arguments override.';

function ensureDeps(process: CqlLsProcess, workspaceRoot: string) {
  return { process, workspaceRoot };
}

export const runFileTool: Tool = {
  name: 'cql_test_run_file',
  description:
    'Run a single CQL file against one or more context values (one library request per value), ' +
    'persist the result, and update the latest/previous pointer for the suite. ' +
    'Returns the persisted RunRecord (counts + per-case results). Patient data is only read when modelUri ' +
    'is set (use cql_test_run_suite for test-case folders). ' +
    IG_DEFAULTS_NOTE +
    ' ' +
    CASE_STATUS_NOTE,
  annotations: STATEFUL,
  inputSchema: {
    cqlFile: z.string().min(1).describe('Path to the .cql file to execute'),
    fhirVersion: z.string().default('R4').describe('FHIR version, e.g. R4 (default R4)'),
    contextValues: z
      .array(z.string())
      .optional()
      .describe('Patient/context values to run against (one library request per value)'),
    parameters: cqlParametersSchema.optional(),
    terminologyUri: z.string().optional(),
    optionsPath: z.string().optional(),
    rootDir: z.string().optional(),
    libraryVersion: z.string().optional(),
    modelUri: z
      .string()
      .optional()
      .describe('Directory of FHIR resources (e.g. one test-case folder) to evaluate against.'),
    suiteName: z
      .string()
      .optional()
      .describe('Logical suite name. Defaults to the CQL file stem. Used to group runs in listings and diffs.'),
    workspaceRoot: z
      .string()
      .optional()
      .describe('Workspace root under which .cql-debug/test-runs is stored. Defaults to MCP CWD.'),
  },
  handler: async (ctx, args) => {
    const cqlFile = path.resolve(args.cqlFile as string);
    const workspaceRoot = (args.workspaceRoot as string | undefined) ?? ctx.workspaceRoot;
    return runFile(ensureDeps(ctx.process, workspaceRoot), {
      cqlFile,
      fhirVersion: (args.fhirVersion as string | undefined) ?? 'R4',
      contextValues: (args.contextValues as string[] | undefined) ?? [],
      parameters: args.parameters as Array<{ name: string; type?: string; value: string }> | undefined,
      terminologyUri: args.terminologyUri as string | undefined,
      optionsPath: args.optionsPath as string | undefined,
      rootDir: args.rootDir as string | undefined,
      libraryVersion: (args.libraryVersion as string | null | undefined) ?? null,
      suiteName: args.suiteName as string | undefined,
      modelUri: args.modelUri ? path.resolve(args.modelUri as string) : undefined,
    });
  },
};

export const runSuiteTool: Tool = {
  name: 'cql_test_run_suite',
  description:
    'Discover test cases under `<suiteRoot>/<suiteName>/<patient-uuid>/` (Layout A), merge per-case ' +
    'parameters from a config.jsonc file (with caller-supplied exclusions unioned in), run each case, ' +
    'persist the result, and update the latest/previous pointer. The `shared` directory is always excluded. ' +
    "Each case is evaluated against its own folder's FHIR resources. " +
    IG_DEFAULTS_NOTE +
    ' ' +
    CASE_STATUS_NOTE,
  annotations: STATEFUL,
  inputSchema: {
    cqlFile: z.string().min(1).describe('Path to the .cql library file'),
    suiteRoot: z
      .string()
      .min(1)
      .describe(
        'Parent directory containing one subdirectory per library/suite (Layout A: each subdirectory contains test-case dirs).',
      ),
    suiteName: z
      .string()
      .min(1)
      .describe('Suite (library) name — selects the subdirectory under suiteRoot.'),
    configPath: z
      .string()
      .optional()
      .describe(
        'Optional path to a .jsonc config file. Loads .jsonc preferentially over .json if both exist at the same path.',
      ),
    excludeTestCases: z
      .array(z.string())
      .optional()
      .describe('Test case (subdirectory) names to exclude; unioned with config.testCasesToExclude.'),
    fhirVersion: z.string().default('R4').describe('FHIR version (default R4)'),
    rootDir: z.string().optional().describe('IG project root. Defaults to the IG root of cqlFile.'),
    terminologyUri: z
      .string()
      .optional()
      .describe('Terminology directory. Defaults to <IG root>/input/vocabulary/valueset.'),
    optionsPath: z
      .string()
      .optional()
      .describe('cql-options file. Defaults to <IG root>/input/cql/cql-options.json.'),
    workspaceRoot: z
      .string()
      .optional()
      .describe('Workspace root under which .cql-debug/test-runs is stored. Defaults to MCP CWD.'),
  },
  handler: async (ctx, args) => {
    const cqlFile = path.resolve(args.cqlFile as string);
    const suiteRoot = path.resolve(args.suiteRoot as string);
    const suiteName = args.suiteName as string;
    const configPath = args.configPath ? path.resolve(args.configPath as string) : null;
    const workspaceRoot = (args.workspaceRoot as string | undefined) ?? ctx.workspaceRoot;
    return runSuite(ensureDeps(ctx.process, workspaceRoot), {
      cqlFile,
      fhirVersion: (args.fhirVersion as string | undefined) ?? 'R4',
      suiteRoot,
      suiteName,
      configPath,
      excludeTestCases: args.excludeTestCases as string[] | undefined,
      rootDir: args.rootDir as string | undefined,
      terminologyUri: args.terminologyUri as string | undefined,
      optionsPath: args.optionsPath as string | undefined,
    });
  },
};

export const listRunsTool: Tool = {
  name: 'cql_test_list_runs',
  description:
    'List previously persisted test runs (newest-first). Optionally filter by suite and limit the count.',
  annotations: READ_ONLY,
  inputSchema: {
    suiteName: z.string().optional().describe('Suite (library) name. Filters to runs of this suite only.'),
    limit: z.number().int().min(1).max(1000).optional().describe('Maximum number of runs to return'),
    workspaceRoot: z
      .string()
      .optional()
      .describe('Workspace root under which .cql-debug/test-runs is stored. Defaults to MCP CWD.'),
  },
  handler: async (ctx, args) => {
    const workspaceRoot = (args.workspaceRoot as string | undefined) ?? ctx.workspaceRoot;
    return {
      runs: resultStoreListRuns(workspaceRoot, {
        suiteName: args.suiteName as string | undefined,
        limit: args.limit as number | undefined,
      }),
    };
  },
};

interface DiffArgs {
  runA?: string;
  runB?: string;
  suiteName: string;
  workspaceRoot: string;
}

export const diffTool: Tool = {
  name: 'cql_test_diff',
  description:
    'Diff two persisted runs for the same suite. Either provide two hash-or-timestamp strings via runA/runB, ' +
    'or pass "latest"/"previous" to use the pointer files for the suite. If no previous run has been recorded, ' +
    'returns a no_previous_run status (not an error).',
  annotations: READ_ONLY,
  inputSchema: {
    suiteName: z.string().describe('Suite (library) name. Required. Suite whose runs should be diffed.'),
    runA: z
      .string()
      .describe(
        'Hash prefix (8+ chars) or timestamp (or timestamp prefix) of the first run, as listed by cql_test_list_runs ' +
          '(ISO form with ":" and "." also accepted, any case). Use "latest" or "previous" to use pointer files (preferred; hash prefixes are ambiguous once a suite has been re-run).',
      ),
    runB: z
      .string()
      .describe(
        'Hash prefix (8+ chars) or timestamp (or timestamp prefix) of the second run, as listed by cql_test_list_runs ' +
          '(ISO form with ":" and "." also accepted, any case). Use "latest" or "previous" to use pointer files (preferred; hash prefixes are ambiguous once a suite has been re-run).',
      ),
    workspaceRoot: z
      .string()
      .optional()
      .describe('Workspace root under which .cql-debug/test-runs is stored. Defaults to MCP CWD.'),
  },
  handler: async (ctx, args) => {
    const suiteName = args.suiteName as string;
    const workspaceRoot = (args.workspaceRoot as string | undefined) ?? ctx.workspaceRoot;

    const refA = (args.runA as string).trim();
    const refB = (args.runB as string).trim();

    // Only the pointer keywords are case-insensitive here; hashes and timestamps go to loadRun
    // as given, which does its own case-insensitive matching.
    // `latest`/`previous` resolve through the pointer (hash + timestamp), because re-runs of a suite
    // share one hash. Anything else is a hash or timestamp ref for loadRun.
    const loadRef = (ref: string): { run: RunRecord | null; label: string; noPointer: boolean } => {
      const keyword = ref.toLowerCase();
      if (keyword === 'latest' || keyword === 'previous') {
        const ptr =
          keyword === 'latest'
            ? readLatestPointer(workspaceRoot, suiteName)
            : readPreviousPointer(workspaceRoot, suiteName);
        if (!ptr) return { run: null, label: ref, noPointer: true };
        const label = ptr.timestamp ? `${ptr.hash.slice(0, 8)}@${ptr.timestamp}` : ptr.hash.slice(0, 8);
        return { run: loadPointedRun(workspaceRoot, ptr), label, noPointer: false };
      }
      return { run: resultStoreLoadRun(workspaceRoot, ref), label: ref.slice(0, 8), noPointer: false };
    };

    const a = loadRef(refA);
    const b = loadRef(refB);
    if (a.noPointer || b.noPointer) {
      return {
        status: 'no_previous_run' as const,
        suite: suiteName,
        message: a.noPointer
          ? `No previous run found for ref "${args.runA}" in suite "${suiteName}".`
          : `No previous run found for ref "${args.runB}" in suite "${suiteName}".`,
      };
    }

    const before = a.run;
    const after = b.run;
    if (!before || !after) {
      throw new Error(
        `Could not load both runs for suite "${suiteName}": ` +
          `runA=${a.label} ${before ? 'OK' : 'MISSING'}, ` +
          `runB=${b.label} ${after ? 'OK' : 'MISSING'}`,
      );
    }
    return diffRunsOrNoPrevious(suiteName, before, after);
  },
};

export function buildTestPipelineTools(): Tool[] {
  return [runFileTool, runSuiteTool, listRunsTool, diffTool];
}
