"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parentPort } = require("node:worker_threads");
const zlib = require("node:zlib");

const MAX_GITFILE_BYTES = 4_096;
const MAX_HEAD_BYTES = 256;
const MAX_CONFIG_BYTES = 65_536;
const MAX_PACKED_REFS_BYTES = 262_144;
const MAX_LOOSE_REF_BYTES = 128;
const MAX_LOOSE_COMMIT_COMPRESSED_BYTES = 16_384;
const MAX_LOOSE_COMMIT_INFLATED_BYTES = 65_536;

const OPEN_READ_FLAGS =
  fs.constants.O_RDONLY |
  (typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0);
const HAS_O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === "number";
const OPEN_READ_NOFOLLOW_FLAGS = OPEN_READ_FLAGS | (HAS_O_NOFOLLOW ? fs.constants.O_NOFOLLOW : 0);

const LOOSE_OID_PATTERN = /^[0-9a-f]{40}\r?\n?$/;
const VALID_HEAD_PATTERN = /^(?:ref:[ \t]*refs\/[\x21-\x7e]+|[0-9a-f]{40})\r?\n?$/;
const SECTION_HEADER_PATTERN =
  /^\[([A-Za-z0-9-]+)(?:[ \t]+"((?:[^"\\]|\\.)*)")?\][ \t]*(?:[#;].*)?$/;
const CONFIG_KEY_PATTERN = /^([A-Za-z][A-Za-z0-9-]*)[ \t]*=(.*)$/;
const COMMIT_HEADER_PATTERN = /^commit ([1-9]\d*|0)$/;
const COMMIT_TREE_LINE_PATTERN = /^tree [0-9a-f]{40}$/;
const COMMIT_PARENT_LINE_PATTERN = /^parent [0-9a-f]{40}$/;
const COMMIT_AUTHOR_LINE_PATTERN = /^author [^<>\n]+ <[^<>\n]*> (?:0|[1-9]\d*) [+-]\d{4}$/;
const COMMIT_COMMITTER_LINE_PATTERN = /^committer [^<>\n]+ <[^<>\n]*> (?:0|[1-9]\d*) [+-]\d{4}$/;
const PACKED_REFS_HEADER_PATTERN = /^# pack-refs with:(?: peeled| fully-peeled| sorted)* ?$/;
const PACKED_REF_LINE_PATTERN = /^[0-9a-f]{40} (refs\/[\x21-\x7e]+)$/;
const PACKED_PEELED_LINE_PATTERN = /^\^[0-9a-f]{40}$/;

const GIT_BOOL_TRUE = new Set(["true", "1", "yes", "on"]);
const GIT_BOOL_FALSE = new Set(["false", "0", "no", "off"]);

const CORE_BOOL_KEYS = new Set([
  "filemode",
  "ignorecase",
  "precomposeunicode",
  "symlinks",
  "longpaths",
  "fscache",
  "protectntfs",
  "protecthfs",
  "quotepath",
  "trustctime",
  "fsmonitor",
  "splitindex",
  "sparsecheckout",
  "sparsecheckoutcone",
  "commitgraph",
  "multipackindex",
]);

const CORE_STRING_KEYS = new Set([
  "excludesfile",
  "attributesfile",
  "hookspath",
  "editor",
  "pager",
  "sshcommand",
  "askpass",
]);

const REMOTE_STRING_KEYS = new Set(["url", "fetch", "pushurl", "push"]);
const BRANCH_STRING_KEYS = new Set(["remote", "merge", "description", "t3-merge-base"]);
const USER_STRING_KEYS = new Set(["name", "email", "signingkey"]);
const SUBMODULE_STRING_KEYS = new Set(["url"]);

const CONFIG_ESCAPES = { "\\": "\\", '"': '"', n: "\n", t: "\t", b: "\b" };

// Preserve leading UTF-8 BOM bytes so BOM-prefixed refs and configs are rejected.
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeUtf8(bytes) {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

function isGitBool(value) {
  const lower = value.toLowerCase();
  return GIT_BOOL_TRUE.has(lower) || GIT_BOOL_FALSE.has(lower);
}

function hasUnsafeParentTraversal(target) {
  const segments = target.split(/[\\/]+/);
  let seenNonParent = segments[0] === "";
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (seenNonParent) return true;
    } else {
      seenNonParent = true;
    }
  }
  return false;
}

