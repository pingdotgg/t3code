// oxlint-disable effecttsgo/node-builtin-import -- O_NOFOLLOW, O_NONBLOCK and link(2) are needed for safe, exclusive file installation.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { BotChange, BotDocument } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const MAX_BYTES = 2 * 1024 * 1024;
const CONFLICT_SUFFIX = /\.conflict-[a-f0-9]{64}\.txt$/;

/** High-confidence credential literals blocked across every synced file and message. */
const hardSecret =
  /-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:Bearer\s+\S{8,}|sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_\w+|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+)|\{\{(?:SECRET|PASSWORD)_/i;

/** Broader key/value secret pattern applied to prose docs and conversation messages. */
const proseSecret =
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|cookie|token)["']?\s*[:=]/i;

export const sensitive = (text: string) => hardSecret.test(text) || proseSecret.test(text);

const CODE_OR_CONFIG_EXT = /\.(?:json|jsonc|yml|yaml|mjs|js|cjs|ts|mts|sh)$/i;
const SCRIPT_EXT = /\.(?:sh|mjs|js|cjs|ts|mts)$/i;
const PROSE_EXT = /\.(?:txt|md|markdown|csv|tsv|rst)$/i;
const ALLOWED_EXT = /\.(?:txt|md|markdown|csv|tsv|rst|json|jsonc|yml|yaml|mjs|js|cjs|ts|mts|sh)$/i;
const ROOT_DOTFILES = new Set([".gitignore", ".env.example"]);
const WORKSPACE_STATE_DOTFILES = new Set([".rules.json", ".send-guard.json"]);

/** Directories whose contents stay strictly local (git metadata, deps, rolling backups, task scratch). */
const SKIPPED_DIRS = new Set([".git", "node_modules", ".DS_Store", "tmp"]);
const SKIPPED_REL_PREFIXES = ["workspace/backup", ".agents/ai-tasks"];

/** Filenames that stay machine-local or are synced through dedicated handlers (SQLite). */
const SKIPPED_FILE_PATTERNS = [
  /^\.env(?!\.example$)/i,
  /\.sqlite(?:-(?:wal|shm|journal))?$/i,
  /\.db(?:-(?:wal|shm|journal))?$/i,
  /\.bak$/i,
  /^\.DS_Store$/,
  /^\.sync-/,
];

const PRIVATE_SEGMENT =
  /(?:^secret|credential|password|passwd|private[-_ ]?key|cookie|^keys?$|^cache$|^logs?$)/i;

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

function validSegment(part: string, depth: number, parentRel: string): boolean {
  if (!part || part === "." || part === ".." || /[ .]$/.test(part)) return false;
  if (WINDOWS_RESERVED.test(part) || SKIPPED_DIRS.has(part)) return false;
  if (part.startsWith(".")) {
    if (depth === 0 && (part === ".claude" || ROOT_DOTFILES.has(part))) return true;
    if (parentRel === "workspace/state" && WORKSPACE_STATE_DOTFILES.has(part)) return true;
    return false;
  }
  if (!/^[\p{L}\p{M}\p{N}_-][\p{L}\p{M}\p{N}_ .()-]*$/u.test(part)) return false;
  if (PRIVATE_SEGMENT.test(part)) return false;
  return true;
}

function allowed(name: string): boolean {
  if (!name || name.startsWith("/") || name.endsWith("/") || name.includes("\\")) return false;
  const parts = name.split("/");
  if (parts.length > 12) return false;
  for (let i = 0; i < parts.length; i += 1) {
    const parentRel = parts.slice(0, i).join("/");
    if (!validSegment(parts[i]!, i, parentRel)) return false;
  }
  if (SKIPPED_REL_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix + "/"))) {
    return false;
  }
  if (name === ".claude/settings.local.json") return false;
  if (name.startsWith("workspace/tracking/.watch")) return false;
  const last = parts.at(-1)!;
  if (CONFLICT_SUFFIX.test(last)) return false;
  if (SKIPPED_FILE_PATTERNS.some((pattern) => pattern.test(last))) return false;
  if (parts.length === 1 && ROOT_DOTFILES.has(last)) return true;
  if (
    parts.length === 3 &&
    parts[0] === "workspace" &&
    parts[1] === "state" &&
    WORKSPACE_STATE_DOTFILES.has(last)
  ) {
    return true;
  }
  return ALLOWED_EXT.test(last);
}

