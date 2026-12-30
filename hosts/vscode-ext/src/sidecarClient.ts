import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  DEFAULT_RPC_TIMEOUT_MS,
  HOST_REQUEST_ID_PREFIX,
  STDERR_TAIL_MAX_BYTES,
  WORKSPACE_UNLOAD_TIMEOUT_MS,
} from "./constants";

export interface SidecarSpawnOptions {
  args?: string[];
  cwd?: string;
}

interface PendingHostCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface RpcErrorPayload {
  code?: number;
  message?: string;
}

interface RpcEnvelope {
  id?: unknown;
  result?: unknown;
  error?: RpcErrorPayload;
}

export class SidecarClient {
  private readonly binaryPath: string;
  private readonly options: SidecarSpawnOptions;
  private readonly pendingHostCalls = new Map<string, PendingHostCall>();
  private readonly rawMessageListeners = new Set<(line: string) => void>();
  private readonly exitListeners = new Set<(reason: string) => void>();

  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutDecoder = new StringDecoder("utf8");
  private stderrDecoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private stderrChunks: Buffer[] = [];
  private stderrByteCount = 0;
  private nextHostId = 1;
  private disposed = false;
  private exitNotified = false;

  constructor(binaryPath: string, options: SidecarSpawnOptions = {}) {
    this.binaryPath = binaryPath;
    this.options = options;
  }

  get isRunning(): boolean {
    return (
      !this.disposed &&
      !this.exitNotified &&
      this.child !== null &&
      this.child.exitCode === null &&
      !this.child.killed
    );
  }

  get stderrTail(): string {
    if (this.stderrChunks.length === 0) {
      return "";
    }
    return Buffer.concat(this.stderrChunks).toString("utf8").trim();
  }

  onRawMessage(listener: (line: string) => void): () => void {
    this.rawMessageListeners.add(listener);
    return () => {
      this.rawMessageListeners.delete(listener);
    };
  }

