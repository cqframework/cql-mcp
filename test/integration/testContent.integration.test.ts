import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CqlLsProcess } from '../../src/jvm/cqlLsProcess.js';
import { findJavaRuntime } from '../../src/jvm/javaLocator.js';
import { DapSession } from '../../src/dap/dapSession.js';
import { runSuiteTool } from '../../src/tools/testPipelineTools.js';
import { validateTool } from '../../src/tools/validateTool.js';
import type { McpContext } from '../../src/tools/defs.js';
import { fixedRuntime } from '../helpers/fixedRuntime.js';

// Runs the cql-mcp tools against the shared cql-test-content project, pinned as the
// `test/content` submodule. Expected values come from test/content/EXPECTED.md.
// https://github.com/cqframework/cql-test-content/blob/main/docs/adr/0001-shared-test-content-as-pinned-submodule.md

function findJar(): string | null {
  const envJar = process.env.CQL_LS_JAR_PATH;
  if (envJar && fs.existsSync(envJar)) {
    return envJar;
  }
  const candidates = [
    path.resolve(process.cwd(), '..', 'vscode-cql', 'dist', 'java-support', 'jars'),
    path.resolve(process.cwd(), 'dist', 'java-support', 'jars'),
  ];
  for (const dir of candidates) {
    if (!fs.existsSync(dir)) {
      continue;
    }
    const found = fs.readdirSync(dir).find((f) => f.startsWith('cql-ls-server-') && f.endsWith('.jar'));
    if (found) {
      return path.join(dir, found);
    }
  }
  return null;
}

const projectRoot = process.cwd();
const contentRoot = path.join(projectRoot, 'test', 'content');
const LOGBACK_FILE =
  process.env.CQL_MCP_LOGBACK_FILE ??
  path.resolve(projectRoot, '..', 'cql-language-server', 'ls', 'server', 'src', 'main', 'resources', 'logback.xml');

interface CaseResult {
  patientId: string;
  status: string;
  errors: string[];
  expressions: Array<{ name: string; value: string }>;
}
interface SuiteResult {
  cases: CaseResult[];
  counts: { total: number; passed: number; failed: number };
  parametersApplied: Array<{ name: string; value: string; source: string }>;
}
interface ValidateResult {
  errorCount: number;
  warningCount: number;
}

const cqlDir = path.join(contentRoot, 'input', 'cql');
const configPath = path.join(contentRoot, 'input', 'tests', 'config.jsonc');

