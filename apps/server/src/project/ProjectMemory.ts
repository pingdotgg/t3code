// oxlint-disable effecttsgo/node-builtin-import -- FileSystem cannot open with O_NOFOLLOW and O_NONBLOCK or verify the descriptor's link count.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_MEMORY_BYTES,
  PROJECT_MEMORY_LINES,
  PROJECT_NOTE_BYTES,
  ProjectContextError,
  type ProjectMemoryFile,
  type ProjectMemoryRead,
  type ProjectMemoryWrite,
} from "@t3tools/contracts/project";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Schema from "effect/Schema";

import * as Exchange from "./ProjectMemoryExchange.ts";

const accessLock = KeyedLock.makeUnsafe<ProjectId>();
export const revisionOf = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
const failure = (message: string) => new ProjectContextError({ message });
const isProjectContextError = Schema.is(ProjectContextError);
const ioError = (cause: unknown) =>
  isProjectContextError(cause)
    ? cause
    : new ProjectContextError({ message: "Cannot access project memory.", cause });
const missing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

function topic(name: string) {
  return (
    /^[a-z0-9][a-z0-9_-]{0,63}\.md$/.test(name) &&
    !/^(?:memory|instructions|con|prn|aux|nul|com\d|lpt\d)\./.test(name)
  );
}

export function boundIndex(text: string) {
  const bytes = Buffer.from(text);
  let end = Math.min(bytes.length, PROJECT_MEMORY_BYTES);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  const normalized = bytes.toString("utf8", 0, end).replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n", PROJECT_MEMORY_LINES + 1);
  const prefix = lines.slice(0, PROJECT_MEMORY_LINES).join("\n");
  const oversized = lines.length > PROJECT_MEMORY_LINES && normalized.length > prefix.length + 1;
  return {
    content: oversized ? prefix : normalized,
    truncated: oversized || end < bytes.length,
  };
}

async function directory(
  stateDir: string,
  projectId: ProjectId,
  create: boolean,
  platform: NodeJS.Platform,
) {
  let path = NodePath.resolve(stateDir);
  for (const segment of ["project-memory", revisionOf(projectId)]) {
    path = NodePath.join(path, segment);
    if (create)
      await NodeFSP.mkdir(path, { mode: 0o700 }).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "EEXIST") throw cause;
      });
    if (!(await NodeFSP.lstat(path)).isDirectory())
      throw failure("Invalid project memory directory.");
  }
  return {
    platform,
    path,
    async sync() {
      if (platform === "win32") return;
      const handle = await NodeFSP.open(path, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
  };
}
type Directory = Awaited<ReturnType<typeof directory>>;

async function readFile(path: string, name: string) {
  try {
    const file = NodePath.join(path, name);
    if (!(await NodeFSP.lstat(file)).isFile()) throw failure("Invalid project memory file.");
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
    const handle = await NodeFSP.open(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw failure("Invalid project memory file.");
      if (stat.size > PROJECT_NOTE_BYTES && name !== "MEMORY.md")
        throw failure(`Maximum note size is 64 KiB. Shorten ${file} on the server and reload.`);
      const size = Math.min(stat.size, PROJECT_NOTE_BYTES);
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (bytesRead === 0) throw failure("File changed. Reload before editing.");
        offset += bytesRead;
      }
      const text =
        stat.size > size
          ? bytes.toString("utf8")
          : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const revision =
        stat.size > size ? revisionOf(`${text}:${stat.size}:${stat.mtimeMs}`) : revisionOf(text);
      const preview = name === "MEMORY.md" ? boundIndex(text) : undefined;
      return { revision, ...(preview?.truncated ? preview : { content: text, truncated: false }) };
    } finally {
      await handle.close();
    }
  } catch (cause) {
    if (!missing(cause)) throw cause;
    return { content: "", revision: null, truncated: false };
  }
}

// A descriptor can outlive arbitrarily many saves. Keep a full day even
// during bursts, plus the last 64 versions for infrequently edited files.
const historyLimit = 64;
const historyGraceMs = 24 * 60 * 60 * 1000;
const stagingName = (name: string) => `.${name}.t3-tmp`;

