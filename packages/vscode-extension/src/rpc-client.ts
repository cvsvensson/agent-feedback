import { EventEmitter } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { HostEvent, TransportErrorCode } from "@agent-feedback/protocol";

export type RpcClientStatus =
  | "idle"
  | "starting"
  | "connected"
  | "reconnecting"
  | "missing_binary"
  | "disposed";

export interface BinaryResolutionOptions {
  configuredPath?: string;
  extensionPath: string;
  workspaceRoot: string;
  developmentMode?: boolean;
  pathEnv?: string;
  platform?: NodeJS.Platform;
  existsSync?: (candidate: string) => boolean;
}

export interface RpcStreams {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  kill?: () => void;
  onExit?: (
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ) => void;
  onError?: (listener: (err: NodeJS.ErrnoException) => void) => void;
  onSpawn?: (listener: () => void) => void;
}

export interface StdioRpcClientOptions {
  workspaceRoot: string;
  extensionPath?: string;
  configuredBinaryPath?: string;
  developmentMode?: boolean;
  resolveBinary?: () => string | null;
  spawnStreams?: (binary: string, args: string[], cwd: string) => RpcStreams;
  requestTimeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  healthyResetMs?: number;
  onLog?: (line: string) => void;
  onStatusChange?: (status: RpcClientStatus, detail?: string) => void;
  onReconnect?: () => void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: RpcClientError) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface JsonRpcErrorPayload {
  code?: number;
  message?: string;
  data?: {
    code?: string;
    details?: unknown;
  };
}

interface JsonRpcIncomingLine {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcErrorPayload;
}

const KNOWN_TRANSPORT_ERROR_CODES = new Set<TransportErrorCode>([
  "validation_error",
  "short_id_too_short",
  "not_found",
  "short_id_ambiguous",
  "etag_conflict",
  "unauthorized_actor",
  "path_escape",
  "lock_timeout",
  "network_error",
  "unsupported",
  "store_error",
  "internal_error",
]);

function mapJsonRpcCode(rpcCode: number | undefined): TransportErrorCode {
  switch (rpcCode) {
    case -32601:
    case -32001:
      return "unsupported";
    case -32602:
    case -32600:
    case -32700:
      return "validation_error";
    case -32002:
      return "path_escape";
    case -32003:
      return "not_found";
    case -32004:
      return "etag_conflict";
    case -32006:
      return "lock_timeout";
    default:
      return "internal_error";
  }
}

function toTransportErrorCode(
  payload: JsonRpcErrorPayload
): TransportErrorCode {
  const dataCode = payload.data?.code;
  if (
    typeof dataCode === "string" &&
    KNOWN_TRANSPORT_ERROR_CODES.has(dataCode as TransportErrorCode)
  ) {
    return dataCode as TransportErrorCode;
  }
  return mapJsonRpcCode(payload.code);
}

/**
 * Typed error raised when a JSON-RPC 2.0 request fails at the transport or server layer.
 */
export class RpcClientError extends Error {
  readonly code: TransportErrorCode;
  readonly rpcCode?: number;
  readonly details?: unknown;

  constructor(
    code: TransportErrorCode,
    message: string,
    options?: { rpcCode?: number; details?: unknown }
  ) {
    super(message);
    this.name = "RpcClientError";
    this.code = code;
    this.rpcCode = options?.rpcCode;
    this.details = options?.details;
  }

  static fromJsonRpcError(payload: JsonRpcErrorPayload): RpcClientError {
    const code = toTransportErrorCode(payload);
    const message =
      typeof payload.message === "string" && payload.message.length > 0
        ? payload.message
        : `JSON-RPC error (${payload.code ?? "unknown"})`;
    return new RpcClientError(code, message, {
      rpcCode: payload.code,
      details: payload.data?.details,
    });
  }
}

/**
 * Resolves the absolute path of the `agent-feedback` binary, or `null` when none is found:
 * 1. the `agentFeedback.binaryPath` setting when non-empty (it must be absolute),
 * 2. `<extensionPath>/bin/agent-feedback(.exe)`,
 * 3. in development mode only, `<workspaceRoot>/target/{release,debug,verify/debug}/agent-feedback(.exe)`,
 * 4. `agent-feedback(.exe)` in an absolute `PATH` directory outside the workspace.
 */
