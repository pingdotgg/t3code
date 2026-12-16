// oxlint-disable effecttsgo/node-builtin-import -- shared with the standalone Chrome native host, which runs without Effect and needs lstat and unref.
import * as NodeTimers from "node:timers";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

export interface Snapshot {
  origin: string;
  title: string;
  outline?: string;
}
interface Request {
  owner: string;
  server: NodeNet.Server;
  timer: ReturnType<typeof NodeTimers.setTimeout>;
  details?: Snapshot;
}
const pending = new Map<string, Request>();
export function socketPath(code: string) {
  if (!/^[0-9a-f]{12}$/.test(code) || !process.getuid) throw Error("Linux user session required");
  const uid = process.getuid();
  const dir = process.env.XDG_RUNTIME_DIR || "/run/user/" + uid;
  const info = NodeFS.lstatSync(dir);
  if (!info.isDirectory() || info.uid !== uid || info.mode & 0o077)
    throw Error("Private runtime directory required");
  const path = NodePath.join(
    dir,
    "t3-share-" + NodeCrypto.createHash("sha256").update(code).digest("hex").slice(0, 20) + ".sock",
  );
  if (Buffer.byteLength(path) > 107) throw Error("Runtime path too long");
  return path;
}
export function valid(d: unknown): d is Snapshot {
  if (!d || typeof d !== "object" || !("title" in d) || !("origin" in d)) return false;
  return (
    typeof d.title === "string" &&
    d.title.length <= 256 &&
    typeof d.origin === "string" &&
    /^https?:\/\//.test(d.origin) &&
    URL.canParse(d.origin) &&
    new URL(d.origin).origin === d.origin &&
    (!("outline" in d) || (typeof d.outline === "string" && d.outline.length <= 6000))
  );
}
function clear(code: string) {
  const request = pending.get(code);
  if (!request) return;
  NodeTimers.clearTimeout(request.timer);
  pending.delete(code);
  if (request.server.listening) request.server.close();
}
export function read(owner: string, code: string, cancel = false) {
  const req = pending.get(code);
  if (!req || req.owner !== owner) return { status: "unknown_or_expired" as const };
  if (cancel || req.details) clear(code);
  if (cancel) return { status: "cancelled" as const };
  return req.details ?? { status: "waiting" as const };
}
export function cleanup(owner: string) {
  for (const [code, req] of pending) if (req.owner === owner) clear(code);
}
export async function begin(owner: string) {
  if (
    pending.size >= 64 ||
    Array.from(pending.values()).filter((r) => r.owner === owner).length >= 4
  )
    throw Error("Too many outstanding requests");
  const code = NodeCrypto.randomBytes(6).toString("hex");
  const path = socketPath(code);
  const server = NodeNet.createServer((client) => {
    client.on("error", () => client.destroy()).setTimeout(2000, () => client.destroy());
    let text = "";
    client.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
      if (text.length > 49152) return client.destroy();
      if (!text.includes("\n")) return;
      try {
        const d: unknown = JSON.parse(text);
        const req = pending.get(code);
        if (!req || req.details || !valid(d) || !("code" in d) || d.code !== code)
          return client.destroy();
        req.details = {
          origin: d.origin,
          title: d.title,
          ...(d.outline === undefined ? {} : { outline: d.outline }),
        };
        server.close();
        client.end("ok");
      } catch {
        client.destroy();
      }
    });
  });
  // oxlint-disable-next-line effecttsgo/global-timers -- the standalone native host shares this unref-able expiry timer outside the Effect runtime.
  const timer = NodeTimers.setTimeout(() => clear(code), 120000);
  timer.unref();
  pending.set(code, { server, timer, owner });
  try {
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(path, resolve),
    );
    server.unref();
  } catch (error) {
    clear(code);
    throw error;
  }
  return { code, expiresInSeconds: 120 };
}
