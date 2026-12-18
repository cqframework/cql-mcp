import {
  createMessageConnection,
  MessageConnection,
  MessageReader,
  MessageWriter,
} from 'vscode-jsonrpc/node';
import {
  Diagnostic,
  ExecuteCommandParams,
  ExecuteCommandRequest,
  PublishDiagnosticsParams,
  PublishDiagnosticsNotification,
  WorkspaceFolder,
} from 'vscode-languageserver-protocol';
import { SERVER_NAME } from '../version.js';
import { pathToUri, uriToPath } from '../workspace/paths.js';
import { pathKey } from './documentSync.js';

export class LspClient {
  /**
   * In-flight request promises. We track them so dispose() can drain them
   * with a no-op .catch() before calling connection.dispose(); otherwise
   * vscode-jsonrpc rejects every pending request with
   * "Pending response rejected since connection got disposed", and those
   * rejections surface as uncaughtException / unhandledRejection during
   * crash teardown (e.g. when an in-flight `initialize` is orphaned by a
   * Promise.race timeout and the connection is then disposed).
   */
  private readonly inflight = new Set<Promise<unknown>>();

  /** Cached diagnostics per normalized pathKey. */
  private readonly diagnostics = new Map<string, Diagnostic[]>();

  /**
   * Keys whose cached diagnostics were published after the most recent didOpen/didChange sent for
   * that file (see markDiagnosticsStale). The LS publishes without a document version, so this
   * is the only way to tell diagnostics for the current text from those of earlier text.
   */
  private readonly fresh = new Set<string>();

  /** Listeners notified on each publishDiagnostics event. */
  private readonly diagnosticListeners = new Set<(key: string, diagnostics: Diagnostic[]) => void>();

  private constructor(private readonly connection: MessageConnection) {
    this.connection.onNotification(
      PublishDiagnosticsNotification.type.method,
      (params: PublishDiagnosticsParams) => {
        try {
          const filePath = uriToPath(params.uri);
          const key = pathKey(filePath);
          // In LSP, an empty array clears diagnostics for that document (per spec).
          // We overwrite rather than append so "0 issues" is cached.
          const list = params.diagnostics ?? [];
          this.diagnostics.set(key, list);
          this.fresh.add(key);
          for (const listener of this.diagnosticListeners) {
            listener(key, list);
          }
        } catch {
          // Ignore malformed URIs
        }
      },
    );
  }

  static create(
    reader: MessageReader,
    writer: MessageWriter,
  ): { client: LspClient; connection: MessageConnection } {
    const connection = createMessageConnection(reader, writer);
    connection.listen();
    return { client: new LspClient(connection), connection };
  }

  onClose(listener: () => void): void {
    this.connection.onClose(listener);
  }

  onError(
    listener: (data: [Error, unknown, number | undefined]) => void,
  ): void {
    this.connection.onError(listener);
  }

  /**
   * Return the latest diagnostics cached for a file, or undefined if no
   * publishDiagnostics has been received yet for it.
   */
  getDiagnostics(fileOrUri: string): Diagnostic[] | undefined {
    const filePath = fileOrUri.startsWith('file:') ? uriToPath(fileOrUri) : fileOrUri;
    return this.diagnostics.get(pathKey(filePath));
  }

  /**
   * Record that the server was just sent new text (didOpen/didChange) for a file, so whatever is
   * cached for it belongs to earlier content. waitForDiagnostics then ignores the cache until the
   * server publishes again.
   */
  markDiagnosticsStale(fileOrUri: string): void {
    const filePath = fileOrUri.startsWith('file:') ? uriToPath(fileOrUri) : fileOrUri;
    this.fresh.delete(pathKey(filePath));
  }

  /**
   * Wait for diagnostics published after the file's most recent sync.
   *
   * - If fresh diagnostics are already cached (for example the content was unchanged since they
   *   were published), resolves immediately with them.
   * - Otherwise waits for a publish; each publish resets a quiescence timer (default 100ms) so
   *   multi-stage compiler updates settle before resolving.
   * - If nothing fresh arrives within `timeoutMs`, resolves with `timedOut: true` and an empty
   *   list. Stale cached diagnostics are never returned.
   */
  waitForDiagnostics(
    fileOrUri: string,
    timeoutMs = 30000,
    quiescenceMs = 100,
  ): Promise<{ diagnostics: Diagnostic[]; timedOut: boolean }> {
    const filePath = fileOrUri.startsWith('file:') ? uriToPath(fileOrUri) : fileOrUri;
    const targetKey = pathKey(filePath);

    if (this.fresh.has(targetKey)) {
      return Promise.resolve({ diagnostics: this.diagnostics.get(targetKey) ?? [], timedOut: false });
    }

    return new Promise((resolve) => {
      let quiescenceTimer: NodeJS.Timeout | null = null;
      let overallTimer: NodeJS.Timeout | null = null;

      const finish = (timedOut: boolean) => {
        if (quiescenceTimer) clearTimeout(quiescenceTimer);
        if (overallTimer) clearTimeout(overallTimer);
        this.diagnosticListeners.delete(onDiag);
        resolve({ diagnostics: timedOut ? [] : (this.diagnostics.get(targetKey) ?? []), timedOut });
      };

      const onDiag = (key: string) => {
        if (key === targetKey) {
          if (quiescenceTimer) clearTimeout(quiescenceTimer);
          quiescenceTimer = setTimeout(() => finish(false), quiescenceMs);
        }
      };

      this.diagnosticListeners.add(onDiag);

      overallTimer = setTimeout(() => finish(true), timeoutMs);
    });
  }

  async initialize(workspaceFolders?: WorkspaceFolder[]): Promise<void> {
    await this.track(
      this.connection.sendRequest('initialize', {
        processId: process.pid,
        clientInfo: { name: SERVER_NAME },
        capabilities: {},
        ...(workspaceFolders ? { workspaceFolders } : {}),
      }),
      'initialize',
    );
    this.connection.sendNotification('initialized', {});
  }

  async sendRequest(method: string, params?: unknown): Promise<unknown> {
    return this.track(
      this.connection.sendRequest(method, params),
      `sendRequest(${method})`,
    );
  }

  sendNotification(method: string, params?: unknown): void {
    this.connection.sendNotification(method, params);
  }

  async sendExecuteCommand(
    command: string,
    args: unknown[],
  ): Promise<unknown> {
    const params: ExecuteCommandParams = { command, arguments: args };
    return this.track(
      this.connection.sendRequest(ExecuteCommandRequest.type.method, params),
      `sendExecuteCommand(${command})`,
    );
  }

  /**
   * Register a vscode-jsonrpc request promise so dispose() can drain it
   * with a no-op .catch() before tearing down the connection. The promise
   * is removed from the set when it settles (either way).
   */
  private track<T>(promise: Promise<T>, label: string): Promise<T> {
    this.inflight.add(promise);
    const tracked = promise as Promise<T> & { __lspLabel?: string };
    tracked.__lspLabel = label;
    const cleanup = (): void => {
      this.inflight.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  dispose(): void {
    // Attach a no-op .catch() to every in-flight request BEFORE we ask
    // vscode-jsonrpc to dispose. Without this, the dispose call rejects
    // each pending request with "Pending response rejected since connection
    // got disposed", and those rejections become unhandled — which the
    // test runner treats as a failure and which in production would show
    // up as noisy crash-time errors.
    for (const p of this.inflight) {
      p.catch(() => undefined);
    }
    this.inflight.clear();
    this.diagnosticListeners.clear();
    try {
      this.connection.dispose();
    } catch {
      /* ignore teardown errors */
    }
  }
}
