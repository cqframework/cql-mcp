import { expect } from 'chai';
import { z } from 'zod';
import * as path from 'node:path';
import { DiagnosticSeverity } from 'vscode-languageserver-protocol';
import { validateTool } from '../../../src/tools/validateTool.js';
import type { McpContext } from '../../../src/tools/defs.js';
import { fixedRuntime } from '../../helpers/fixedRuntime.js';
import { invalidArgNames } from '../../helpers/toolsContract.js';

describe('tools/validateTool', () => {
  it('requires cqlFile (validated by the schema; see server.test.ts for the isError result)', () => {
    expect(invalidArgNames(validateTool, {})).to.deep.equal(['cqlFile']);
    expect(invalidArgNames(validateTool, { cqlFile: '' })).to.deep.equal(['cqlFile']);
  });

  it('throws an error if file does not exist and content is not provided', async () => {
    let error: Error | null = null;
    try {
      await validateTool.handler({} as McpContext, {
        cqlFile: '/does/not/exist/file.cql',
      });
    } catch (err) {
      error = err as Error;
    }
    expect(error?.message).to.include('CQL file not found');
  });

  it('validates in-memory content using mock LSP client', async () => {
    const notifications: Array<{ method: string; params: unknown }> = [];
    const mockClient = {
      sendNotification: (method: string, params: unknown) => {
        notifications.push({ method, params });
      },
      waitForDiagnostics: async () => ({
        timedOut: false,
        diagnostics: [
          {
            message: 'Unknown identifier "foo"',
            severity: DiagnosticSeverity.Error,
            range: {
              start: { line: 2, character: 4 },
              end: { line: 2, character: 7 },
            },
            code: 'ELM-001',
          },
          {
            message: 'Deprecated syntax',
            severity: DiagnosticSeverity.Warning,
            range: {
              start: { line: 1, character: 0 },
              end: { line: 1, character: 10 },
            },
          },
        ],
      }),
    };

    const mockProcess = {
      ensureReady: async () => {},
      lspClient: mockClient,
      executeCommand: async () => '{}',
    };

    const mockContext: McpContext = {
      process: mockProcess as any,
      debugSession: {} as any,
      runtime: fixedRuntime('/java', '/jar'),
      workspaceRoot: '/workspace',
    };

    const result = (await validateTool.handler(mockContext, {
      cqlFile: '/workspace/virtual.cql',
      content: 'library Virtual version \'1.0.0\'\ndefine "X": foo\n',
    })) as any;

    expect(result.valid).to.be.false;
    expect(result.errorCount).to.equal(1);
    expect(result.warningCount).to.equal(1);
    expect(result.diagnostics).to.have.length(2);
    expect(result.diagnostics[0]).to.deep.equal({
      severity: 'error',
      message: 'Unknown identifier "foo"',
      range: {
        start: { line: 3, character: 4 },
        end: { line: 3, character: 7 },
      },
      code: 'ELM-001',
    });
  });

  it('merges VIEW_ELM errors into diagnostics when not captured in publishDiagnostics', async () => {
    const mockClient = {
      sendNotification: () => {},
      waitForDiagnostics: async () => ({ diagnostics: [], timedOut: false }),
    };

    const mockProcess = {
      ensureReady: async () => {},
      lspClient: mockClient,
      executeCommand: async () => {
        throw new Error('Fatal compilation crash in ANTLR parser');
      },
    };

    const mockContext: McpContext = {
      process: mockProcess as any,
      debugSession: {} as any,
      runtime: fixedRuntime('/java', '/jar'),
      workspaceRoot: '/workspace',
    };

    const result = (await validateTool.handler(mockContext, {
      cqlFile: '/workspace/broken.cql',
      content: 'invalid cql content %%%',
    })) as any;

    expect(result.valid).to.be.false;
    expect(result.errorCount).to.equal(1);
    expect(result.diagnostics[0]?.message).to.include('Fatal compilation crash in ANTLR parser');
  });

  describe('freshness, timeouts and serialization', () => {
    const errorDiag = (message: string) => ({
      message,
      severity: DiagnosticSeverity.Error,
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 5 },
      },
    });

    interface Wait {
      diagnostics: any[];
      timedOut: boolean;
    }

    function makeCtx(opts: {
      waits?: Wait[];
      viewElm?: () => Promise<unknown>;
      events?: string[];
      onSync?: (file: string) => Promise<void> | void;
    }): { ctx: McpContext; syncs: string[] } {
      const syncs: string[] = [];
      const waits = [...(opts.waits ?? [])];
      const client = {
        sendNotification: (method: string, params: any) => {
          if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
            syncs.push(params.textDocument.uri);
            opts.events?.push(`sync:${path.basename(params.textDocument.uri)}`);
          }
        },
        waitForDiagnostics: async () => waits.shift() ?? { diagnostics: [], timedOut: false },
      };
      const proc = {
        ensureReady: async () => {},
        lspClient: client,
        executeCommand: opts.viewElm ?? (async () => '{}'),
      };
      return {
        ctx: {
          process: proc as any,
          debugSession: {} as any,
          runtime: fixedRuntime('/java', '/jar'),
          workspaceRoot: '/workspace',
        },
        syncs,
      };
    }

    const run = (ctx: McpContext, file: string, content: string, extra: Record<string, unknown> = {}) =>
      validateTool.handler(ctx, {
        cqlFile: path.resolve(file),
        content,
        ...extra,
      }) as Promise<any>;

    it('reports a timeout as valid:null with no diagnostics and a retry note', async () => {
      const { ctx } = makeCtx({ waits: [{ diagnostics: [], timedOut: true }] });
      const r = await run(ctx, '/workspace/slow.cql', 'define "X": 1', {
        timeoutMs: 1,
      });
      expect(r.timedOut).to.equal(true);
      expect(r.valid).to.equal(null);
      expect(r.diagnostics).to.deep.equal([]);
      expect(r.errorCount).to.equal(0);
      expect(r.warningCount).to.equal(0);
      expect(r.note).to.include('timeoutMs');
    });

    it('reports fresh error diagnostics as valid:false, timedOut:false', async () => {
      const { ctx } = makeCtx({
        waits: [{ diagnostics: [errorDiag('boom')], timedOut: false }],
      });
      const r = await run(ctx, '/workspace/bad.cql', 'define "X": nope');
      expect(r.valid).to.equal(false);
      expect(r.timedOut).to.equal(false);
      expect(r.errorCount).to.equal(1);
    });

    it('reports fresh empty diagnostics as valid:true, timedOut:false', async () => {
      const { ctx } = makeCtx({
        waits: [{ diagnostics: [], timedOut: false }],
      });
      const r = await run(ctx, '/workspace/ok.cql', 'define "X": 1');
      expect(r.valid).to.equal(true);
      expect(r.timedOut).to.equal(false);
    });

    it('adds NO_LIBRARY_FROM_VIEW_ELM when View ELM returns null and there are no errors', async () => {
      const { ctx } = makeCtx({ viewElm: async () => null });
      const r = await run(ctx, '/workspace/nolib.cql', 'garbage');
      expect(r.valid).to.equal(false);
      expect(r.diagnostics.map((d: any) => d.code)).to.deep.equal(['NO_LIBRARY_FROM_VIEW_ELM']);
    });

    it('does not duplicate the error when diagnostics already contain one and View ELM is null', async () => {
      const { ctx } = makeCtx({
        waits: [{ diagnostics: [errorDiag('boom')], timedOut: false }],
        viewElm: async () => null,
      });
      const r = await run(ctx, '/workspace/nolib2.cql', 'garbage');
      expect(r.errorCount).to.equal(1);
    });

    it('lets a null View ELM result turn a timeout into valid:false with timedOut:true', async () => {
      const { ctx } = makeCtx({
        waits: [{ diagnostics: [], timedOut: true }],
        viewElm: async () => null,
      });
      const r = await run(ctx, '/workspace/nolib3.cql', 'garbage');
      expect(r.valid).to.equal(false);
      expect(r.timedOut).to.equal(true);
      expect(r.diagnostics[0].code).to.equal('NO_LIBRARY_FROM_VIEW_ELM');
    });

    it("never returns a previous step's errors for fixed content (reporter scenario)", async () => {
      // The fake mirrors LspClient: a wait that times out yields no diagnostics, never the cache.
      const { ctx } = makeCtx({
        waits: [
          { diagnostics: [], timedOut: true }, // 1: broken, timeoutMs 1
          { diagnostics: [errorDiag('NoSuchFunction')], timedOut: false }, // 2: broken, 30000
          { diagnostics: [], timedOut: true }, // 3: fixed, timeoutMs 1
        ],
      });
      const file = '/workspace/Repro.cql';
      const s1 = await run(ctx, file, 'define "Broken": NoSuchFunction(1)', {
        timeoutMs: 1,
      });
      expect(s1.valid).to.equal(null);
      const s2 = await run(ctx, file, 'define "Broken": NoSuchFunction(1)', {
        timeoutMs: 30000,
      });
      expect(s2.valid).to.equal(false);
      expect(s2.errorCount).to.equal(1);
      const s3 = await run(ctx, file, 'define "Fixed": 1', { timeoutMs: 1 });
      expect(s3.valid).to.equal(null);
      expect(s3.diagnostics).to.deep.equal([]);
    });

    it('defaults timeoutMs to 30000 in the schema', () => {
      expect(z.object(validateTool.inputSchema).parse({ cqlFile: 'a.cql' }).timeoutMs).to.equal(30000);
    });

    it('runs concurrent validations one at a time', async () => {
      const events: string[] = [];
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => (releaseFirst = r));
      let calls = 0;
      const { ctx } = makeCtx({
        events,
        viewElm: async () => {
          if (calls++ === 0) {
            await gate; // first validation stays in flight
          }
          return '{}';
        },
      });
      const first = run(ctx, '/workspace/First.cql', 'define "A": 1');
      const second = run(ctx, '/workspace/Second.cql', 'define "B": 2');
      await new Promise((r) => setTimeout(r, 50));
      expect(events).to.deep.equal(['sync:First.cql']);
      releaseFirst();
      await Promise.all([first, second]);
      expect(events).to.deep.equal(['sync:First.cql', 'sync:Second.cql']);
    });

    it('releases the lock when a validation throws', async () => {
      const events: string[] = [];
      const bad = makeCtx({ events });
      (bad.ctx.process as any).ensureReady = async () => {
        throw new Error('server down');
      };
      const good = makeCtx({ events });
      const first = run(bad.ctx, '/workspace/Bad.cql', 'x').then(
        () => 'resolved',
        (e: Error) => e.message,
      );
      const second = run(good.ctx, '/workspace/Good.cql', 'define "A": 1');
      expect(await first).to.equal('server down');
      expect((await second).valid).to.equal(true);
      expect(events).to.deep.equal(['sync:Good.cql']);
    });
  });
});
