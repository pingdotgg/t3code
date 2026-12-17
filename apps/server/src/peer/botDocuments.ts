// oxlint-disable effecttsgo/node-builtin-import -- O_NOFOLLOW, O_NONBLOCK and link(2) are needed for safe, exclusive file installation.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { BotChange, BotDocument } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const maxBytes = 1024 * 1024;
const reserved =
  /^(?:agents|claude|gemini|copilot-instructions|instructions|skill|memory|soul|identity|heartbeat|tools|bootstrap|user)\./i;
const privateName =
  /(?:secret|credential|password|passwd|token|api[-_ ]?key|private[-_ ]?key|auth|cookie|session|schedule|lock|hook|node_modules|^keys?\b|^state\b|^runtime\b|^config\b|^cache\b|^logs?\b|^tasks?\.json|^settings\b|^cron\b|^tmp$)/i;
const confidential =
  /-----BEGIN [^\n]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|cookie|token)["']?\s*[:=]|\b(?:Bearer\s+\S+|sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_\w+|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+)|\{\{(?:SECRET|PASSWORD)_/i;
export const sensitive = (text: string) => confidential.test(text);
const conflictSuffix = /\.conflict-[a-f0-9]{64}\.txt$/;
const validPart = (part: string) =>
  /^[\p{L}\p{M}\p{N}_-][\p{L}\p{M}\p{N}_ .()-]*$/u.test(part) &&
  !/[ .]$/.test(part) &&
  !privateName.test(part) &&
  !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part);
function allowed(name: string) {
  const parts = name.split("/");
  const last = parts.at(-1)!;
  return (
    parts.length <= 12 &&
    parts.every(validPart) &&
    !reserved.test(last) &&
    /\.(?:txt|md|markdown|csv|tsv|rst)$/i.test(last) &&
    !conflictSuffix.test(last)
  );
}
const safeText = (text: string) =>
  text.isWellFormed() &&
  !text.includes("\0") &&
  !text.startsWith("#!") &&
  !sensitive(text) &&
  Buffer.byteLength(text) <= maxBytes;
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

async function readDocument(file: string) {
  const handle = await NodeFSP.open(
    file,
    NodeFSP.constants.O_RDONLY | NodeFSP.constants.O_NOFOLLOW | NodeFSP.constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o111 || stat.size > maxBytes) return;
    const bytes = await handle.readFile();
    const text = bytes.toString("utf8");
    if (Buffer.from(text).equals(bytes) && safeText(text)) return text;
  } finally {
    await handle.close();
  }
}

async function checkDirectory(dir: string) {
  if (
    !(await NodeFSP.lstat(dir)).isDirectory() ||
    (await NodeFSP.realpath(dir)).normalize() !== dir.normalize()
  )
    throw new Error("Unsafe bot directory");
}

export async function scan(root: string) {
  await checkDirectory(root);
  const files: BotDocument[] = [];
  const blocked: string[] = [];
  async function visit(parts: string[]) {
    const dir = NodePath.join(root, ...parts);
    await checkDirectory(dir);
    for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
      if (!validPart(entry.name)) continue;
      const path = [...parts, entry.name].join("/");
      if (entry.isDirectory() && parts.length < 11) await visit([...parts, entry.name]);
      if (!entry.isFile() || !allowed(path)) {
        if (entry.isSymbolicLink() || allowed(path)) blocked.push(digest(path));
        continue;
      }
      const text = await readDocument(NodePath.join(root, path));
      if (text !== undefined) files.push({ path, hash: digest(text), text });
      else blocked.push(digest(path));
    }
  }
  await visit([]);
  return { files, blocked };
}

async function install(file: string, text: string) {
  const temp = NodePath.join(NodePath.dirname(file), `.sync-${NodeCrypto.randomUUID()}`);
  await NodeFSP.writeFile(temp, text, { flag: "wx", mode: 0o600 });
  try {
    await NodeFSP.link(temp, file);
  } finally {
    await NodeFSP.unlink(temp);
  }
}

export async function apply(root: string, dir: string, changes: readonly BotChange[]) {
  for (const { path, expected, text } of changes) {
    const conflict = conflictSuffix.test(path);
    if (
      !allowed(path.replace(conflictSuffix, "")) ||
      (text !== null && !safeText(text)) ||
      (conflict &&
        (text === null || expected !== null || !path.endsWith(`.conflict-${digest(text)}.txt`)))
    )
      throw new Error("Invalid bot document");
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
    const current = await readDocument(target).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return null;
    });
    if (current === text) continue;
    if (current === undefined || (current === null ? null : digest(current)) !== expected)
      throw new Error("Bot document changed during transfer");
    if (current !== null) {
      const backups = NodePath.join(dir, "bot-backups");
      await NodeFSP.mkdir(backups, { recursive: true, mode: 0o700 });
      const backup = NodePath.join(backups, `${digest(path)}-${NodeCrypto.randomUUID()}.bak`);
      await checkDirectory(backups);
      await checkDirectory(parent);
      await NodeFSP.rename(target, backup);
      if ((await readDocument(backup)) !== current) {
        await NodeFSP.link(backup, target);
        await NodeFSP.unlink(backup);
        throw new Error("Concurrent bot edit");
      }
    }
    if (text !== null) await install(target, text);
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

export function reconcile(
  local: readonly BotDocument[],
  remote: readonly BotDocument[],
  base: Map<string, string>,
  blocked: Set<string>,
) {
  const here = new Map(local.map((doc) => [doc.path, doc]));
  const there = new Map(remote.map((doc) => [doc.path, doc]));
  const pull: BotChange[] = [];
  const push: BotChange[] = [];
  const next = new Map<string, string>();
  const paths = new Set([...here.keys(), ...there.keys(), ...base.keys()]);
  if (new Set([...paths].map((path) => path.normalize().toLowerCase())).size !== paths.size)
    throw new Error("Ambiguous bot document names");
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
    if (l?.hash === r?.hash) {
      if (l) next.set(path, l.hash);
      continue;
    }
    if (r && (r.text === undefined || digest(r.text) !== r.hash))
      throw new Error("Incomplete document transfer");
    if (l && r && l.hash !== previous && r.hash !== previous) {
      const copy = { path: `${path}.conflict-${l.hash}.txt`, expected: null, text: l.text! };
      push.push(copy);
      pull.push(copy);
    }
    if (r?.hash === previous || (!r && l?.hash !== previous)) {
      push.push({ path, expected: r?.hash ?? null, text: l?.text ?? null });
      if (l) next.set(path, l.hash);
    } else {
      pull.push({ path, expected: l?.hash ?? null, text: r?.text ?? null });
      if (r) next.set(path, r.hash);
    }
  }
  return { pull, push, next };
}
