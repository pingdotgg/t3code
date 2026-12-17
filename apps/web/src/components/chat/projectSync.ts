import { ProjectSyncPacket } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Encoding from "effect/encoding/Base64";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { importPath } from "./projectLink";

const wire = Schema.fromJsonString(ProjectSyncPacket);
const decode = Schema.decodeUnknownOption(wire);
const encode = Schema.encodeSync(wire);
type Start = Extract<ProjectSyncPacket, { kind: "start" }>;
type Tracked = { handle: FileSystemFileHandle; hash: string };
export type SyncState = { phase: "off" | "waiting" | "live" | "conflict"; names: string[] };
const limit = 32768;
async function digest(bytes: Uint8Array<ArrayBuffer>) {
  return Encoding.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
async function read(handle: FileSystemFileHandle) {
  const file = await handle.getFile();
  if (file.size > limit) throw new Error("File too large");
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { bytes, hash: await digest(bytes) };
}

export function createProjectSync(channel: RTCDataChannel, notify: (state: SyncState) => void) {
  let local: { id: string; files: Map<string, Tracked> } | undefined;
  let peer: Start | undefined;
  let timer: number | undefined;
  let revision = 0;
  let queue = Promise.resolve();
  let queued = 0;
  function send(value: ProjectSyncPacket) {
    if (channel.readyState !== "open" || channel.bufferedAmount > 1048576)
      throw new Error("Unavailable");
    channel.send(encode(value));
  }
  function stop(conflict = false) {
    revision++;
    window.clearTimeout(timer);
    const previous = local;
    local = undefined;
    if (previous && channel.readyState === "open") {
      try {
        send({ kind: "stop", id: previous.id, conflict });
      } catch {
        channel.close();
      }
    }
    notify({
      phase: conflict ? "conflict" : "off",
      names: conflict && previous ? [...previous.files.keys()] : [],
    });
  }
  function enqueue(action: () => Promise<void>) {
    const token = revision;
    if (queued >= 40) {
      stop(true);
      return;
    }
    queued++;
    queue = queue.then(async () => {
      try {
        if (token === revision) await action();
      } catch {
        if (token === revision) stop(true);
      } finally {
        queued--;
      }
    });
  }
  function schedule() {
    timer = window.setTimeout(
      () =>
        enqueue(async () => {
          const current = local;
          const target = peer;
          if (!current || !target) return;
          for (const [name, file] of current.files) {
            const next = await read(file.handle);
            if (current !== local || target !== peer) return;
            if (next.hash === file.hash) continue;
            send({
              kind: "edit",
              id: current.id,
              target: target.id,
              name,
              base: file.hash,
              data: Encoding.encode(next.bytes),
            });
            file.hash = next.hash;
          }
          schedule();
        }),
      1200,
    );
  }
  function match() {
    if (!local) return;
    const names = [...local.files.keys()];
    if (!peer) {
      notify({ phase: "waiting", names });
      return;
    }
    const hashes = new Map(peer.files.map((file) => [file.name, file.hash]));
    if (
      hashes.size !== names.length ||
      names.some((name) => hashes.get(name) !== local?.files.get(name)?.hash)
    ) {
      stop(true);
      return;
    }
    notify({ phase: "live", names });
    schedule();
  }
  async function start(handles: FileSystemFileHandle[]) {
    if (local || !handles.length || handles.length > 20) throw new Error("Invalid selection");
    const token = ++revision;
    const files = new Map<string, Tracked>();
    for (const handle of handles) {
      if (!importPath([handle.name]) || files.has(handle.name)) throw new Error("Invalid file");
      const permission = handle as FileSystemFileHandle & {
        requestPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState>;
      };
      if (
        permission.requestPermission &&
        (await permission.requestPermission({ mode: "readwrite" })) !== "granted"
      )
        throw new Error("Permission denied");
      files.set(handle.name, { handle, hash: (await read(handle)).hash });
      if (token !== revision) return;
    }
    const id = SecureRandom.uuidV4Unsafe();
    send({
      kind: "start",
      id,
      files: [...files].map(([name, file]) => ({ name, hash: file.hash })),
    });
    local = { id, files };
    match();
  }
  channel.onmessage = ({ data }) => {
    if (typeof data !== "string" || data.length > 65536) return;
    const packet = decode(data);
    if (packet._tag === "None") return;
    const msg = packet.value;
    if (msg.kind === "start") {
      if (peer && local) stop(true);
      peer = msg;
      match();
      return;
    }
    if (msg.id !== peer?.id) return;
    if (msg.kind === "stop") {
      peer = undefined;
      if (local) stop(msg.conflict);
      return;
    }
    if (msg.target !== local?.id) return;
    enqueue(async () => {
      const file = local?.files.get(msg.name);
      const token = revision;
      const decoded = Encoding.decode(msg.data);
      if (
        !file ||
        file.hash !== msg.base ||
        decoded._tag === "Failure" ||
        decoded.success.length > limit
      )
        throw new Error("Conflict");
      const bytes = new Uint8Array(decoded.success);
      const hash = await digest(bytes);
      if (token !== revision) return;
      const writer = await file.handle.createWritable();
      try {
        await writer.write(bytes);
        // External editors can save while the temporary file is being staged.
        if ((await read(file.handle)).hash !== msg.base || token !== revision)
          throw new Error("Conflict");
        await writer.close();
        file.hash = hash;
      } catch (error) {
        await writer.abort().catch(() => undefined);
        throw error;
      }
    });
  };
  channel.onclose = () => stop();
  return {
    start,
    stop,
    close() {
      stop();
      channel.onmessage = null;
      channel.onclose = null;
      channel.close();
    },
  };
}
export type ProjectSync = ReturnType<typeof createProjectSync>;