function isProseDocument(relPath: string): boolean {
  return PROSE_EXT.test(relPath) && !CODE_OR_CONFIG_EXT.test(relPath);
}

function canExecute(relPath: string): boolean {
  return SCRIPT_EXT.test(relPath);
}

function safeTextForPath(relPath: string, text: string): boolean {
  if (!text.isWellFormed() || text.includes("\0") || Buffer.byteLength(text) > MAX_BYTES) {
    return false;
  }
  if (hardSecret.test(text)) return false;
  if (isProseDocument(relPath) && proseSecret.test(text)) return false;
  return true;
}

const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

async function readDocument(file: string, relPath: string) {
  const handle = await NodeFSP.open(
    file,
    NodeFSP.constants.O_RDONLY | NodeFSP.constants.O_NOFOLLOW | NodeFSP.constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) return;
    const executable = Boolean(stat.mode & 0o111) && canExecute(relPath);
    if (Boolean(stat.mode & 0o111) && !canExecute(relPath)) return;
    const bytes = await handle.readFile();
    const text = bytes.toString("utf8");
    if (Buffer.from(text).equals(bytes) && safeTextForPath(relPath, text)) {
      return { text, executable };
    }
  } finally {
    await handle.close();
  }
}

export async function checkDirectory(dir: string) {
  if (
    !(await NodeFSP.lstat(dir)).isDirectory() ||
    (await NodeFSP.realpath(dir)).normalize() !== dir.normalize()
  ) {
    throw new Error("Unsafe bot directory");
  }
}

export async function scan(root: string) {
  await checkDirectory(root);
  const files: BotDocument[] = [];
  const blocked: string[] = [];

  async function visit(parts: string[]) {
    const dir = NodePath.join(root, ...parts);
    await checkDirectory(dir);
    const parentRel = parts.join("/");
    for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
      const relPath = [...parts, entry.name].join("/");
      if (
        SKIPPED_REL_PREFIXES.some(
          (prefix) => relPath === prefix || relPath.startsWith(prefix + "/"),
        )
      ) {
        continue;
      }
      if (!validSegment(entry.name, parts.length, parentRel)) {
        if (entry.isSymbolicLink()) blocked.push(digest(relPath));
        continue;
      }
      if (entry.isDirectory() && parts.length < 11) {
        await visit([...parts, entry.name]);
        continue;
      }
      if (!entry.isFile() || !allowed(relPath)) {
        if (entry.isSymbolicLink() || allowed(relPath)) blocked.push(digest(relPath));
        continue;
      }
      const doc = await readDocument(NodePath.join(root, relPath), relPath);
      if (doc !== undefined) {
        files.push({
          path: relPath,
          hash: digest(doc.text),
          text: doc.text,
          ...(doc.executable ? { executable: true } : {}),
        });
      } else {
        blocked.push(digest(relPath));
      }
    }
  }

  await visit([]);
  return { files, blocked };
}

async function install(file: string, text: string, executable: boolean) {
  const temp = NodePath.join(NodePath.dirname(file), `.sync-${NodeCrypto.randomUUID()}`);
  await NodeFSP.writeFile(temp, text, { flag: "wx", mode: executable ? 0o700 : 0o600 });
  try {
    await NodeFSP.link(temp, file);
  } finally {
    await NodeFSP.unlink(temp);
  }
}

export async function apply(root: string, dir: string, changes: readonly BotChange[]) {
  for (const { path, expected, text, executable } of changes) {
    const conflict = CONFLICT_SUFFIX.test(path);
    const basePath = conflict ? path.replace(CONFLICT_SUFFIX, "") : path;
    if (
      !allowed(basePath) ||
      (text !== null && !safeTextForPath(basePath, text)) ||
      (executable === true && !canExecute(basePath)) ||
      (conflict &&
        (text === null || expected !== null || !path.endsWith(`.conflict-${digest(text)}.txt`)))
    ) {
      throw new Error("Invalid bot document");
    }
    await checkDirectory(root);
    const target = NodePath.join(root, path);
    let parent = root;
    for (const part of path.split("/").slice(0, -1)) {
      parent = NodePath.join(parent, part);
      await NodeFSP.mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await checkDirectory(parent);
    }
    const current = await readDocument(target, basePath).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return null;
    });
    const wantExec = executable === true;
    if (
      current !== undefined &&
      current !== null &&
      current.text === text &&
      current.executable === wantExec
    ) {
      continue;
    }
    if (current === null && text === null) continue;
    if (current === undefined || (current === null ? null : digest(current.text)) !== expected) {
      throw new Error("Bot document changed during transfer");
    }
    if (current !== null) {
      const backups = NodePath.join(dir, "bot-backups");
      await NodeFSP.mkdir(backups, { recursive: true, mode: 0o700 });
      const backup = NodePath.join(backups, `${digest(path)}-${NodeCrypto.randomUUID()}.bak`);
      await checkDirectory(backups);
      await checkDirectory(parent);
      await NodeFSP.rename(target, backup);
      const backedUp = await readDocument(backup, basePath);
      if (backedUp === undefined || backedUp.text !== current.text) {
        await NodeFSP.link(backup, target);
        await NodeFSP.unlink(backup);
        throw new Error("Concurrent bot edit");
      }
    }
    if (text !== null) await install(target, text, wantExec);
  }
}

