// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- the sidecar adapter owns a long-lived raw stdio protocol outside Effect child processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

// Delegates terminal ownership to a ptylib sidecar over framed stdio, keeping native
// addons out of the server executable. node-pty stays the default; select this with
// T3_PTY_ADAPTER=sidecar and T3_PTY_SIDECAR.

// plain object rather than an enum: enums are not erasable, and the server
// runs type-stripped in dev and single-file in distribution.
const FrameType = {
  Spawn: 1,
  Write: 2,
  Resize: 3,
  Kill: 4,
  ClosePty: 5,
  Spawned: 65,
  SpawnError: 66,
  Data: 67,
  Exit: 68,
  PtyError: 69,
} as const;
type FrameType = (typeof FrameType)[keyof typeof FrameType];

const SIGNALS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
};

function encodeFrame(type: FrameType, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  new DataView(out.buffer).setUint32(0, payload.length + 1, true);
  out[4] = type;
  out.set(payload, 5);
  return out;
}

function encodeJson(type: FrameType, value: unknown): Uint8Array {
  return encodeFrame(type, new TextEncoder().encode(JSON.stringify(value)));
}

interface Frame {
  type: FrameType;
  payload: Uint8Array;
}

class FrameDecoder {
  private pending = new Uint8Array(0);

  feed(chunk: Uint8Array): Array<Frame> {
    const merged = new Uint8Array(this.pending.length + chunk.length);
    merged.set(this.pending, 0);
    merged.set(chunk, this.pending.length);
    const frames: Array<Frame> = [];
    let offset = 0;
    for (;;) {
      if (merged.length - offset < 5) break;
      const length = new DataView(merged.buffer, merged.byteOffset + offset).getUint32(0, true);
      if (merged.length - offset < 4 + length) break;
      frames.push({
        type: merged[offset + 4] as FrameType,
        payload: merged.slice(offset + 5, offset + 4 + length),
      });
      offset += 4 + length;
    }
    this.pending = merged.slice(offset);
    return frames;
  }
}

interface Spawned {
  pid: number;
  device: string | undefined;
}

/**
 * The terminal manager waits on the device's line discipline before long writes. When a sidecar
 * does not report the device, the shell's stdin is it on Linux.
 */
const ptyDeviceOf = (pid: number): string | undefined => {
  try {
    const device = NodeFS.readlinkSync(`/proc/${pid}/fd/0`);
    return device.startsWith("/dev/pts/") ? device : undefined;
  } catch {
    return undefined;
  }
};

interface LiveSession {
  // Per session and streaming: a frame can end inside a multi-byte character.
  decode: (bytes: Uint8Array) => string;
  dataCallbacks: Array<(data: string) => void>;
  // Output that arrives with the Spawned frame precedes any subscriber; the first one replays it.
  pendingOutput: Array<string> | null;
  exitCallbacks: Array<(event: PtyAdapter.PtyExitEvent) => void>;
  exitEvent: PtyAdapter.PtyExitEvent | null;
}

class SidecarConnection {
  private child: NodeChildProcess.ChildProcess | null = null;
  private decoder = new FrameDecoder();
  private textDecoder = new TextDecoder();
  private encoder = new TextEncoder();
  private nextId = 1;
  private sessions = new Map<number, LiveSession>();
  private abandonedSpawns = new Set<number>();
  private spawnWaiters = new Map<
    number,
    {
      resolve: (value: Spawned) => void;
      reject: (error: Error) => void;
    }
  >();

  private readonly binaryPath: string;

  constructor(binaryPath: string) {
    this.binaryPath = binaryPath;
  }