describe('cql-test-content integration (real JVM)', () => {
  const java = findJavaRuntime(process.env.JAVA_HOME);
  const jar = findJar();
  const available = java !== null && jar !== null && fs.existsSync(path.join(contentRoot, 'ig.ini'));

  let proc: CqlLsProcess | null = null;
  let ctx: McpContext | null = null;
  // Run results go here, not into test/content (keeps the submodule clean).
  let runStore: string;

  before(async function () {
    if (!available) {
      this.skip();
      return;
    }
    runStore = fs.mkdtempSync(path.join(os.tmpdir(), 'test-content-runs-'));
    proc = new CqlLsProcess({
      runtime: fixedRuntime(java!.javaPath, jar!),
      workspacePath: contentRoot,
      logbackConfigFile: LOGBACK_FILE,
    });
    ctx = {
      process: proc,
      debugSession: {} as DapSession,
      runtime: fixedRuntime(java!.javaPath, jar!, java!.version),
      workspaceRoot: contentRoot,
    };
    await proc.ensureReady();
  });

  after(async () => {
    await proc?.stop();
    if (runStore) {
      fs.rmSync(runStore, { recursive: true, force: true });
    }
  });

  function runSuite(library: string, suiteRootRel: string, extra: Record<string, unknown> = {}): Promise<SuiteResult> {
    return runSuiteTool.handler(ctx!, {
      cqlFile: path.join(cqlDir, `${library}.cql`),
      suiteRoot: path.join(contentRoot, suiteRootRel),
      suiteName: library,
      configPath,
      workspaceRoot: runStore,
      ...extra,
    }) as Promise<SuiteResult>;
  }

  describe('cql_validate', () => {
    it('compiles every library cleanly except CompileErrorSample', async function () {
      if (!available) return this.skip();
      const libs = fs
        .readdirSync(cqlDir)
        .filter((f) => f.endsWith('.cql'))
        .map((f) => f.replace(/\.cql$/, ''));
      expect(libs).to.include('FHIRHelpers');
      for (const lib of libs.filter((l) => l !== 'CompileErrorSample')) {
        const r = (await validateTool.handler(ctx!, {
          cqlFile: path.join(cqlDir, `${lib}.cql`),
          timeoutMs: 15000,
        })) as ValidateResult;
        expect(r.errorCount, `${lib} errors`).to.equal(0);
      }
    });

    it('reports 8 errors and 3 warnings for CompileErrorSample', async function () {
      if (!available) return this.skip();
      const r = (await validateTool.handler(ctx!, {
        cqlFile: path.join(cqlDir, 'CompileErrorSample.cql'),
        timeoutMs: 15000,
      })) as ValidateResult;
      expect(r.errorCount).to.equal(8);
      expect(r.warningCount).to.equal(3);
    });
  });

  describe('cql_test_run_suite', () => {
    it('CMS10FHIRSampleScreening: 6 pass and defines match each MeasureReport', async function () {
      if (!available) return this.skip();
      const lib = 'CMS10FHIRSampleScreening';
      const r = await runSuite(lib, 'input/tests/measure');
      expect(r.counts).to.include({ passed: 6, failed: 0 });
      const defineFor: Record<string, string> = {
        'initial-population': 'Initial Population',
        denominator: 'Denominator',
        'denominator-exclusion': 'Denominator Exclusions',
        numerator: 'Numerator',
      };
      for (const c of r.cases) {
        const dir = path.join(contentRoot, 'input', 'tests', 'measure', lib, c.patientId);
        const mrFile = fs.readdirSync(dir).find((f) => f.startsWith('MeasureReport-'))!;
        const mr = JSON.parse(fs.readFileSync(path.join(dir, mrFile), 'utf8'));
        for (const pop of mr.group[0].population as Array<{ code: { coding: Array<{ code: string }> }; count: number }>) {
          const code = pop.code.coding[0].code;
          const value = c.expressions.find((e) => e.name === defineFor[code])?.value;
          expect(value, `${c.patientId} ${code}`).to.equal(pop.count > 0 ? 'true' : 'false');
        }
      }
    });

    it('CMS10FHIRSampleScreening: case 5 takes its Measurement Period from the test case tier', async function () {
      if (!available) return this.skip();
      const r = await runSuite('CMS10FHIRSampleScreening', 'input/tests/measure', {
        excludeTestCases: [
          '001f050d-a754-46db-af9d-ef6c71f41711',
          '07a9d0b9-c0a5-445f-8e45-366bae0cda95',
          '3b653007-c64c-4fed-951c-e8469b92e87b',
          '494d7c79-06fa-4d04-b075-f9b291acb76b',
          'ed0980e0-d548-4411-91f5-eae9f57862cc',
        ],
      });
      expect(r.cases.map((c) => c.patientId)).to.deep.equal(['7050aaee-eadf-48f8-94f1-29bb335b2114']);
      const period = r.parametersApplied.find((p) => p.name === 'Measurement Period');
      expect(period?.source).to.equal('config-test-case');
    });

    it('CMS2FHIRSampleDebug: 3 pass', async function () {
      if (!available) return this.skip();
      const r = await runSuite('CMS2FHIRSampleDebug', 'input/tests/measure');
      expect(r.counts).to.include({ passed: 3, failed: 0 });
    });

    describe('ParametersSample', () => {
      const cases = [
        '5b6c1a10-3d2e-4f71-9a01-0a1b2c3d4e01',
        '5b6c1a10-3d2e-4f71-9a01-0a1b2c3d4e02',
        '5b6c1a10-3d2e-4f71-9a01-0a1b2c3d4e03',
        '5b6c1a10-3d2e-4f71-9a01-0a1b2c3d4e04',
      ];
      // Source per case, from EXPECTED.md "Parameter source matrix".
      // G global, L library, T test case, D default (absent from parametersApplied).
      const matrix: Record<string, string> = {
        Enabled: 'LLLL',
        Threshold: 'LTLT',
        'Big Count': 'LLLL',
        Ratio: 'LLLL',
        Label: 'LTTT',
        'Start Date': 'LLLL',
        'Start Instant': 'DDTD',
        'Opening Time': 'DDTD',
        Dose: 'DTDD',
        'Primary Code': 'DDTD',
        'Primary Concept': 'DDTD',
        'Age Band': 'LLLL',
        'Date Window': 'DDTD',
        'Instant Window': 'DDTD',
        'Allowed Labels': 'LLLL',
        'Allowed Counts': 'DDTD',
        Settings: 'DDTD',
        'Global Only Note': 'GGGG',
        'Never Overridden': 'DDDD',
        'No Default': 'DDDD',
      };
      const sourceName: Record<string, string> = {
        G: 'config-global',
        L: 'config-library',
        T: 'config-test-case',
      };

      it('suite passes 4 of 4', async function () {
        if (!available) return this.skip();
        const r = await runSuite('ParametersSample', 'input/tests/library');
        expect(r.counts).to.include({ passed: 4, failed: 0 });
      });

      cases.forEach((patientId, i) => {
        it(`case ${i + 1}: one parameter source per tier`, async function () {
          if (!available) return this.skip();
          const r = await runSuite('ParametersSample', 'input/tests/library', {
            excludeTestCases: cases.filter((c) => c !== patientId),
          });
          expect(r.cases.map((c) => c.patientId)).to.deep.equal([patientId]);
          const actual = new Map(r.parametersApplied.map((p) => [p.name, p.source]));
          for (const [name, tiers] of Object.entries(matrix)) {
            const want = tiers[i];
            expect(actual.get(name), `${name} in case ${i + 1}`).to.equal(want === 'D' ? undefined : sourceName[want]);
          }
        });
      });
    });

    it('ValidationSample: 11 pass, 1 fails (malformed JSON)', async function () {
      if (!available) return this.skip();
      const r = await runSuite('ValidationSample', 'input/tests/library');
      expect(r.counts).to.include({ passed: 11, failed: 1 });
    });

    it('RuntimeErrorSample: 1 pass, 5 fail with the singleton error', async function () {
      if (!available) return this.skip();
      const r = await runSuite('RuntimeErrorSample', 'input/tests/library');
      expect(r.counts).to.include({ passed: 1, failed: 5 });
      const c = r.cases.find((x) => x.patientId === '7c3e9d10-5a4b-4e62-8b01-0a1b2c3d5f02');
      expect(c?.errors.join('\n')).to.contain('Expected a list with at most one element');
    });

    it('CompileErrorSample: 0 pass, 1 fails', async function () {
      if (!available) return this.skip();
      const r = await runSuite('CompileErrorSample', 'input/tests/library');
      expect(r.counts).to.include({ passed: 0, failed: 1 });
    });

    it('FormattingSample: 1 passes', async function () {
      if (!available) return this.skip();
      const r = await runSuite('FormattingSample', 'input/tests/library');
      expect(r.counts).to.include({ passed: 1, failed: 0 });
    });

    it('FlatLayoutSample: 1 passes with suiteRoot input/tests', async function () {
      if (!available) return this.skip();
      const r = await runSuite('FlatLayoutSample', 'input/tests');
      expect(r.counts).to.include({ passed: 1, failed: 0 });
    });

    it('StandardLayoutSample: 1 passes with suiteRoot input/tests/PlanDefinition', async function () {
      if (!available) return this.skip();
      const r = await runSuite('StandardLayoutSample', 'input/tests/PlanDefinition');
      expect(r.counts).to.include({ passed: 1, failed: 0 });
    });
  });
});