function parseGitfileTarget(contents) {
  const prefix = "gitdir: ";
  if (!contents.startsWith(prefix)) return undefined;
  const target = contents.slice(prefix.length).replace(/[\r\n]+$/u, "");
  return target === "" ? undefined : target;
}

function parseConfigValue(raw) {
  let inQuotes = false;
  let escaped = false;
  let out = "";
  let pendingUnquotedSpaces = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      const mapped = CONFIG_ESCAPES[ch];
      if (mapped === undefined) return null;
      out += pendingUnquotedSpaces + mapped;
      pendingUnquotedSpaces = "";
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      if (!inQuotes) {
        out += pendingUnquotedSpaces;
        pendingUnquotedSpaces = "";
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) break;
    if (!inQuotes && (ch === " " || ch === "\t")) {
      if (out.length > 0) pendingUnquotedSpaces += ch;
      continue;
    }
    out += pendingUnquotedSpaces + ch;
    pendingUnquotedSpaces = "";
  }
  if (inQuotes || escaped) return null;
  return out;
}

function isValidCoreSetting(key, value, allowBare) {
  const lower = value.toLowerCase();
  if (key === "repositoryformatversion") return value === "0";
  if (key === "bare") {
    return allowBare ? isGitBool(value) : GIT_BOOL_FALSE.has(lower);
  }
  if (key === "logallrefupdates") return isGitBool(value) || lower === "always";
  if (key === "autocrlf") return isGitBool(value) || lower === "input";
  if (key === "untrackedcache") return isGitBool(value) || lower === "keep";
  if (key === "safecrlf") return isGitBool(value) || lower === "warn";
  if (key === "hidedotfiles") return isGitBool(value) || lower === "dotgitonly";
  if (key === "eol") {
    return lower === "lf" || lower === "crlf" || lower === "native";
  }
  if (CORE_BOOL_KEYS.has(key)) return isGitBool(value);
  if (CORE_STRING_KEYS.has(key)) return !value.startsWith("~");
  return false;
}

function isValidKnownConfigSetting(section, hasSubsection, key, value, allowBare) {
  if (section === "core") {
    return !hasSubsection && isValidCoreSetting(key, value, allowBare);
  }
  if (section === "remote") {
    return hasSubsection && REMOTE_STRING_KEYS.has(key);
  }
  if (section === "branch") {
    if (!hasSubsection) return false;
    if (BRANCH_STRING_KEYS.has(key)) return true;
    if (key === "rebase") {
      const lower = value.toLowerCase();
      return isGitBool(value) || lower === "merges" || lower === "interactive";
    }
    return false;
  }
  if (section === "user") {
    return !hasSubsection && USER_STRING_KEYS.has(key);
  }
  if (section === "submodule") {
    if (!hasSubsection) return false;
    if (SUBMODULE_STRING_KEYS.has(key)) return true;
    if (key === "active") return isGitBool(value);
    return false;
  }
  if (section === "init") {
    return !hasSubsection && key === "defaultbranch";
  }
  return false;
}

function isStandardSha1GitConfig(content, allowBare) {
  let section = "";
  let hasSubsection = false;
  for (const rawLine of content.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    // Only ASCII space and tab are config whitespace; Unicode spaces like U+00A0 are syntax errors.
    const trimmed = line.replace(/^[ \t]+/, "");
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[")) {
      const match = SECTION_HEADER_PATTERN.exec(trimmed);
      if (match === null) return false;
      section = match[1].toLowerCase();
      hasSubsection = match[2] !== undefined;
      if (
        section === "extensions" ||
        section === "include" ||
        section === "includeif" ||
        section === "replace"
      ) {
        return false;
      }
      continue;
    }
    if (section === "") return false;
    const match = CONFIG_KEY_PATTERN.exec(trimmed);
    if (match === null) return false;
    const key = match[1].toLowerCase();
    const value = parseConfigValue(match[2]);
    if (value === null) return false;
    if (!isValidKnownConfigSetting(section, hasSubsection, key, value, allowBare)) {
      return false;
    }
  }
  return true;
}