  private ensureChild(): NodeChildProcess.ChildProcess {
    if (this.child) return this.child;
    const child = NodeChildProcess.spawn(this.binaryPath, [], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child === child) this.onChunk(chunk);
    });
    const dropChild = (cause: Error, exitCode: number | null) => {
      if (this.child !== child) return;
      this.child = null;
      this.decoder = new FrameDecoder();
      for (const session of this.sessions.values()) {
        const event = { exitCode: exitCode ?? 1, signal: null };
        session.exitEvent = event;
        for (const callback of session.exitCallbacks) callback(event);
        session.exitCallbacks.length = 0;
      }
      this.sessions.clear();
      this.abandonedSpawns.clear();
      for (const waiter of this.spawnWaiters.values()) waiter.reject(cause);
      this.spawnWaiters.clear();
    };
    child.on("error", (error) => dropChild(error, null));
    child.stdin?.on("error", (error) => dropChild(error, null));
    // If the sidecar dies, every live terminal is over: report exit so
    // consumers clean up instead of hanging on a dead pipe.
    child.on("close", (code) => {
      dropChild(new Error("pty sidecar exited before spawn completed"), code);
    });
    this.child = child;
    return child;
  }

  private send(bytes: Uint8Array): void {
    this.ensureChild().stdin?.write(bytes);
  }

  private onChunk(chunk: Uint8Array): void {
    for (const frame of this.decoder.feed(chunk)) {
      if (frame.type === FrameType.Spawned) {
        const message = JSON.parse(this.textDecoder.decode(frame.payload)) as {
          id: number;
          pid: number;
          device?: string;
        };
        const waiter = this.spawnWaiters.get(message.id);
        if (waiter) {
          this.spawnWaiters.delete(message.id);
          waiter.resolve({
            pid: message.pid,
            device: typeof message.device === "string" ? message.device : ptyDeviceOf(message.pid),
          });
        } else if (this.abandonedSpawns.delete(message.id)) {
          this.kill(message.id, "SIGKILL");
        }
      } else if (frame.type === FrameType.SpawnError) {
        const message = JSON.parse(this.textDecoder.decode(frame.payload)) as {
          id: number;
          message: string;
        };
        const waiter = this.spawnWaiters.get(message.id);
        if (waiter) {
          this.spawnWaiters.delete(message.id);
          waiter.reject(new Error(message.message));
        } else {
          this.abandonedSpawns.delete(message.id);
        }
      } else if (frame.type === FrameType.Data) {
        const id = new DataView(frame.payload.buffer, frame.payload.byteOffset).getUint32(0, true);
        const session = this.sessions.get(id);
        if (session) {
          const text = session.decode(frame.payload.subarray(4));
          if (session.pendingOutput !== null) session.pendingOutput.push(text);
          else for (const callback of session.dataCallbacks) callback(text);
        }
      } else if (frame.type === FrameType.Exit) {
        const view = new DataView(frame.payload.buffer, frame.payload.byteOffset);
        const id = view.getUint32(0, true);
        const session = this.sessions.get(id);
        if (session) {
          this.sessions.delete(id);
          const event: PtyAdapter.PtyExitEvent = {
            exitCode: view.getInt32(4, true),
            signal: view.getInt32(8, true) || null,
          };
          session.exitEvent = event;
          for (const callback of session.exitCallbacks) callback(event);
          session.exitCallbacks.length = 0;
        }
      }
    }
  }

  spawnProcess(
    input: PtyAdapter.PtySpawnInput,
    callbacks: { session: LiveSession },
  ): Promise<Spawned & { id: number }> {
    const id = this.nextId++;
    this.sessions.set(id, callbacks.session);
    const env: Record<string, string> = {};
    for (const key of Object.keys(input.env)) {
      const value = input.env[key];
      if (value !== undefined) env[key] = value;
    }
    const spawned = new Promise<Spawned>((resolve, reject) => {
      let timeout: NodeJS.Timeout | undefined;
      this.spawnWaiters.set(id, {
        resolve: (value) => {
          if (timeout !== undefined) clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          if (timeout !== undefined) clearTimeout(timeout);
          reject(error);
        },
      });
      timeout = setTimeout(() => {
        if (!this.spawnWaiters.delete(id)) return;
        this.abandonedSpawns.add(id);
        this.sessions.delete(id);
        reject(new Error("pty sidecar spawn timed out"));
      }, 10_000);
      timeout.unref();
    });
    this.send(
      encodeJson(FrameType.Spawn, {
        id,
        shell: input.shell,
        args: input.args ?? [],
        cwd: input.cwd,
        cols: input.cols,
        rows: input.rows,
        env,
      }),
    );
    return spawned.then((result) => ({ ...result, id }));
  }

  write(id: number, data: string | Buffer): void {
    const bytes = typeof data === "string" ? this.encoder.encode(data) : new Uint8Array(data);
    const payload = new Uint8Array(4 + bytes.length);
    new DataView(payload.buffer).setUint32(0, id, true);
    payload.set(bytes, 4);
    this.send(encodeFrame(FrameType.Write, payload));
  }

  resize(id: number, cols: number, rows: number): void {
    const payload = new Uint8Array(12);
    const view = new DataView(payload.buffer);
    view.setUint32(0, id, true);
    view.setUint32(4, cols, true);
    view.setUint32(8, rows, true);
    this.send(encodeFrame(FrameType.Resize, payload));
  }

  kill(id: number, signal?: string): void {
    const sig = SIGNALS[signal ?? "SIGTERM"] ?? 15;
    const payload = new Uint8Array(8);
    const view = new DataView(payload.buffer);
    view.setUint32(0, id, true);
    view.setUint32(4, sig, true);
    this.send(encodeFrame(FrameType.Kill, payload));
  }
}

