import { ProjectPacket, type SharedProjectItem } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Encoding from "effect/encoding/Base64";
import * as Schema from "effect/Schema";

import { createRoomRender } from "./roomRender";
const json = Schema.fromJsonString(ProjectPacket);
const encode = Schema.encodeSync(json);
const decode = Schema.decodeUnknownOption(json);
const uuid = () => SecureRandom.uuidV4Unsafe();
const chunk = 32768;
type Handle = FileSystemFileHandle | FileSystemDirectoryHandle;
type Response = Extract<ProjectPacket, { kind: "error" | "data" | "list" }>;

function allowed(name: string) {
  return (
    name.length <= 255 &&
    !/^\.|[\\/:\p{Cc}\p{Cf}]|[. ]$/u.test(name) &&
    !/^(?:node_modules|secrets?|credentials?|id_rsa|id_ed25519|desktop\.ini|thumbs\.db)(?:\.|$)|\.(?:key|pem|pfx|p12|kdbx|env|lnk|url|turn\.json)$/i.test(
      name,
    )
  );
}

export function importPath(parts: string[]) {
  if (
    parts.some(
      (name) =>
        !name ||
        !allowed(name) ||
        name.trim() !== name ||
        /[<>?"*|]|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name),
    )
  )
    return null;
  return parts.join("/");
}

export type ImportProject = (
  name: string,
  files: readonly { relativePath: string; createBase64: string }[],
) => Promise<string>;

export async function collectProjectFiles(
  link: ProjectLink,
  selection: Map<string, string>,
  signal: AbortSignal,
) {
  const files = [];
  let remaining = 16 * 1024 * 1024;
  for (const [relativePath, id] of selection) {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    await readProjectFile(
      link,
      id,
      signal,
      {
        async write(bytes) {
          chunks.push(bytes);
          remaining -= bytes.length;
        },
      },
      undefined,
      Math.min(remaining, 4 * 1024 * 1024),
    );
    files.push({
      relativePath,
      createBase64: Encoding.encode(new Uint8Array(await new Blob(chunks).arrayBuffer())),
    });
  }
  return files;
}

export function createProjectLink(
  channel: RTCDataChannel,
  changed: (root: SharedProjectItem | null) => void,
) {
  let root: FileSystemDirectoryHandle | undefined;
  let handles = new Map<string, Handle>();
  const keys = new Map<string, string>();
  let listing: { id: string; items: SharedProjectItem[] } | undefined;
  let serving = 0;
  let listingActive = false;
  const pending = new Map<string, { resolve: (value: Response) => void; reject: () => void }>();
  function cancel() {
    for (const transfer of pending.values()) transfer.reject();
  }
  function send(packet: ProjectPacket) {
    if (channel.readyState !== "open" || channel.bufferedAmount > 2097152)
      throw new Error("Unavailable");
    channel.send(encode(packet));
  }
  const render = createRoomRender(
    send,
    async (id) => {
      const handle = handles.get(id);
      const scope = root;
      if (!scope || handle?.kind !== "file") throw new Error("Unavailable");
      const path = await scope.resolve(handle);
      if (!path || !path.every(allowed) || root !== scope) throw new Error("Unavailable");
      return handle;
    },
    request,
  );
  function reset() {
    render.reset();
    root = undefined;
    keys.clear();
    handles = new Map();
    listing = undefined;
  }
  function share(folder?: FileSystemDirectoryHandle) {
    reset();
    if (!folder) {
      send({ kind: "share", root: null });
      return;
    }
    const id = uuid();
    send({ kind: "share", root: { id, name: folder.name, directory: true } });
    root = folder;
    handles.set(id, folder);
  }
  async function serve({ id, offset, request }: Extract<ProjectPacket, { kind: "get" }>) {
    // Peer input is an opaque capability. Never resolve peer-supplied paths.
    const scope = handles;
    const base = root;
    const handle = scope.get(id);
    if (!handle || !base || serving >= 24 || (handle.kind === "directory" && listingActive)) {
      send({ kind: "error", request });
      return;
    }
    serving++;
    if (handle.kind === "directory") listingActive = true;
    try {
      const relative = await base.resolve(handle);
      if (scope !== handles) return;
      if (!relative || !relative.every(allowed)) throw new Error("Outside share");
      if (handle.kind === "directory") {
        if (!offset || listing?.id !== id) {
          const items: SharedProjectItem[] = [];
          const directory = handle as FileSystemDirectoryHandle & {
            values(): AsyncIterable<Handle>;
          };
          for await (const child of directory.values()) {
            if (scope !== handles) return;
            if (!allowed(child.name)) continue;
            if (items.length >= 10000) throw new Error("Directory too large");
            const location = id + "/" + child.name;
            const key = keys.get(location) ?? uuid();
            if (keys.size >= 25000 && !keys.has(location)) throw new Error("Share too large");
            keys.set(location, key);
            items.push({ name: child.name, directory: child.kind === "directory", id: key });
            scope.set(key, child);
          }
          if (scope !== handles) return;
          items.sort(
            (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
          );
          listing = { id, items };
        }
        if (scope === handles)
          send({
            kind: "list",
            request,
            items: listing.items.slice(offset, offset + 24),
            more: offset + 24 < listing.items.length,
          });
      } else {
        const file = await handle.getFile();
        const bytes = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
        if (scope === handles)
          send({
            kind: "data",
            request,
            size: file.size,
            modified: file.lastModified,
            data: Encoding.encode(bytes),
          });
      }
    } catch {
      if (scope === handles) send({ kind: "error", request });
    } finally {
      serving--;
      if (handle.kind === "directory") listingActive = false;
    }
  }
  function request(id: string, offset: number) {
    return new Promise<Response>((resolve, reject) => {
      if (pending.size >= 24) throw new Error("Transfer in progress");
      const request = uuid();
      send({ kind: "get", id, offset, request });
      const timer = window.setTimeout(() => {
        pending.get(request)?.reject();
      }, 20000);
      pending.set(request, {
        resolve(value) {
          window.clearTimeout(timer);
          pending.delete(request);
          resolve(value);
        },
        reject() {
          window.clearTimeout(timer);
          pending.delete(request);
          reject(new Error("Transfer interrupted"));
        },
      });
    });
  }
  function close() {
    reset();
    render.cancel();
    cancel();
    channel.onmessage = null;
    channel.onclose = null;
    channel.close();
  }
  channel.onmessage = ({ data }) => {
    if (typeof data !== "string" || data.length > 65536) return;
    const packet = decode(data);
    if (packet._tag === "None") return;
    const message = packet.value;
    if (
      message.kind === "render" ||
      message.kind === "renderStatus" ||
      message.kind === "editorProgress" ||
      message.kind === "cancelRender"
    ) {
      render.handle(message);
      return;
    }
    if (message.kind === "share") {
      render.cancel();
      cancel();
      changed(message.root);
    } else if (message.kind === "get") {
      void serve(message).catch(close);
    } else pending.get(message.request)?.resolve(message);
  };
  channel.onclose = () => {
    reset();
    render.cancel();
    cancel();
    changed(null);
  };
  return { share, close, request, cancel, render };
}
export type ProjectLink = ReturnType<typeof createProjectLink>;

export async function readProjectFile(
  link: ProjectLink,
  id: string,
  signal: AbortSignal,
  output?: { write(bytes: Uint8Array<ArrayBuffer>): Promise<void> },
  progress?: (value: number) => void,
  limit = Infinity,
) {
  let offset = 0;
  let version: string | undefined;
  let size = chunk;
  while (!signal.aborted) {
    const count = Math.min(8, Math.ceil((size - offset) / chunk));
    const packets = await Promise.all(
      Array.from({ length: count }, (_, i) => link.request(id, offset + i * chunk)),
    );
    for (const packet of packets) {
      if (packet.kind !== "data" || packet.size > limit || signal.aborted)
        throw new Error("File unavailable");
      const next = packet.size + "-" + packet.modified;
      if (version && version !== next) throw new Error("File changed");
      version = next;
      size = packet.size;
      const bytes = Encoding.decode(packet.data);
      if (
        bytes._tag === "Failure" ||
        bytes.success.length !== Math.min(chunk, packet.size - offset)
      )
        throw new Error("Invalid chunk");
      if (!output) return { size: packet.size, text: new TextDecoder().decode(bytes.success) };
      await output.write(new Uint8Array(bytes.success));
      offset += bytes.success.length;
      progress?.(packet.size ? Math.floor((offset * 100) / packet.size) : 100);
      if (offset === packet.size) return;
    }
  }
  throw new Error("Canceled");
}
