// oxlint-disable effecttsgo/node-builtin-import -- isolated scriptc worker; no server runtime is loaded here.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

// Native implementation of Effect's proxy-process child protocol. The parent
// side still uses Node's IPC channel; fd 3 is newline-delimited JSON, so this
// binary does not need a Node runtime just to answer process.send.
const tokenLength = 16;
const headerLength = tokenLength + 8;

type StdioMode = number | "ignore" | "inherit" | "pipe" | null | undefined;

type SpawnRequest = {
  readonly id: number;
  readonly command: string;
  readonly args: readonly string[];
  readonly options: {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly detached?: boolean;
    readonly shell?: boolean | string;
    readonly windowsHide?: boolean;
    readonly stdio: readonly StdioMode[];
  };
};

type Pipe = {
  readonly fd: number;
  readonly socket: NodeNet.Socket;
};

const input = NodeFS.createReadStream("", { fd: 3 });
const output = NodeFS.createWriteStream("", { fd: 3 });

let accepting = true;
let activeChildren = 0;
let pendingRelays = 0;
let closing = false;
let exiting = false;
let outputBroken = false;
let pending = Buffer.alloc(0);
const running: Array<{
  readonly child: ReturnType<typeof NodeChildProcess.spawn>;
  readonly target: number;
}> = [];

const send = (message: unknown): void => {
  if (outputBroken || output.destroyed) return;
  output.write(JSON.stringify(message) + "\n");
};

const serializeError = (error: unknown): Record<string, unknown> => {
  const err = error as NodeJS.ErrnoException;
  return {
    message: String(err?.message ?? error),
    code: err?.code,
    errno: err?.errno,
    syscall: err?.syscall,
    path: err?.path,
  };
};

const maybeExit = (): void => {
  if (exiting || accepting || activeChildren !== 0 || pendingRelays !== 0) return;
  exiting = true;
  if (outputBroken || output.destroyed) {
    process.exit(0);
    return;
  }
  output.end(() => process.exit(0));
};

const trackRelay = (socket: NodeNet.Socket): void => {
  pendingRelays += 1;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    pendingRelays -= 1;
    maybeExit();
  };
  socket.once("finish", finish);
  socket.once("close", finish);
};

output.on("error", () => {
  outputBroken = true;
  accepting = false;
  if (!closing) killRunning();
  if (exiting) {
    process.exit(0);
    return;
  }
  maybeExit();
});

const removeRunning = (child: ReturnType<typeof NodeChildProcess.spawn>): void => {
  for (let index = 0; index < running.length; index += 1) {
    if (running[index]?.child === child) {
      running.splice(index, 1);
      return;
    }
  }
};

const killRunning = (): void => {
  for (const entry of running) {
    try {
      process.kill(entry.target, "SIGKILL");
    } catch {}
  }
};

const connect = (socketPath: string, token: string, id: number, fd: number) =>
  new Promise<NodeNet.Socket>((resolve, reject) => {
    const socket = NodeNet.connect(socketPath);
    socket.pause();
    socket.once("error", reject);
    socket.once("connect", () => {
      const header = Buffer.alloc(headerLength);
      header.write(token, "hex");
      header.writeUInt32BE(id, tokenLength);
      header.writeUInt32BE(fd, tokenLength + 4);
      socket.write(header, (error) => {
        if (error) reject(error);
        else resolve(socket);
      });
    });
  });

const wirePipe = (
  child: ReturnType<typeof NodeChildProcess.spawn>,
  fd: number,
  socket: NodeNet.Socket,
): void => {
  const stream = fd === 0 ? child.stdin : fd === 1 ? child.stdout : fd === 2 ? child.stderr : null;
  if (stream === null || stream === undefined) {
    socket.destroy();
    return;
  }
  if (fd === 0 || fd >= 3) {
    const writable = stream as NodeJS.WritableStream;
    socket.on("data", (chunk) => {
      if (!writable.write(chunk)) socket.pause();
    });
    writable.on("drain", () => socket.resume());
    socket.on("end", () => writable.end());
    socket.on("error", () => writable.end());
    writable.on("error", () => socket.destroy());
  }
  if (fd > 0) {
    trackRelay(socket);
    const readable = stream as NodeJS.ReadableStream;
    readable.on("data", (chunk) => {
      if (socket.destroyed) return;
      if (!socket.write(chunk)) readable.pause();
    });
    socket.on("drain", () => readable.resume());
    readable.on("end", () => socket.end());
    readable.on("error", () => socket.destroy());
    // If the consumer disappears while the pipe is backpressured, discard the
    // rest so the child is not blocked forever on a full pipe.
    socket.on("close", () => readable.resume());
  }
  socket.resume();
};