function isValidPackedRefsWithoutReplace(content) {
  if (!content.endsWith("\n")) return false;
  const lines = content.slice(0, -1).split("\n");
  if (lines.length === 0) return false;
  let index = 0;
  if (lines[0].startsWith("#")) {
    if (!PACKED_REFS_HEADER_PATTERN.test(lines[0])) return false;
    index = 1;
  }
  let canPeel = false;
  for (; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("^")) {
      if (!canPeel || !PACKED_PEELED_LINE_PATTERN.test(line)) return false;
      canPeel = false;
      continue;
    }
    const match = PACKED_REF_LINE_PATTERN.exec(line);
    if (match === null || match[1].startsWith("refs/replace/")) return false;
    canPeel = true;
  }
  return true;
}

function isVerifiedLooseCommitObject(compressedBytes, expectedOid) {
  let inflated;
  try {
    const result = zlib.inflateSync(compressedBytes, {
      info: true,
      maxOutputLength: MAX_LOOSE_COMMIT_INFLATED_BYTES,
    });
    if (result.engine.bytesWritten !== compressedBytes.byteLength) return false;
    inflated = result.buffer;
  } catch {
    return false;
  }
  const nul = inflated.indexOf(0);
  if (nul <= 7 || nul > 32) return false;
  // Validate every header byte is strict ASCII before decoding (Buffer.toString("ascii") masks bit 7).
  for (let i = 0; i < nul; i += 1) {
    const byte = inflated[i];
    if (byte < 0x20 || byte > 0x7e) return false;
  }
  const header = inflated.subarray(0, nul).toString("ascii");
  const match = COMMIT_HEADER_PATTERN.exec(header);
  if (match === null || Number(match[1]) !== inflated.length - nul - 1) return false;

  const body = inflated.subarray(nul + 1);
  const headerEnd = body.indexOf("\n\n");
  if (headerEnd <= 0) return false;
  for (let i = 0; i < headerEnd; i += 1) {
    const byte = body[i];
    if (byte !== 0x0a && (byte < 0x20 || byte > 0x7e)) return false;
  }
  const headerLines = body.subarray(0, headerEnd).toString("ascii").split("\n");
  let index = 0;
  if (index >= headerLines.length || !COMMIT_TREE_LINE_PATTERN.test(headerLines[index])) {
    return false;
  }
  const treeOid = headerLines[index].slice(5);
  index += 1;
  while (index < headerLines.length && headerLines[index].startsWith("parent ")) {
    const parentLine = headerLines[index];
    if (!COMMIT_PARENT_LINE_PATTERN.test(parentLine)) return false;
    const parentOid = parentLine.slice(7);
    if (parentOid === treeOid || parentOid === expectedOid) return false;
    index += 1;
  }
  if (index >= headerLines.length || !COMMIT_AUTHOR_LINE_PATTERN.test(headerLines[index])) {
    return false;
  }
  index += 1;
  if (index >= headerLines.length || !COMMIT_COMMITTER_LINE_PATTERN.test(headerLines[index])) {
    return false;
  }
  index += 1;
  if (index !== headerLines.length) return false;

  return crypto.createHash("sha1").update(inflated).digest("hex") === expectedOid;
}