export function resolveAgentFeedbackBinary(
  options: BinaryResolutionOptions
): string | null {
  const platform = options.platform ?? process.platform;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const exists = options.existsSync ?? fs.existsSync;
  const exeName =
    platform === "win32" ? "agent-feedback.exe" : "agent-feedback";

  const configured = options.configuredPath?.trim();
  if (configured) {
    return pathImpl.isAbsolute(configured) ? configured : null;
  }

  const workspaceRoot = pathImpl.resolve(options.workspaceRoot);
  const isInWorkspace = (dir: string): boolean => {
    const rel = pathImpl.relative(workspaceRoot, dir);
    return (
      rel === "" ||
      (rel !== ".." &&
        !rel.startsWith(`..${pathImpl.sep}`) &&
        !pathImpl.isAbsolute(rel))
    );
  };

  const candidates = [pathImpl.join(options.extensionPath, "bin", exeName)];
  if (options.developmentMode) {
    candidates.push(
      pathImpl.join(workspaceRoot, "target", "release", exeName),
      pathImpl.join(workspaceRoot, "target", "debug", exeName),
      pathImpl.join(workspaceRoot, "target", "verify", "debug", exeName)
    );
  }
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  for (const entry of pathEnv.split(platform === "win32" ? ";" : ":")) {
    const dir = entry.replace(/^"(.*)"$/, "$1");
    if (pathImpl.isAbsolute(dir) && !isInWorkspace(dir)) {
      candidates.push(pathImpl.join(dir, exeName));
    }
  }

  return (
    candidates.find(
      (candidate) => pathImpl.isAbsolute(candidate) && exists(candidate)
    ) ?? null
  );
}

function defaultSpawnStreams(
  binary: string,
  args: string[],
  cwd: string
): RpcStreams {
  const child: ChildProcessWithoutNullStreams = spawn(binary, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: () => {
      if (!child.killed) {
        child.kill();
      }
    },
    onExit: (listener) => {
      child.on("exit", listener);
    },
    onError: (listener) => {
      child.on("error", listener);
    },
    onSpawn: (listener) => {
      child.once("spawn", listener);
    },
  };
}

/**
 * Line-buffered NDJSON JSON-RPC 2.0 client communicating with
 * `agent-feedback --workspace <root> serve --stdio-rpc`.
 */
export class StdioRpcClient extends EventEmitter {
  private readonly options: StdioRpcClientOptions;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly canRespawn: boolean;

  private nextId = 1;
  private status: RpcClientStatus = "idle";
  private disposed = false;
  private configuredBinaryPath?: string;
  private resolvedBinaryPath: string | null = null;
  private spawnedBinaryPath: string | null = null;

  private activeStreams: RpcStreams | null = null;
  private connectionGeneration = 0;
  private stdoutCarry = "";
  private stdoutDecoder = new StringDecoder("utf8");
  private stderrCarry = "";
  private stderrDecoder = new StringDecoder("utf8");

  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private hasConnectedOnce = false;

  constructor(options: StdioRpcClientOptions) {
    super();
    this.options = options;
    this.configuredBinaryPath = options.configuredBinaryPath;
    this.canRespawn = true;
  }

  private constructorFromStreams(
    streams: RpcStreams,
    options: StdioRpcClientOptions
  ): void {
    this.attachStreams(streams, false);
    this.setStatus("connected");
    void options;
  }

  /**
   * Attaches a client directly to arbitrary `PassThrough` / Node streams (used in unit tests).
   */
  static fromStreams(
    streams: RpcStreams,
    options: Partial<StdioRpcClientOptions> = {}
  ): StdioRpcClient {
    const client = new StdioRpcClient({
      workspaceRoot: options.workspaceRoot ?? ".",
      requestTimeoutMs: options.requestTimeoutMs ?? 5000,
      onLog: options.onLog,
      onStatusChange: options.onStatusChange,
      onReconnect: options.onReconnect,
    });
    // Mark as stream-bound so closing the mock stream does not trigger child_process spawning.
    (client as unknown as { canRespawn: boolean }).canRespawn = false;
    client.constructorFromStreams(streams, client.options);
    return client;
  }

  getStatus(): RpcClientStatus {
    return this.status;
  }

