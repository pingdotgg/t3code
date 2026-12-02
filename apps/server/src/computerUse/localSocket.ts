// @effect-diagnostics nodeBuiltinImport:off -- Unix socket permissions and framing are enforced at the Node transport boundary.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

const isOwned = (uid: number) => uid === process.getuid?.();
const isPrivateDirectory = (dir: NodeFS.Stats) =>
  dir.isDirectory() && isOwned(dir.uid) && (dir.mode & 0o777) === 0o700;
const isOwnedSocket = (stat: NodeFS.Stats) =>
  stat.isSocket() && isOwned(stat.uid) && (stat.mode & 0o777) === 0o600;

export async function isPrivateSocket(path: string): Promise<boolean> {
  if (!NodePath.isAbsolute(path)) return false;
  try {
    const [stat, dir] = await Promise.all([
      NodeFSP.lstat(path),
      NodeFSP.lstat(NodePath.dirname(path)),
    ]);
    return isOwnedSocket(stat) && isPrivateDirectory(dir);
  } catch {
    return false;
  }
}

async function removeStaleSocket(path: string) {
  const stat = await NodeFSP.lstat(path).catch(() => undefined);
  if (!stat || !isOwnedSocket(stat)) return;
  const refused = await new Promise<boolean>((resolve) => {
    const socket = NodeNet.createConnection(path);
    socket.setTimeout(1_000, () => socket.destroy());
    socket.once("close", () => resolve(false));
    socket.once("connect", () => socket.destroy());
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED"));
  });
  if (!refused) return;
  const current = await NodeFSP.lstat(path);
  if (isOwnedSocket(current) && current.dev === stat.dev && current.ino === stat.ino)
    await NodeFSP.unlink(path);
}

export async function listen(
  path: string,
  onConnection: (socket: NodeNet.Socket) => void,
  recoverStale = false,
) {
  if (!NodePath.isAbsolute(path)) return;
  const server = NodeNet.createServer(onConnection);
  const sockets = new Set<NodeNet.Socket>();
  server.maxConnections = 16;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  });
  const close = () => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    if (!isPrivateDirectory(await NodeFSP.lstat(NodePath.dirname(path)))) return;
    // Recover only under the state directory's server ownership lock, never for a launch path.
    if (recoverStale) await removeStaleSocket(path);
    await new Promise<void>((resolve, reject) => {
      server.on("error", reject);
      server.listen(path, resolve);
    });
    await NodeFSP.chmod(path, 0o600);
    return close;
  } catch {
    await close();
    return undefined;
  }
}

const newline = 10;

export function receive(
  socket: NodeStream.Duplex,
  maxBytes: number,
  onFrame: (value: unknown) => void,
  invalidFrame: () => void = () => socket.destroy(),
) {
  let parts: Buffer[] = [];
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  socket.on("data", (chunk: Buffer) => {
    for (let start = 0; start < chunk.length && !socket.destroyed;) {
      const end = chunk.indexOf(newline, start);
      const part = chunk.subarray(start, end < 0 ? undefined : end);
      size += part.length;
      if (size > maxBytes) {
        socket.destroy();
        return;
      }
      parts.push(part);
      if (end < 0) return;
      const bytes = Buffer.concat(parts, size);
      parts = [];
      size = 0;
      start = end + 1;
      let frame: unknown;
      try {
        frame = JSON.parse(decoder.decode(bytes));
      } catch {
        invalidFrame();
        continue;
      }
      try {
        onFrame(frame);
      } catch {
        socket.destroy();
        return;
      }
    }
  });
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function send(socket: NodeStream.Duplex, value: unknown) {
  if (socket.destroyed) return;
  if (socket.writableLength > 32 * 1024 * 1024) {
    socket.destroy();
    return;
  }
  socket.write(`${JSON.stringify(value)}\n`);
}