const Base = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));
const decodeBase = Schema.decodeSync(Schema.fromJsonString(Base));

export async function loadBase(file: string) {
  try {
    return new Map(decodeBase(await NodeFSP.readFile(file, "utf8")));
  } catch (error) {
    if (!missing(error)) throw error;
    return new Map<string, string>();
  }
}

export async function saveBase(file: string, base: Map<string, string>) {
  const tmp = `${file}.${NodeCrypto.randomUUID()}`;
  await NodeFSP.writeFile(tmp, JSON.stringify([...base]), { mode: 0o600, flag: "wx" });
  await NodeFSP.rename(tmp, file);
}

export type ReconcileMode = "three-way" | "prefer-local" | "prefer-remote";

export function reconcile(
  local: readonly BotDocument[],
  remote: readonly BotDocument[],
  base: Map<string, string>,
  blocked: Set<string>,
  mode: ReconcileMode = "three-way",
) {
  const here = new Map(local.map((doc) => [doc.path, doc]));
  const there = new Map(remote.map((doc) => [doc.path, doc]));
  const pull: BotChange[] = [];
  const push: BotChange[] = [];
  const next = new Map<string, string>();
  const paths = new Set([...here.keys(), ...there.keys(), ...base.keys()]);
  if (new Set([...paths].map((path) => path.normalize().toLowerCase())).size !== paths.size) {
    throw new Error("Ambiguous bot document names");
  }
  for (const path of paths) {
    const l = here.get(path);
    const r = there.get(path);
    const previous = base.get(path);
    const parts = path.split("/");
    if (
      parts.some((_, i) => blocked.has(digest(parts.slice(0, i + 1).join("/")))) ||
      (r && r.hash !== l?.hash && r.text === undefined)
    ) {
      if (previous) next.set(path, previous);
      continue;
    }
    if (l?.hash === r?.hash && Boolean(l?.executable) === Boolean(r?.executable)) {
      if (l) next.set(path, l.hash);
      continue;
    }
    if (r && (r.text === undefined || digest(r.text) !== r.hash)) {
      throw new Error("Incomplete document transfer");
    }
    if (mode === "prefer-local") {
      push.push({
        path,
        expected: r?.hash ?? null,
        text: l?.text ?? null,
        ...(l?.executable ? { executable: true } : {}),
      });
      if (l) next.set(path, l.hash);
      continue;
    }
    if (mode === "prefer-remote") {
      pull.push({
        path,
        expected: l?.hash ?? null,
        text: r?.text ?? null,
        ...(r?.executable ? { executable: true } : {}),
      });
      if (r) next.set(path, r.hash);
      continue;
    }
    if (l && r && l.hash !== previous && r.hash !== previous && isProseDocument(path)) {
      const copy: BotChange = {
        path: `${path}.conflict-${l.hash}.txt`,
        expected: null,
        text: l.text!,
      };
      push.push(copy);
      pull.push(copy);
    }
    if (r?.hash === previous || (!r && l?.hash !== previous)) {
      push.push({
        path,
        expected: r?.hash ?? null,
        text: l?.text ?? null,
        ...(l?.executable ? { executable: true } : {}),
      });
      if (l) next.set(path, l.hash);
    } else {
      pull.push({
        path,
        expected: l?.hash ?? null,
        text: r?.text ?? null,
        ...(r?.executable ? { executable: true } : {}),
      });
      if (r) next.set(path, r.hash);
    }
  }
  return { pull, push, next };
}