  /** The binary path of the most recent worker that started, or `null`. */
  getSpawnedBinaryPath(): string | null {
    return this.spawnedBinaryPath;
  }

  /**
   * Starts (or ensures started) the `agent-feedback serve --stdio-rpc` worker process.
   */
  start(): void {
    if (this.disposed || this.activeStreams || !this.canRespawn) {
      return;
    }
    this.clearReconnectTimer();
    this.spawnWorker(false);
  }

  /**
   * Restarts the worker process (for example after changing `agentFeedback.binaryPath`).
   */
  restart(configuredBinaryPath?: string): void {
    if (this.disposed) {
      return;
    }
    if (configuredBinaryPath !== undefined) {
      this.configuredBinaryPath = configuredBinaryPath;
    }
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.teardownActiveStreams("RPC client restarted", false);
    if (this.canRespawn) {
      this.spawnWorker(false);
    }
  }

  /**
   * Subscribes to live `host.event` notifications emitted by `agent-feedback --stdio-rpc`.
   */
  onEvent(listener: (event: HostEvent) => void): () => void {
    this.on("event", listener);
    return () => {
      this.off("event", listener);
    };
  }

  /**
   * Sends a correlated JSON-RPC 2.0 request and resolves with its typed `result`.
   */
  request<TResult = unknown>(
    method: string,
    params?: unknown
  ): Promise<TResult> {
    if (this.disposed) {
      return Promise.reject(
        new RpcClientError("network_error", "Agent Feedback RPC client is disposed")
      );
    }

    if (!this.activeStreams) {
      if (!this.canRespawn) {
        return Promise.reject(
          new RpcClientError(
            "network_error",
            "Agent Feedback RPC stream is closed"
          )
        );
      }
      if (this.status === "missing_binary") {
        return Promise.reject(
          new RpcClientError(
            "network_error",
            `agent-feedback binary not found (${this.resolvedBinaryPath ?? "agent-feedback"}). Set agentFeedback.binaryPath to an absolute path in user settings, or install agent-feedback on PATH.`
          )
        );
      }
      this.start();
    }

    const streams = this.activeStreams;
    if (!streams || streams.stdin.destroyed || !streams.stdin.writable) {
      return Promise.reject(
        new RpcClientError(
          "network_error",
          "Agent Feedback RPC stdin is not writable"
        )
      );
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: params ?? {},
    });

    const timeoutMs = this.options.requestTimeoutMs ?? 30_000;

