import { handleMockRpc } from "./mockFixture.ts";

interface RpcEnvelope {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

type NotificationHandler = (method: string, params: unknown) => void;

interface VsCodeApi {
  postMessage(msg: unknown): void;
}

declare global {
  interface Window {
    chrome?: {
      webview?: {
        postMessage(msg: unknown): void;
        addEventListener(type: "message", listener: (ev: MessageEvent) => void): void;
      };
    };
    acquireVsCodeApi?: () => VsCodeApi;
  }
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export class HostBridge {
  readonly mode: "webview2" | "vscode" | "browser";
  private readonly vscodeApi: VsCodeApi | null = null;
  private readonly pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }
  >();
  private readonly listeners = new Set<NotificationHandler>();
  private nextId = 1;

  constructor() {
    if (window.chrome?.webview) {
      this.mode = "webview2";
      window.chrome.webview.addEventListener("message", (ev) => this.handleIncoming(ev.data));
    } else if (typeof window.acquireVsCodeApi === "function") {
      this.mode = "vscode";
      this.vscodeApi = window.acquireVsCodeApi();
      window.addEventListener("message", (ev) => this.handleIncoming(ev.data));
    } else {
      this.mode = "browser";
    }
  }

  onNotification(handler: NotificationHandler): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<T> {
    if (this.mode === "browser") {
      return Promise.resolve(handleMockRpc(method, params) as T);
    }

    const id = String(this.nextId++);
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`RPC '${method}' timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.postRaw(payload);
    });
  }

  notifyHost(method: string, params: Record<string, unknown> = {}): void {
    if (this.mode === "browser") return;
    this.postRaw({ jsonrpc: "2.0", method, params });
  }

  private postRaw(msg: unknown): void {
    if (this.mode === "webview2") {
      window.chrome?.webview?.postMessage(msg);
    } else if (this.mode === "vscode") {
      this.vscodeApi?.postMessage(msg);
    }
  }

  private handleIncoming(raw: unknown): void {
    let msg: RpcEnvelope | null = null;
    if (typeof raw === "string") {
      try {
        msg = JSON.parse(raw) as RpcEnvelope | null;
      } catch {
        return;
      }
    } else {
      msg = raw as RpcEnvelope | null;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.id !== undefined && msg.id !== null) {
      const key = String(msg.id);
      const entry = this.pending.get(key);
      if (entry) {
        this.pending.delete(key);
        window.clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
    }

    if (msg.method) {
      for (const listener of this.listeners) {
        try {
          listener(msg.method, msg.params);
        } catch {
          // Keep remaining notification subscribers running
        }
      }
    }
  }
}