  onExit(listener: (reason: string) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  start(): void {
    if (this.disposed) {
      throw new Error("Cannot start a disposed SidecarClient.");
    }
    if (this.child !== null) {
      return;
    }

    this.stdoutDecoder = new StringDecoder("utf8");
    this.stderrDecoder = new StringDecoder("utf8");
    this.stdoutBuffer = "";
    this.stderrChunks = [];
    this.stderrByteCount = 0;
    this.exitNotified = false;

    const child = spawn(this.binaryPath, this.options.args ?? [], {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });

    child.stdout.on("end", () => {
      this.stdoutBuffer += this.stdoutDecoder.end();
      if (this.stdoutBuffer.length > 0) {
        const trailing = this.stdoutBuffer.replace(/\r$/, "");
        this.stdoutBuffer = "";
        if (trailing.trim().length > 0) {
          this.handleStdoutLine(trailing);
        }
      }
      this.handleProcessTerminated("Analysis core stdout closed.");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      this.appendStderr(chunk);
    });

    child.stdin.on("error", () => {
      // Errors on stdin writes are handled via sendRawJson return value / exit events.
    });

    child.on("error", (err: Error) => {
      this.handleProcessTerminated(`Analysis core failed to start: ${err.message}`);
    });

    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      const detail =
        signal !== null
          ? `signal ${signal}`
          : `exit code ${code === null ? "unknown" : code}`;
      this.handleProcessTerminated(`Analysis core exited (${detail}).`);
    });
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS
  ): Promise<T> {
    if (!this.isRunning) {
      return Promise.reject(new Error(`Analysis core is not running (method '${method}').`));
    }

    const id = `${HOST_REQUEST_ID_PREFIX}${this.nextHostId++}`;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingHostCalls.delete(id)) {
          return;
        }
        reject(new Error(`Sidecar RPC '${method}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingHostCalls.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const ok = this.sendRawJson(payload);
      if (!ok) {
        clearTimeout(timer);
        this.pendingHostCalls.delete(id);
        reject(new Error(`Failed to write sidecar RPC '${method}' to stdin.`));
      }
    });
  }

  sendRawJson(rawJson: string): boolean {
    if (this.disposed || this.child === null || !this.child.stdin || this.child.stdin.destroyed) {
      return false;
    }
    if (!rawJson || !rawJson.trim()) {
      return false;
    }
    if (rawJson.includes("\n") || rawJson.includes("\r")) {
      return false;
    }

    try {
      this.child.stdin.write(`${rawJson}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  }

  async unloadAndDispose(): Promise<void> {
    if (this.disposed) {
      return;
    }

    if (this.isRunning) {
      try {
        await this.call("workspace/unload", {}, WORKSPACE_UNLOAD_TIMEOUT_MS);
      } catch {
        // Best-effort unload before forced termination.
      }
    }

    this.dispose();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    this.faultPendingCalls(new Error("Analysis core was disposed."));

    const child = this.child;
    this.child = null;

    if (child !== null) {
      try {
        child.stdin.end();
      } catch {
        // Ignore stream close errors during teardown.
      }
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill();
        } catch {
          // Ignore kill errors if process already exited.
        }
      }
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
      child.stdin.removeAllListeners();
      child.removeAllListeners();
    }

    this.rawMessageListeners.clear();
    this.exitListeners.clear();
  }

  private handleStdoutChunk(chunk: Buffer): void {
    if (this.disposed) {
      return;
    }

    this.stdoutBuffer += this.stdoutDecoder.write(chunk);

    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.trim().length > 0) {
        this.handleStdoutLine(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleStdoutLine(line: string): void {
    if (this.disposed) {
      return;
    }

    if (
      this.pendingHostCalls.size > 0 &&
      line.indexOf(`"${HOST_REQUEST_ID_PREFIX}`) !== -1
    ) {
      try {
        const parsed = JSON.parse(line) as RpcEnvelope;
        if (typeof parsed.id === "string" && parsed.id.startsWith(HOST_REQUEST_ID_PREFIX)) {
          const pending = this.pendingHostCalls.get(parsed.id);
          if (pending) {
            this.pendingHostCalls.delete(parsed.id);
            clearTimeout(pending.timer);
            if (parsed.error) {
              pending.reject(
                new Error(parsed.error.message ?? `RPC error ${parsed.error.code ?? -32000}`)
              );
            } else {
              pending.resolve(parsed.result);
            }
            return;
          }
        }
      } catch {
        // Fall through to raw listener if line wasn't a valid JSON-RPC host response.
      }
    }

    for (const listener of this.rawMessageListeners) {
      try {
        listener(line);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private appendStderr(chunk: Buffer): void {
    const text = this.stderrDecoder.write(chunk);
    if (!text) {
      return;
    }
    const buf = Buffer.from(text, "utf8");
    this.stderrChunks.push(buf);
    this.stderrByteCount += buf.length;

    while (this.stderrByteCount > STDERR_TAIL_MAX_BYTES && this.stderrChunks.length > 0) {
      const overflow = this.stderrByteCount - STDERR_TAIL_MAX_BYTES;
      const head = this.stderrChunks[0];
      if (head.length <= overflow) {
        this.stderrChunks.shift();
        this.stderrByteCount -= head.length;
      } else {
        this.stderrChunks[0] = head.subarray(overflow);
        this.stderrByteCount -= overflow;
      }
    }
  }

  private handleProcessTerminated(reason: string): void {
    if (this.disposed || this.exitNotified) {
      return;
    }
    this.exitNotified = true;

    const tail = this.stderrTail;
    const fullReason = tail ? `${reason} stderr: ${tail}` : reason;
    this.faultPendingCalls(new Error(fullReason));

    for (const listener of this.exitListeners) {
      try {
        listener(fullReason);
      } catch {
        // Isolate exit listener errors.
      }
    }
  }

  private faultPendingCalls(err: Error): void {
    for (const [id, pending] of this.pendingHostCalls) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingHostCalls.delete(id);
    }
  }
}