    return new Promise<TResult>((resolve, reject) => {
      const pendingEntry: PendingRequest = {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
      };

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        pendingEntry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(
              new RpcClientError(
                "network_error",
                `RPC request '${method}' timed out after ${timeoutMs} ms`
              )
            );
          }
        }, timeoutMs);
        pendingEntry.timer.unref?.();
      }

      this.pending.set(id, pendingEntry);

      try {
        streams.stdin.write(`${payload}\n`, "utf8", (err) => {
          if (err && this.pending.delete(id)) {
            if (pendingEntry.timer) {
              clearTimeout(pendingEntry.timer);
            }
            reject(
              new RpcClientError(
                "network_error",
                `Failed to write RPC request '${method}': ${err.message}`
              )
            );
          }
        });
      } catch (err) {
        if (this.pending.delete(id)) {
          if (pendingEntry.timer) {
            clearTimeout(pendingEntry.timer);
          }
          const msg = err instanceof Error ? err.message : String(err);
          reject(
            new RpcClientError(
              "network_error",
              `Failed to send RPC request '${method}': ${msg}`
            )
          );
        }
      }
    });
  }

  /**
   * Gracefully shuts down the worker by ending `stdin` (allowing clean EOF exit)
   * and cancelling any pending requests or reconnect timers.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearReconnectTimer();
    this.clearHealthyTimer();
    this.teardownActiveStreams("Agent Feedback RPC client disposed", true);
    this.setStatus("disposed");
    this.removeAllListeners();
  }

  private spawnWorker(isReconnect: boolean): void {
    if (this.disposed) {
      return;
    }

    const binary = this.options.resolveBinary
      ? this.options.resolveBinary()
      : resolveAgentFeedbackBinary({
          configuredPath: this.configuredBinaryPath,
          extensionPath: this.options.extensionPath ?? "",
          workspaceRoot: this.options.workspaceRoot,
          developmentMode: this.options.developmentMode,
        });

    this.resolvedBinaryPath = binary;
    this.spawnedBinaryPath = null;
    if (!binary) {
      this.log("agent-feedback binary not found");
      this.rejectAllPending("agent-feedback binary not found");
      this.setStatus("missing_binary");
      return;
    }
    this.setStatus(isReconnect ? "reconnecting" : "starting", binary);

    const args = [
      "--workspace",
      this.options.workspaceRoot,
      "serve",
      "--stdio-rpc",
    ];
    this.log(`Starting: ${binary} ${args.join(" ")}`);

    let streams: RpcStreams;
    try {
      const factory = this.options.spawnStreams ?? defaultSpawnStreams;
      streams = factory(binary, args, this.options.workspaceRoot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to spawn agent-feedback: ${msg}`);
      this.handleUnexpectedDisconnect(`Failed to spawn ${binary}: ${msg}`, false);
      return;
    }

    this.attachStreams(streams, isReconnect);
    const generation = this.connectionGeneration;
    streams.onSpawn?.(() => {
      if (this.connectionGeneration === generation) {
        this.spawnedBinaryPath = binary;
      }
    });
    this.setStatus("connected", binary);

    const healthyResetMs = this.options.healthyResetMs ?? 5000;
    this.clearHealthyTimer();
    this.healthyTimer = setTimeout(() => {
      this.reconnectAttempt = 0;
    }, healthyResetMs);
    this.healthyTimer.unref?.();

    const wasReconnect = isReconnect || this.hasConnectedOnce;
    this.hasConnectedOnce = true;
    if (wasReconnect) {
      this.options.onReconnect?.();
    }
  }

  private attachStreams(streams: RpcStreams, _isReconnect: boolean): void {
    const generation = ++this.connectionGeneration;
    this.activeStreams = streams;
    this.stdoutCarry = "";
    this.stdoutDecoder = new StringDecoder("utf8");
    this.stderrCarry = "";
    this.stderrDecoder = new StringDecoder("utf8");

    // Prevent unhandled EPIPE error events when child terminates mid-write.
    streams.stdin.on("error", (err) => {
      if (this.connectionGeneration !== generation) return;
      this.log(`stdin write error: ${err.message}`);
    });

    streams.stdout.on("data", (chunk: Buffer | string) => {
      if (this.connectionGeneration !== generation) return;
      this.consumeStdoutChunk(chunk);
    });

    streams.stdout.on("end", () => {
      if (this.connectionGeneration !== generation) return;
      this.flushStdoutTail();
      if (!this.canRespawn && !this.disposed) {
        this.activeStreams = null;
        this.rejectAllPending("Agent Feedback RPC stream ended");
        this.setStatus("idle");
      }
    });

    streams.stdout.on("error", (err) => {
      if (this.connectionGeneration !== generation) return;
      this.log(`stdout error: ${err.message}`);
    });

    streams.stderr?.on("data", (chunk: Buffer | string) => {
      if (this.connectionGeneration !== generation) return;
      this.consumeStderrChunk(chunk);
    });

    streams.stderr?.on("end", () => {
      if (this.connectionGeneration !== generation) return;
      const tail = this.stderrCarry + this.stderrDecoder.end();
      this.stderrCarry = "";
      if (tail.trim().length > 0) {
        this.log(tail.replace(/\r$/, ""));
      }
    });

    streams.onError?.((err) => {
      if (this.connectionGeneration !== generation) return;
      if (this.disposed) return;

      this.log(`Worker process error: ${err.message}`);
      const isMissing = err.code === "ENOENT";
      this.activeStreams = null;
      this.clearHealthyTimer();

      if (isMissing) {
        this.rejectAllPending(
          `agent-feedback binary not found (${this.resolvedBinaryPath ?? "agent-feedback"})`
        );
        this.setStatus("missing_binary", err.message);
        return;
      }

      this.handleUnexpectedDisconnect(`Worker error: ${err.message}`, true);
    });

    streams.onExit?.((code, signal) => {
      if (this.connectionGeneration !== generation) return;
      this.flushStdoutTail();
      this.activeStreams = null;
      this.clearHealthyTimer();

      if (this.disposed) {
        return;
      }

      const reason =
        signal !== null
          ? `worker terminated with signal ${signal}`
          : `worker exited with code ${code ?? "unknown"}`;
      this.log(`Unexpected exit: ${reason}`);
      this.handleUnexpectedDisconnect(reason, true);
    });
  }

  private consumeStdoutChunk(chunk: Buffer | string): void {
    const text =
      typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk);
    this.stdoutCarry += text;

    let newlineIndex = this.stdoutCarry.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.stdoutCarry.slice(0, newlineIndex);
      this.stdoutCarry = this.stdoutCarry.slice(newlineIndex + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length > 0) {
        this.handleStdoutLine(line);
      }
      newlineIndex = this.stdoutCarry.indexOf("\n");
    }
  }

  private flushStdoutTail(): void {
    const tail = this.stdoutCarry + this.stdoutDecoder.end();
    this.stdoutCarry = "";
    const line = tail.endsWith("\r") ? tail.slice(0, -1) : tail;
    if (line.trim().length > 0) {
      this.handleStdoutLine(line);
    }
  }

  private consumeStderrChunk(chunk: Buffer | string): void {
    const text =
      typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
    this.stderrCarry += text;

    let newlineIndex = this.stderrCarry.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.stderrCarry.slice(0, newlineIndex);
      this.stderrCarry = this.stderrCarry.slice(newlineIndex + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length > 0) {
        this.log(line);
      }
      newlineIndex = this.stderrCarry.indexOf("\n");
    }
  }

  private handleStdoutLine(line: string): void {
    let parsed: JsonRpcIncomingLine;
    try {
      parsed = JSON.parse(line) as JsonRpcIncomingLine;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Ignoring malformed JSON-RPC stdout line (${msg}): ${line}`);
      return;
    }

    if (
      parsed.method === "host.event" &&
      (parsed.id === undefined || parsed.id === null)
    ) {
      if (parsed.params && typeof parsed.params === "object") {
        this.emit("event", parsed.params as HostEvent);
      }
      return;
    }

    if (typeof parsed.id === "number") {
      const entry = this.pending.get(parsed.id);
      if (!entry) {
        return;
      }
      this.pending.delete(parsed.id);
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      if (parsed.error) {
        entry.reject(RpcClientError.fromJsonRpcError(parsed.error));
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    if (parsed.error) {
      this.log(
        `JSON-RPC protocol error: ${parsed.error.message ?? JSON.stringify(parsed.error)}`
      );
    }
  }

  private handleUnexpectedDisconnect(
    reason: string,
    scheduleRespawn: boolean
  ): void {
    this.rejectAllPending(reason);
    if (this.disposed || !this.canRespawn) {
      return;
    }
    if (this.status === "missing_binary") {
      return;
    }
    if (!scheduleRespawn) {
      this.setStatus("idle", reason);
      return;
    }

    const base = this.options.baseBackoffMs ?? 250;
    const max = this.options.maxBackoffMs ?? 15_000;
    const delay = Math.min(max, base * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;

    this.setStatus("reconnecting", reason);
    this.log(`Reconnecting in ${delay} ms (attempt ${this.reconnectAttempt})`);
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.spawnWorker(true);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private teardownActiveStreams(reason: string, killFallback: boolean): void {
    this.connectionGeneration += 1;
    const streams = this.activeStreams;
    this.activeStreams = null;
    this.rejectAllPending(reason);

    if (!streams) {
      return;
    }

    try {
      if (!streams.stdin.destroyed && !streams.stdin.writableEnded) {
        streams.stdin.end();
      }
    } catch {
      // Ignore already-closed stdin.
    }

    if (killFallback && streams.kill) {
      const killTimer = setTimeout(() => {
        try {
          streams.kill?.();
        } catch {
          // Ignore kill errors on exited child.
        }
      }, 1500);
      killTimer.unref?.();
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      entry.reject(new RpcClientError("network_error", reason));
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHealthyTimer(): void {
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
  }

  private setStatus(status: RpcClientStatus, detail?: string): void {
    this.status = status;
    this.options.onStatusChange?.(status, detail);
    this.emit("status", status, detail);
  }

  private log(line: string): void {
    this.options.onLog?.(line);
  }
}