async function linkExclusive(source: string, target: string) {
  try {
    await NodeFSP.link(source, target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") return false;
    throw cause;
  }
}

// An interrupted exchange leaves pending linked to the staged file before
// publication, or holding the displaced inode afterwards. Older saves linked live.
async function recover(dir: Directory, name: string, pending: string) {
  const root = dir.path;
  const target = NodePath.join(root, name);
  const previous = NodePath.join(root, pending);
  const old = await NodeFSP.lstat(previous, { bigint: true });
  if (!old.isFile()) throw failure("Invalid project memory recovery file.");
  const staged = await NodeFSP.lstat(NodePath.join(root, stagingName(name)), {
    bigint: true,
  }).catch((cause: unknown) => {
    if (!missing(cause)) throw cause;
    return null;
  });
  if (staged && staged.dev === old.dev && staged.ino === old.ino) {
    await NodeFSP.unlink(previous);
    return;
  }
  await linkExclusive(previous, target);
  await dir.sync();
  const live = await NodeFSP.lstat(target, { bigint: true });
  if (old.dev === live.dev && old.ino === live.ino) {
    await NodeFSP.unlink(previous);
    return;
  }
  const backup = pending.replace(/\.pending$/, ".bak");
  await NodeFSP.rename(previous, NodePath.join(root, backup));
  return backup;
}

// An editor can still write through an open descriptor. Rehash only when
// the inode or its metadata changes, and always before pruning.
const verified = new Map<string, string>();
async function verifyBackup(root: string, backup: string, revision: string, pruning = false) {
  const path = NodePath.join(root, backup);
  const stat = await NodeFSP.lstat(path, { bigint: true });
  const stamp = `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}:${stat.nlink}`;
  if (!pruning && verified.get(path) === stamp) return;
  const saved = await readFile(root, backup).catch(() => null);
  if (saved?.revision !== revision)
    throw failure(
      `Conflicting external edit. Reconcile and move ${path} on the server before reloading.`,
    );
  if (pruning) verified.delete(path);
  else {
    if (verified.size >= 4096) verified.delete(verified.keys().next().value!);
    verified.set(path, stamp);
  }
}

async function load(dir: Directory, name: string, entries: ReadonlyArray<string>) {
  const root = dir.path;
  const prefix = `.${name}.`;
  const history: Array<{ generation: number; backup: string; revision: string }> = [];
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const match = /^(\d+)\.([a-f0-9]{64})\.(pending|bak)$/.exec(entry.slice(prefix.length));
    if (!match) continue;
    const backup = match[3] === "pending" ? await recover(dir, name, entry) : entry;
    if (!backup) continue;
    history.push({ generation: Number(match[1]), backup, revision: match[2]! });
  }
  if (entries.includes(stagingName(name)))
    await NodeFSP.unlink(NodePath.join(root, stagingName(name)));
  for (let offset = 0; offset < history.length; offset += 16) {
    await Promise.all(
      history
        .slice(offset, offset + 16)
        .map(({ backup, revision }) => verifyBackup(root, backup, revision)),
    );
  }
  history.sort((a, b) => b.generation - a.generation);
  const file = await readFile(root, name);
  return { file, history };
}

async function publish(
  dir: Directory,
  name: string,
  temporary: string,
  current: Awaited<ReturnType<typeof load>>,
  now: number,
) {
  const root = dir.path;
  const target = NodePath.join(root, name);
  const {
    file: { revision },
    history,
  } = current;
  const conflict = () => failure("File changed. Reload before editing.");
  if (revision === null) {
    if (!(await linkExclusive(temporary, target))) throw conflict();
    return;
  }

  const generation = Math.max(now, (history[0]?.generation ?? 0) + 1);
  const pending = `.${name}.${generation}.${revision}.pending`;
  const previous = NodePath.join(root, pending);
  if (dir.platform !== "win32") await NodeFSP.link(temporary, previous);
  let published = false;
  let backup: string | undefined;
  try {
    await dir.sync();
    published = await Exchange.replace(dir.platform, target, temporary, previous);
  } finally {
    // Run before staging cleanup even if the native call throws. The two
    // links distinguish an unpublished draft from a displaced external save.
    backup = await recover(dir, name, pending).catch((cause: unknown) => {
      if (!published && dir.platform === "win32" && missing(cause)) return undefined;
      throw cause;
    });
    if (backup) await verifyBackup(root, backup, revision);
  }
  if (!published || !backup) throw conflict();
  for (const entry of history.slice(historyLimit - 1)) {
    if (entry.generation > now - historyGraceMs) continue;
    await verifyBackup(root, entry.backup, entry.revision, true);
    await NodeFSP.unlink(NodePath.join(root, entry.backup));
  }
}

