// @effect-diagnostics nodeBuiltinImport:off -- Private Unix socket and filesystem boundary.
// @effect-diagnostics globalTimers:off -- Wall-clock deadlines on private sockets.
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeTimers from "node:timers";
import * as NodeTimersPromises from "node:timers/promises";
import type { ComputerUseErrorCode } from "@t3tools/contracts";

export const unavailable = () => new Error("UNAVAILABLE_HOST");

export async function privateRuntime(prefix: string, socketName: string) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(await NodeFSP.realpath("/tmp"), prefix));
  const cleanup = () => NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  try {
    await NodeFSP.chmod(dir, 0o700);
    const path = NodePath.join(await NodeFSP.realpath(dir), socketName);
    if (Buffer.byteLength(path) > 103) throw unavailable();
    return { dir, path, cleanup };
  } catch {
    await cleanup();
    throw unavailable();
  }
}

type Request = { type: "request"; id: string; method: string; params: unknown };
type Response = {
  type: "response";
  id: string;
  method: string;
  outcome: { ok: true; result: unknown } | { ok: false; code: ComputerUseErrorCode };
};
type Incoming = Response | Request | { type: "stateChanged" };

export type SocketConnector = (path: string) => NodeNet.Socket;
export const connectSocket: SocketConnector = (path) => NodeNet.createConnection(path);

export async function connectPrivateSocket(
  path: string,
  connector: SocketConnector,
  signal: AbortSignal,
): Promise<NodeNet.Socket> {
  const deadline = NodePerfHooks.performance.now() + 5_000;
  while (!signal.aborted) {
    try {
      return await new Promise<NodeNet.Socket>((resolve, reject) => {
        const socket = connector(path);
        const timeout = NodeTimers.setTimeout(() => socket.destroy(unavailable()), 1_000);
        const abort = () => socket.destroy(unavailable());
        const cleanup = () => {
          NodeTimers.clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
        };
        socket.once("error", (error: NodeJS.ErrnoException) => {
          cleanup();
          reject(error);
        });
        socket.once("connect", () => {
          cleanup();
          resolve(socket);
        });
        signal.addEventListener("abort", abort, { once: true });
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        NodePerfHooks.performance.now() >= deadline ||
        (code !== "ENOENT" && code !== "ECONNREFUSED")
      )
        break;
      await NodeTimersPromises.setTimeout(40, undefined, { signal }).catch(() => undefined);
    }
  }
  throw unavailable();
}

export class PrivateChannel<Frame extends Incoming> {
  private buffer = "";
  private authenticated = false;
  private readonly pending = new Map<
    string,
    { method: string; finish: (response?: Response) => void }
  >();
  private readonly ready: Promise<void>;
  private readonly socket: NodeStream.Duplex;

  constructor(
    socket: NodeStream.Duplex,
    options: {
      initialize?: object;
      isReady: (value: unknown) => boolean;
      decode: (value: unknown) => Frame | undefined;
      onMessage: (value: Exclude<Frame, { type: "response" }>) => void;
      onClose: (authenticated: boolean) => void;
      maxFrameBytes: number;
      signal: AbortSignal;
    },
  ) {
    this.socket = socket;
    this.ready = new Promise<void>((resolve, reject) => {
      const timeout = NodeTimers.setTimeout(() => this.close(), 2_000);
      const abort = () => this.close();
      options.signal.addEventListener("abort", abort, { once: true });
      socket.on("error", this.close);
      socket.once("end", this.close);
      socket.once("close", () => {
        NodeTimers.clearTimeout(timeout);
        options.signal.removeEventListener("abort", abort);
        reject(unavailable());
        for (const call of this.pending.values()) call.finish();
        options.onClose(this.authenticated);
      });
      socket.setEncoding("utf8").on("data", (chunk: string) => {
        this.buffer += chunk;
        let newline: number;
        while ((newline = this.buffer.indexOf("\n")) !== -1) {
          const line = this.buffer.slice(0, newline);
          this.buffer = this.buffer.slice(newline + 1);
          if (Buffer.byteLength(line) > options.maxFrameBytes) return this.close();
          try {
            const value: unknown = JSON.parse(line);
            if (!this.authenticated) {
              if (!options.isReady(value)) return this.close();
              this.authenticated = true;
              NodeTimers.clearTimeout(timeout);
              resolve();
              continue;
            }
            const frame = options.decode(value);
            if (!frame) return this.close();
            if (frame.type === "response") {
              const call = this.pending.get(frame.id);
              if (!call || call.method !== frame.method) return this.close();
              call.finish(frame);
            } else {
              options.onMessage(frame as Exclude<Frame, { type: "response" }>);
            }
          } catch {
            return this.close();
          }
          if (socket.destroyed) return;
        }
        if (Buffer.byteLength(this.buffer) > options.maxFrameBytes) this.close();
      });
      if (options.signal.aborted || socket.destroyed) {
        this.close();
        reject(unavailable());
      } else if (options.initialize) {
        this.write(options.initialize);
      }
    });
  }

  waitUntilReady() {
    return this.ready;
  }

  close = () => {
    this.socket.destroy();
  };

  write(message: object, maxFrameBytes = Infinity) {
    const frame = JSON.stringify(message);
    if (this.socket.destroyed || Buffer.byteLength(frame) > maxFrameBytes) throw unavailable();
    if (this.socket.writableLength > 32 * 1024 * 1024) {
      this.close();
      throw unavailable();
    }
    this.socket.write(`${frame}\n`);
  }

  call(request: Omit<Request, "id"> & { id?: string }, maxFrameBytes?: number, timeoutMs = 12_000) {
    return new Promise<Response>((resolve, reject) => {
      if (this.socket.destroyed || !this.authenticated || this.pending.size >= 16) {
        reject(unavailable());
        return;
      }
      const id = request.id ?? NodeCrypto.randomUUID();
      if (this.pending.has(id)) {
        this.close();
        reject(unavailable());
        return;
      }
      const timeout = NodeTimers.setTimeout(this.close, timeoutMs);
      const finish = (response?: Response) => {
        this.pending.delete(id);
        NodeTimers.clearTimeout(timeout);
        if (response) resolve(response);
        else reject(unavailable());
      };
      this.pending.set(id, { method: request.method, finish });
      try {
        this.write({ ...request, id }, maxFrameBytes);
      } catch {
        finish();
      }
    });
  }
}