function isEnoent(error) {
  const code = error && error.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isOwnedByCurrentUser(uid) {
  return typeof process.getuid === "function" && uid === process.getuid();
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function statOrNull(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function statOwnedEntryAndTarget(target) {
  const entry = lstatOrNull(target);
  if (entry === null || !isOwnedByCurrentUser(entry.uid)) return null;
  const resolved = entry.isSymbolicLink() ? statOrNull(target) : entry;
  if (resolved === null || !isOwnedByCurrentUser(resolved.uid)) return null;
  return resolved;
}

function isAbsentSync(target) {
  try {
    fs.lstatSync(target);
    return false;
  } catch (error) {
    return isEnoent(error);
  }
}

function realPathOrNull(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function hasNoSymlinkPrefixDirs(baseDir, relPath) {
  const segments = relPath.split("/");
  let current = baseDir;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = path.join(current, segments[i]);
    try {
      const lst = fs.lstatSync(current);
      if (!lst.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function readBoundedOptionalSync(filePath, maxBytes, noFollow) {
  if (noFollow && !HAS_O_NOFOLLOW) {
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) return { _tag: "invalid" };
    } catch (error) {
      return isEnoent(error) ? { _tag: "missing" } : { _tag: "invalid" };
    }
  }
  let fd;
  try {
    fd = fs.openSync(filePath, noFollow ? OPEN_READ_NOFOLLOW_FLAGS : OPEN_READ_FLAGS);
  } catch (error) {
    return isEnoent(error) ? { _tag: "missing" } : { _tag: "invalid" };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      return { _tag: "invalid" };
    }
    const readLimit = st.size + 1;
    const buf = Buffer.allocUnsafe(readLimit);
    let offset = 0;
    while (offset < readLimit) {
      const bytesRead = fs.readSync(fd, buf, offset, readLimit - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset === st.size) break;
    }
    if (offset === 0 || offset > st.size) return { _tag: "invalid" };
    return { _tag: "ok", bytes: buf.subarray(0, offset) };
  } catch (error) {
    return isEnoent(error) ? { _tag: "missing" } : { _tag: "invalid" };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

function readBoundedBytesSync(filePath, maxBytes, noFollow) {
  const result = readBoundedOptionalSync(filePath, maxBytes, noFollow);
  return result._tag === "ok" ? result.bytes : null;
}

function readBoundedUtf8Sync(filePath, maxBytes, noFollow) {
  const bytes = readBoundedBytesSync(filePath, maxBytes, noFollow);
  return bytes === null ? null : decodeUtf8(bytes);
}

function resolveCommonDirPath(realGitDir, commonRaw) {
  const commonTarget = commonRaw.replace(/[\r\n]+$/u, "");
  if (
    commonTarget === "" ||
    commonTarget.includes("\n") ||
    commonTarget.includes("\r") ||
    hasUnsafeParentTraversal(commonTarget)
  ) {
    return null;
  }
  return path.resolve(realGitDir, commonTarget);
}

function isOptionalConfigValidSync(configPath, allowBare) {
  const file = readBoundedOptionalSync(configPath, MAX_CONFIG_BYTES, false);
  if (file._tag === "missing") return true;
  if (file._tag === "invalid") return false;
  const text = decodeUtf8(file.bytes);
  return text !== null && isStandardSha1GitConfig(text, allowBare);
}

function areExternalConfigsValidSync(envConfig, allowBare) {
  if (!envConfig.skipSystem && !isOptionalConfigValidSync("/etc/gitconfig", allowBare)) {
    return false;
  }
  if (!envConfig.skipGlobal) {
    const xdgDir =
      typeof envConfig.xdgConfigHome === "string" && path.isAbsolute(envConfig.xdgConfigHome)
        ? envConfig.xdgConfigHome
        : typeof envConfig.home === "string" && envConfig.home !== ""
          ? path.join(envConfig.home, ".config")
          : "";
    if (
      xdgDir !== "" &&
      !isOptionalConfigValidSync(path.join(xdgDir, "git", "config"), allowBare)
    ) {
      return false;
    }
    if (
      typeof envConfig.home === "string" &&
      envConfig.home !== "" &&
      !isOptionalConfigValidSync(path.join(envConfig.home, ".gitconfig"), allowBare)
    ) {
      return false;
    }
  }
  return true;
}

function verifyCommonDirSync(commonDir, checkpointRef, allowBare, envConfig) {
  const commonStat = statOwnedEntryAndTarget(commonDir);
  if (commonStat === null || !commonStat.isDirectory()) {
    return null;
  }
  if (!areExternalConfigsValidSync(envConfig, allowBare)) return null;
  const headText = readBoundedUtf8Sync(path.join(commonDir, "HEAD"), MAX_HEAD_BYTES, true);
  if (headText === null || !VALID_HEAD_PATTERN.test(headText)) return null;
  const configText = readBoundedUtf8Sync(path.join(commonDir, "config"), MAX_CONFIG_BYTES, false);
  if (configText === null || !isStandardSha1GitConfig(configText, allowBare)) return null;

  if (!hasNoSymlinkPrefixDirs(commonDir, checkpointRef)) return null;
  const refText = readBoundedUtf8Sync(
    path.join(commonDir, checkpointRef),
    MAX_LOOSE_REF_BYTES,
    true,
  );
  if (refText === null || !LOOSE_OID_PATTERN.test(refText)) return null;

  if (!isAbsentSync(path.join(commonDir, "reftable"))) return null;
  if (!isAbsentSync(path.join(commonDir, "refs", "replace"))) return null;
  if (!isAbsentSync(path.join(commonDir, "shallow"))) return null;

  const packedRefs = readBoundedOptionalSync(
    path.join(commonDir, "packed-refs"),
    MAX_PACKED_REFS_BYTES,
    false,
  );
  if (packedRefs._tag === "invalid") return null;
  if (packedRefs._tag === "ok") {
    const packedText = decodeUtf8(packedRefs.bytes);
    if (packedText === null || !isValidPackedRefsWithoutReplace(packedText)) return null;
  }

  const oid = refText.slice(0, 40);
  const objectPath = path.join(commonDir, "objects", oid.slice(0, 2), oid.slice(2));
  const compressed = readBoundedBytesSync(objectPath, MAX_LOOSE_COMMIT_COMPRESSED_BYTES, false);
  if (compressed === null || !isVerifiedLooseCommitObject(compressed, oid)) return null;
  return oid;
}

function resolveLooseCheckpointCommitSync(cwd, checkpointRef, envConfig) {
  const cwdStat = statOwnedEntryAndTarget(cwd);
  if (cwdStat === null || !cwdStat.isDirectory()) {
    return null;
  }
  const realCwd = realPathOrNull(cwd);
  if (realCwd === null) return null;

  const dotGit = path.join(realCwd, ".git");
  const dotGitStat = statOwnedEntryAndTarget(dotGit);
  if (dotGitStat === null) return null;

  if (dotGitStat.isDirectory()) {
    const headText = readBoundedUtf8Sync(path.join(dotGit, "HEAD"), MAX_HEAD_BYTES, true);
    if (headText === null || !VALID_HEAD_PATTERN.test(headText)) return null;
    const commonDirFile = readBoundedOptionalSync(
      path.join(dotGit, "commondir"),
      MAX_GITFILE_BYTES,
      false,
    );
    if (commonDirFile._tag === "invalid") return null;
    if (commonDirFile._tag === "ok") {
      if (!isAbsentSync(path.join(dotGit, "shallow"))) return null;
      const commonRaw = decodeUtf8(commonDirFile.bytes);
      const realGitDir = realPathOrNull(dotGit);
      if (commonRaw === null || realGitDir === null) return null;
      const commonDir = resolveCommonDirPath(realGitDir, commonRaw);
      if (commonDir === null) return null;
      return verifyCommonDirSync(commonDir, checkpointRef, true, envConfig);
    }
    return verifyCommonDirSync(dotGit, checkpointRef, false, envConfig);
  }

  if (!dotGitStat.isFile() || dotGitStat.size <= 0 || dotGitStat.size > MAX_GITFILE_BYTES) {
    return null;
  }
  const gitfileText = readBoundedUtf8Sync(dotGit, MAX_GITFILE_BYTES, false);
  if (gitfileText === null) return null;
  const target = parseGitfileTarget(gitfileText);
  if (
    target === undefined ||
    target.includes("\n") ||
    target.includes("\r") ||
    hasUnsafeParentTraversal(target)
  ) {
    return null;
  }
  const gitDir = path.resolve(realCwd, target);
  const gitDirStat = statOwnedEntryAndTarget(gitDir);
  if (gitDirStat === null || !gitDirStat.isDirectory()) {
    return null;
  }
  const realGitDir = realPathOrNull(gitDir);
  if (realGitDir === null) return null;
  const wtHeadText = readBoundedUtf8Sync(path.join(realGitDir, "HEAD"), MAX_HEAD_BYTES, true);
  if (wtHeadText === null || !VALID_HEAD_PATTERN.test(wtHeadText)) return null;

  const commonDirFile = readBoundedOptionalSync(
    path.join(realGitDir, "commondir"),
    MAX_GITFILE_BYTES,
    false,
  );
  if (commonDirFile._tag === "invalid") return null;
  if (commonDirFile._tag === "missing") {
    return verifyCommonDirSync(realGitDir, checkpointRef, false, envConfig);
  }
  if (!isAbsentSync(path.join(realGitDir, "shallow"))) return null;
  const commonRaw = decodeUtf8(commonDirFile.bytes);
  if (commonRaw === null) return null;
  const commonDir = resolveCommonDirPath(realGitDir, commonRaw);
  if (commonDir === null) return null;
  return verifyCommonDirSync(commonDir, checkpointRef, true, envConfig);
}

if (parentPort !== null) {
  parentPort.on("message", (msg) => {
    let oid = null;
    try {
      oid = resolveLooseCheckpointCommitSync(msg.cwd, msg.checkpointRef, msg.envConfig);
    } catch {
      oid = null;
    }
    parentPort.postMessage({ id: msg.id, oid }, []);
  });
}