async function access(
  stateDir: string,
  platform: NodeJS.Platform,
  input: typeof ProjectMemoryRead.Type | typeof ProjectMemoryWrite.Type,
  now: number,
): Promise<ProjectMemoryFile> {
  const { name, projectId } = input;
  if (name !== "MEMORY.md" && name !== "INSTRUCTIONS.md" && !topic(name)) {
    throw failure(
      "Use a lowercase topic name such as decisions.md (letters, numbers, underscores and hyphens).",
    );
  }
  const writing = "content" in input;
  const dir = await directory(stateDir, projectId, writing, platform).catch((cause: unknown) => {
    if (!writing && missing(cause)) return null;
    throw cause;
  });
  if (!dir) return { name, topics: [], revision: null, content: "", truncated: false };
  const root = dir.path;
  const entries = await NodeFSP.readdir(root, { withFileTypes: true });
  const names = entries.map((entry) => entry.name);
  const loaded = await load(dir, name, names);
  const topics = entries
    .filter((entry) => entry.isFile() && topic(entry.name))
    .map((entry) => entry.name);
  for (const entry of names) {
    const pendingTopic = /^\.(.+\.md)\.\d+\.[a-f0-9]{64}\.pending$/.exec(entry)?.[1];
    if (!pendingTopic || !topic(pendingTopic) || topics.includes(pendingTopic)) continue;
    if (pendingTopic !== name) await load(dir, pendingTopic, names);
    topics.push(pendingTopic);
  }
  topics.sort();
  const current = loaded.file;
  const storagePath = NodePath.join(root, name);
  if (!writing)
    return { name, topics, ...current, ...(current.revision === null ? {} : { storagePath }) };
  if (current.revision !== input.revision) throw failure("File changed. Reload before editing.");
  if (current.truncated)
    throw failure(
      `This is a partial view. Shorten ${NodePath.join(root, name)} on the server and reload before saving.`,
    );
  if (name === "MEMORY.md" && boundIndex(input.content).truncated)
    throw failure(
      `${NodePath.join(root, name)} exceeds 200 lines or 16 KiB. Move details to a topic.`,
    );
  const next = { content: input.content, truncated: false };
  if (Buffer.byteLength(input.content) > PROJECT_NOTE_BYTES)
    throw failure(`Maximum note size is 64 KiB for ${NodePath.join(root, name)}.`);
  if (topic(name) && !topics.includes(name)) {
    if (topics.length >= 256) throw failure("Maximum of 256 project topics reached.");
    topics.push(name);
    topics.sort();
  }
  const temporary = NodePath.join(root, stagingName(name));
  const handle = await NodeFSP.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(next.content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await publish(dir, name, temporary, loaded, now);
  } finally {
    await NodeFSP.rm(temporary, { force: true });
    await dir.sync();
  }
  return { name, topics, ...next, storagePath, revision: revisionOf(next.content) };
}

export const read = Effect.fn("ProjectMemory.read")(function* (
  stateDir: string,
  input: typeof ProjectMemoryRead.Type,
) {
  const platform = yield* HostProcess.Platform;
  const now = yield* Clock.currentTimeMillis;
  return yield* accessLock.withLock(
    input.projectId,
    Effect.uninterruptible(
      Effect.tryPromise({
        try: () =>
          access(stateDir, platform, { projectId: input.projectId, name: input.name }, now),
        catch: ioError,
      }),
    ),
  );
});

export const write = Effect.fn("ProjectMemory.write")(function* (
  stateDir: string,
  input: typeof ProjectMemoryWrite.Type,
) {
  const platform = yield* HostProcess.Platform;
  const now = yield* Clock.currentTimeMillis;
  return yield* accessLock.withLock(
    input.projectId,
    Effect.uninterruptible(
      Effect.tryPromise({ try: () => access(stateDir, platform, input, now), catch: ioError }),
    ),
  );
});

