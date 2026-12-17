import { ProjectSyncPacket } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Encoding from "effect/encoding/Base64";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { scanFolder, createMissing, eligible } from "./syncFolder";
import { importPath } from "./projectLink";

const wire = Schema.fromJsonString(ProjectSyncPacket);
const decode = Schema.decodeUnknownOption(wire);
const encode = Schema.encodeSync(wire);
type Start = Extract<ProjectSyncPacket, { kind: "start" }>;
type Tracked = { handle: FileSystemFileHandle; hash: string; stamp?: string; checked?: number };
export type SyncState = { phase: "off" | "waiting" | "live" | "conflict"; names: string[] };
const limit = 4 * 1024 * 1024;
const chunk = 32768;
type Edit = Extract<ProjectSyncPacket, { kind: "edit" }>;
async function drain(channel: RTCDataChannel) {
  if (channel.bufferedAmount < 524288) return;
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(fail, 45000);
    function cleanup() {
      window.clearTimeout(timer);
      channel.removeEventListener("bufferedamountlow", ready);
      channel.removeEventListener("close", fail);
    }
    function ready() {
      cleanup();
      resolve();
    }
    function fail() {
      cleanup();
      reject(new Error("Transfer interrupted"));
    }
    channel.bufferedAmountLowThreshold = 262144;
    channel.addEventListener("bufferedamountlow", ready);
    channel.addEventListener("close", fail);
  });
}
async function digest(bytes: Uint8Array<ArrayBuffer>) {
  return Encoding.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
async function read(handle: FileSystemFileHandle) {
  const file = await handle.getFile();
  return readBytes(file);
}
async function readBytes(file: File) {
  if (file.size > limit) throw new Error("File too large");
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { bytes, hash: await digest(bytes) };
}

export function createProjectSync(channel: RTCDataChannel, notify: (state: SyncState) => void) {
  let local:
    | { folder?: FileSystemDirectoryHandle; id: string; files: Map<string, Tracked> }
    | undefined;
  let peer: Start | undefined;
  let timer: number | undefined;
  let revision = 0;
  let partial:
    | { name: string; base: string; size: number; parts: Uint8Array<ArrayBuffer>[] }
    | undefined;
  let queuedBytes = 0;
  let queue = Promise.resolve();
  let queued = 0;
  function send(value: ProjectSyncPacket) {
    if (channel.readyState !== "open" || channel.bufferedAmount > 1048576)
      throw new Error("Unavailable");
    channel.send(encode(value));
  }
  function stop(conflict = false) {
    revision++;
    partial = undefined;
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
  function enqueue(action: () => Promise<void>, size = 0) {
    const token = revision;
    if (queued >= 40 || queuedBytes + size > 2 * limit) {
      stop(true);
      return;
    }
    queued++;
    queuedBytes += size;
    queue = queue.then(async () => {
      try {
        if (token === revision) await action();
      } catch {
        if (token === revision) stop(true);
      } finally {
        queued--;
        queuedBytes -= size;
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
          if (current.folder) {
            const found = await scanFolder(current.folder, () => current === local);
            if (current !== local) return;
            for (const name of current.files.keys())
              if (!found.has(name)) throw new Error("Deleted");
            for (const [name, handle] of found) {
              const old = current.files.get(name);
              current.files.set(name, { ...old, handle, hash: old?.hash ?? "new" });
            }
          }
          for (const [name, file] of current.files) {
            const source = await file.handle.getFile();
            const stamp = source.lastModified + "-" + source.size;
            if (file.stamp === stamp && performance.now() - (file.checked ?? 0) < 30000) continue;
            const next = await readBytes(source);
            file.stamp = stamp;
            file.checked = performance.now();
            if (current !== local || target !== peer) return;
            if (next.hash === file.hash) continue;
            for (let offset = 0; offset < next.bytes.length || offset === 0; offset += chunk) {
              await drain(channel);
              if (current !== local || target !== peer) return;
              send({
                kind: "edit",
                offset,
                more: offset + chunk < next.bytes.length,
                id: current.id,
                target: target.id,
                name,
                base: file.hash,
                data: Encoding.encode(next.bytes.subarray(offset, offset + chunk)),
              });
            }
            if (file.hash === "new") notify({ phase: "live", names: [...current.files.keys()] });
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
    const folder = local.folder;
    if (
      Boolean(folder) !== Boolean(peer.folder) ||
      hashes.size !== peer.files.length ||
      new Set([...names, ...hashes.keys()]).size > 20
    ) {
      stop(true);
      return;
    }
    for (const [name, hash] of hashes) {
      const file = local.files.get(name);
      if ((folder && !eligible(name)) || (file ? file.hash !== hash : !folder)) {
        stop(true);
        return;
      }
    }
    for (const [name, file] of local.files) {
      if (!hashes.has(name)) {
        if (!folder) {
          stop(true);
          return;
        }
        file.hash = "new";
      }
    }
    notify({ phase: "live", names });
    schedule();
  }
  async function startFolder(folder: FileSystemDirectoryHandle) {
    if (local) throw new Error("Already syncing");
    const token = ++revision;
    const files = new Map<string, Tracked>();
    for (const [name, handle] of await scanFolder(folder, () => token === revision)) {
      files.set(name, { handle, hash: (await read(handle)).hash });
      if (token !== revision) return;
    }
    if (token !== revision) return;
    const id = SecureRandom.uuidV4Unsafe();
    send({
      kind: "start",
      folder: true,
      id,
      files: [...files].map(([name, file]) => ({ name, hash: file.hash })),
    });
    local = { id, folder, files };
    match();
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
    receive(msg);
  };
  function receive(msg: Edit) {
    const decoded = Encoding.decode(msg.data);
    const offset = msg.offset ?? 0;
    if (
      decoded._tag === "Failure" ||
      decoded.success.length > chunk ||
      offset !== (partial?.size ?? 0) ||
      offset + decoded.success.length > limit ||
      (msg.more && decoded.success.length !== chunk) ||
      (partial && (partial.name !== msg.name || partial.base !== msg.base))
    )
      return stop(true);
    const parts = partial?.parts ?? [];
    parts.push(new Uint8Array(decoded.success));
    const size = offset + decoded.success.length;
    if (msg.more) {
      partial = { parts, size, name: msg.name, base: msg.base };
      return;
    }
    partial = undefined;
    enqueue(async () => {
      const session = local;
      if (!session) return;
      let file = session.files.get(msg.name);
      const token = revision;
      const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
      const hash = await digest(bytes);
      if (token !== revision) return;
      const added = !file;
      if (!file) {
        if (!session.folder || msg.base !== "new" || session.files.size >= 20)
          throw new Error("Conflict");
        const handle = await createMissing(session.folder, msg.name, () => token === revision);
        file = { handle, hash: await digest(new Uint8Array()) };
      } else if (msg.base !== file.hash || msg.base === "new") throw new Error("Conflict");
      if (session.folder && (await session.folder.resolve(file.handle))?.join("/") !== msg.name)
        throw new Error("Moved");
      if (token !== revision) return;
      const writer = await file.handle.createWritable();
      try {
        await writer.write(bytes);
        // External editors can save while the temporary file is being staged.
        if ((await read(file.handle)).hash !== file.hash || token !== revision)
          throw new Error("Conflict");
        await writer.close();
        file.hash = hash;
        delete file.stamp;
        if (added && session === local) {
          session.files.set(msg.name, file);
          notify({ phase: "live", names: [...session.files.keys()] });
        }
      } catch (error) {
        await writer.abort().catch(() => undefined);
        throw error;
      }
    }, size);
  }
  channel.onclose = () => stop();
  return {
    start,
    startFolder,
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