// Resolution mirrors resourceTelemetry/ResourceMonitorBinary: env override
// first, then the per-platform binary bundled beside the executable, then
// the ptylib checkout layout for dev.
// oxlint-disable-next-line t3code/no-global-process-runtime -- binary selection runs before the Effect layer is constructed.
const sidecarBinaryName = process.platform === "win32" ? "ptylib-sidecar.exe" : "ptylib-sidecar";

const sidecarCandidates = (): Array<string> => {
  const candidates: Array<string> = [];
  const fromEnv = process.env["T3_PTY_SIDECAR"];
  if (fromEnv && fromEnv.length > 0) candidates.push(fromEnv);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- binary selection runs before the Effect layer is constructed.
  const platformKey = `${process.platform}-${process.arch}`;
  const exeDir = NodePath.dirname(process.execPath);
  candidates.push(
    NodePath.join(exeDir, "ptylib-sidecar", platformKey, sidecarBinaryName),
    NodePath.join(exeDir, "ptylib-sidecar", sidecarBinaryName),
    NodePath.resolve(import.meta.dirname, "ptylib-sidecar", platformKey, sidecarBinaryName),
    NodePath.resolve(import.meta.dirname, "../ptylib-sidecar", sidecarBinaryName),
  );
  return candidates;
};

const resolveSidecarPath = (): string | null => {
  for (const candidate of sidecarCandidates()) {
    try {
      if (NodeFS.existsSync(candidate)) return candidate;
    } catch {
      // unreadable candidate behaves as absent
    }
  }
  return null;
};

const make = Effect.sync(() => {
  const binaryPath = resolveSidecarPath();
  if (!binaryPath) {
    return {
      spawn: (input: PtyAdapter.PtySpawnInput) =>
        Effect.fail(
          new PtyAdapter.PtySpawnError({
            adapter: "sidecar",
            shell: input.shell,
            cause: new Error(
              "no ptylib sidecar binary found (T3_PTY_SIDECAR unset, nothing bundled)",
            ),
          }),
        ),
    };
  }

  const connection = new SidecarConnection(binaryPath);

  return {
    spawn: (input: PtyAdapter.PtySpawnInput) =>
      Effect.tryPromise({
        try: async () => {
          const session: LiveSession = {
            decode: (() => {
              const decoder = new TextDecoder();
              return (bytes: Uint8Array) => decoder.decode(bytes, { stream: true });
            })(),
            dataCallbacks: [],
            pendingOutput: [],
            exitCallbacks: [],
            exitEvent: null,
          };
          const { id, pid, device } = await connection.spawnProcess(input, { session });
          const process: PtyAdapter.PtyProcess = {
            pid,
            device,
            write: (data) => connection.write(id, data),
            resize: (cols, rows) => connection.resize(id, cols, rows),
            kill: (signal) => connection.kill(id, signal),
            onData: (callback) => {
              session.dataCallbacks.push(callback);
              const pending = session.pendingOutput;
              if (pending !== null) {
                session.pendingOutput = null;
                for (const text of pending) callback(text);
              }
              return () => {
                const index = session.dataCallbacks.indexOf(callback);
                if (index >= 0) session.dataCallbacks.splice(index, 1);
              };
            },
            onExit: (callback) => {
              if (session.exitEvent) {
                callback(session.exitEvent);
                return () => {};
              }
              session.exitCallbacks.push(callback);
              return () => {
                const index = session.exitCallbacks.indexOf(callback);
                if (index >= 0) session.exitCallbacks.splice(index, 1);
              };
            },
          };
          return process;
        },
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "sidecar",
            shell: input.shell,
            cause,
          }),
      }),
  };
});

export const layer = Layer.effect(PtyAdapter.PtyAdapter, make);