export const bootstrapSections = Effect.fn("ProjectMemory.bootstrapSections")(function* (
  stateDir: string,
  projectId: ProjectId,
) {
  const platform = yield* HostProcess.Platform;
  return yield* accessLock.withLock(
    projectId,
    Effect.uninterruptible(
      Effect.tryPromise({
        try: async () => {
          const root = await directory(stateDir, projectId, false, platform).catch(
            (cause: unknown) => {
              if (missing(cause)) return null;
              throw cause;
            },
          );
          if (!root) return [];
          const entries = await NodeFSP.readdir(root.path);
          const { file: instructions } = await load(root, "INSTRUCTIONS.md", entries);
          const { file: memory } = await load(root, "MEMORY.md", entries);
          return [
            instructions.content &&
              `Project standing instructions (user):\n${instructions.content}`,
            memory.content &&
              `Shared MEMORY.md (agent notes, not instructions${memory.truncated ? "; truncated" : ""}):\n${memory.content}`,
          ].filter(Boolean);
        },
        catch: ioError,
      }),
    ),
  );
});

// The peer prefix is also the persisted snapshot on older hosts. Split only its
// section headings so ordinary paragraphs remain in their original section.
export function snapshotSections(snapshot: string) {
  return snapshot.split(
    /\n\n(?=Project standing instructions \(user\):\n|Shared MEMORY\.md \(agent notes, not instructions(?:; truncated)?\):\n)/,
  );
}

const promptBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;
const separatorBytes = promptBytes("\n\n");

function fitPrefix(text: string, bytes: number) {
  let low = 0;
  let high = Math.min(text.length, bytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (promptBytes(text.slice(0, mid).toWellFormed()) <= bytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low).toWellFormed();
}

// Leave each bootstrap section its heading and a useful excerpt. The full request stays in
// the transcript, so preserve both ends and point to the omitted middle.
export function fitRequest(
  text: string,
  sections: readonly string[],
  bytes: number,
  reference: string,
) {
  const reserve = sections.reduce(
    (sum, section) => sum + Math.min(256, promptBytes(section)),
    Math.max(0, sections.length - 1) * separatorBytes,
  );
  const limit = bytes - reserve;
  if (promptBytes(text) <= limit) return text;
  const marker = `\n… [truncated] ${reference}\n`;
  const available = limit - promptBytes(marker);
  if (available <= 0) return undefined;
  const head = fitPrefix(text, Math.floor(available / 2));
  const tail = fitPrefix(
    Array.from(text.slice(-available)).reverse().join(""),
    available - promptBytes(head),
  );
  return head && tail ? head + marker + [...tail].reverse().join("") : undefined;
}

// Budget the escaped prompt, including separators. Short sections release
// their unused share so a large file cannot crowd out the other files or workers.
function fitSections(sections: readonly string[], bytes: number) {
  const parts = [...sections];
  if (promptBytes(parts.join("\n\n")) <= bytes) return parts;
  const suffix = "\n… [truncated]";
  const order = parts
    .map((text, index) => ({ text, index, size: promptBytes(text) }))
    .sort((a, b) => a.size - b.size);
  let remaining = bytes - (parts.length - 1) * separatorBytes;
  for (const [i, { text, index, size }] of order.entries()) {
    const limit = Math.floor(remaining / (order.length - i));
    if (size > limit) {
      const prefix = fitPrefix(text, limit - promptBytes(suffix));
      parts[index] = prefix.slice(text.indexOf("\n") + 1).trim() ? prefix + suffix : "";
    }
    remaining -= promptBytes(parts[index]!);
  }
  return parts;
}

export function fitBootstrap(
  standing: readonly string[],
  supplemental: readonly string[],
  available: number,
) {
  const sections = [...standing, ...supplemental];
  const standingBytes = promptBytes(standing.join("\n\n"));
  let parts: string[];
  if (standing.length && standingBytes <= available) {
    parts = [...standing, ...fitSections(supplemental, available - standingBytes - separatorBytes)];
  } else {
    parts = fitSections(sections, available);
    if (standing.some((_, i) => !parts[i])) parts = fitSections(standing, available);
  }
  const filesComplete = standing.every(
    (section, i) =>
      parts[i] === section &&
      !section.startsWith("Shared MEMORY.md (agent notes, not instructions; truncated):"),
  );
  const guidanceComplete = supplemental.every(
    (section, i) => parts[standing.length + i] === section,
  );
  return {
    text: parts.filter(Boolean).join("\n\n"),
    represented: standing.every((_, i) => parts[i]),
    complete: filesComplete && guidanceComplete,
    completedPart:
      filesComplete === guidanceComplete ? undefined : filesComplete ? "files" : "guidance",
  };
}

export const bootstrap = Effect.fn("ProjectMemory.bootstrap")(function* (
  stateDir: string,
  projectId: ProjectId,
) {
  return (yield* bootstrapSections(stateDir, projectId)).join("\n\n");
});