const launch = async (socketPath: string, token: string, request: SpawnRequest): Promise<void> => {
  const id = request.id;
  const modes = request.options.stdio;
  const pipes: Pipe[] = [];
  try {
    if (
      modes.length !== 3 ||
      modes[0] !== "pipe" ||
      modes[1] !== "pipe" ||
      modes[2] !== "pipe" ||
      (request.options.shell !== undefined && request.options.shell !== false)
    ) {
      throw new Error("The native process launcher only handles piped stdio without a shell");
    }
    for (let fd = 0; fd < modes.length; fd += 1) {
      const socket = await connect(socketPath, token, id, fd);
      pipes.push({ fd, socket });
    }
    if (!accepting) throw new Error("The process launcher disconnected");
    const child = NodeChildProcess.spawn(request.command, [...request.args], {
      cwd: request.options.cwd,
      env: request.options.env,
      detached: request.options.detached,
      windowsHide: request.options.windowsHide,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let spawned = false;
    let spawnFailed = false;
    let exitReported = false;
    let released = false;
    activeChildren += 1;
    const releaseChild = () => {
      if (released) return;
      released = true;
      activeChildren -= 1;
      removeRunning(child);
      maybeExit();
    };
    for (const pipe of pipes) wirePipe(child, pipe.fd, pipe.socket);
    child.on("error", (error) => {
      spawnFailed = !spawned;
      send({ _tag: "Error", id, error: serializeError(error) });
      if (!spawned) releaseChild();
    });
    child.on("spawn", () => {
      spawned = true;
      if (child.pid !== undefined) {
        running.push({ child, target: request.options.detached === true ? -child.pid : child.pid });
      }
      send({ _tag: "Spawned", id, pid: child.pid });
    });
    child.on("exit", (code, signal) => {
      exitReported = true;
      if (!spawnFailed) send({ _tag: "Exit", id, code, signal });
    });
    child.on("close", (code, signal) => {
      if (!exitReported && !spawnFailed) send({ _tag: "Exit", id, code, signal });
      releaseChild();
    });
  } catch (error) {
    for (const pipe of pipes) pipe.socket.destroy();
    send({ _tag: "Error", id, error: serializeError(error) });
  }
};

const handleMessage = (message: unknown, state: { socketPath: string; token: string }): void => {
  const request = message as SpawnRequest;
  if (!accepting || typeof request.id !== "number" || typeof request.command !== "string") return;
  void launch(state.socketPath, state.token, request);
};

let state: { socketPath: string; token: string } | undefined;

input.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk as Buffer]);
  for (;;) {
    const newline = pending.indexOf(10);
    if (newline < 0) return;
    const line = pending.subarray(0, newline).toString();
    pending = pending.subarray(newline + 1);
    if (line.length === 0) continue;
    try {
      const message = JSON.parse(line) as {
        readonly _tag?: unknown;
        readonly socketPath?: unknown;
        readonly token?: unknown;
      };
      if (state === undefined) {
        if (typeof message.socketPath === "string" && typeof message.token === "string") {
          state = { socketPath: message.socketPath, token: message.token };
          send({ _tag: "Ready" });
        }
      } else if (message._tag === "Close") {
        closing = true;
      } else {
        handleMessage(message, state);
      }
    } catch {
      // The parent's response timeout owns malformed-control-channel failures.
    }
  }
});

input.on("end", () => {
  accepting = false;
  if (!closing) killRunning();
  maybeExit();
});
input.on("error", () => {
  accepting = false;
  if (!closing) killRunning();
  maybeExit();
});

process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
