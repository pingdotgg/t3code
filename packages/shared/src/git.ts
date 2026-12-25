import { trimAsciiWhitespace } from "@t2code/contracts/baseSchemas";
import {
  type VcsRef,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent,
  WORKTREE_BRANCH_PREFIX,
} from "@t2code/contracts/git";
import type { BranchNamingOptions } from "@t2code/contracts/settings";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import { foldLatinDiacritics, foldSearchText } from "./path.ts";

export { WORKTREE_BRANCH_PREFIX };

const TEMP_WORKTREE_HEX_TOKEN = "[0-9a-f]{8}";
const tempWorktreeBranchPatternCache = new Map<string, RegExp>();

function escapeRegExpFragment(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Recognized temporary-branch prefixes: the configured server prefix (when the
 * caller knows it) ahead of the canonical default.
 */
export function temporaryWorktreeBranchPrefixes(
  configuredPrefix?: string | null,
): ReadonlyArray<string> {
  const prefixes = [WORKTREE_BRANCH_PREFIX];
  const configured = sanitizeWorktreeBranchPrefix(configuredPrefix ?? "");
  if (!prefixes.includes(configured)) {
    prefixes.unshift(configured);
  }
  return prefixes;
}

function temporaryWorktreeBranchPattern(prefixes: ReadonlyArray<string>): RegExp {
  const key = prefixes.join("|");
  const cached = tempWorktreeBranchPatternCache.get(key);
  if (cached) return cached;
  const patterns = prefixes.map((prefix) => {
    const escapedPrefix = escapeRegExpFragment(prefix);
    return `(?:${escapedPrefix}\\/${TEMP_WORKTREE_HEX_TOKEN}|${escapedPrefix}-${TEMP_WORKTREE_HEX_TOKEN})`;
  });
  const pattern = new RegExp(`^(?:${patterns.join("|")})$`);
  tempWorktreeBranchPatternCache.set(key, pattern);
  return pattern;
}

/** Sanitize an arbitrary string into a valid single-segment branch prefix. */
export function sanitizeWorktreeBranchPrefix(raw: string): string {
  const prefix = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return prefix.length > 0 ? prefix : WORKTREE_BRANCH_PREFIX;
}

/**
 * Turn an LLM-generated branch suggestion into the worktree-namespace branch
 * name `<prefix>/<slug>`: lowercase, sanitized fragment, prefix re-applied.
 */
export function buildGeneratedWorktreeBranchName(
  raw: string,
  prefix: string = WORKTREE_BRANCH_PREFIX,
): string {
  const branchPrefix = sanitizeWorktreeBranchPrefix(prefix);
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^refs\/heads\//, "")
    .replace(/['"`]/g, "");

  // A generated suggestion may echo any namespace we own (the configured one
  // or a default/legacy one); strip it so the prefix below is the only one.
  const withoutPrefix = temporaryWorktreeBranchPrefixes(branchPrefix).reduce(
    (acc, namespace) => (acc.startsWith(`${namespace}/`) ? acc.slice(namespace.length + 1) : acc),
    normalized,
  );

  const branchFragment = withoutPrefix
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  const safeFragment = branchFragment.length > 0 ? branchFragment : "update";
  return `${branchPrefix}/${safeFragment}`;
}

export function sanitizeBranchFragment(raw: string): string {
  const normalized = foldLatinDiacritics(raw).trim().toLowerCase().replace(/['"`]/g, "");

  const branchFragment = normalized
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    // Anchoring on the preceding character keeps long inner separator runs linear.
    .replace(/^[/_-]+|([^/_-])[/_-]+$/g, "$1")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  return branchFragment.length > 0 ? branchFragment : "update";
}

export function formatGeneratedBranchName(raw: string, naming?: BranchNamingOptions): string {
  if (naming?.mode === "custom") return raw.trim();
  const branch = sanitizeBranchFragment(raw);
  if (naming?.mode !== "static") return branch;
  const prefix = naming.prefix
    .split("/")
    .map((part) =>
      foldLatinDiacritics(part)
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, ""),
    )
    .filter(Boolean)
    .join("/");
  return prefix ? `${prefix}/${branch}` : branch;
}

const BRANCH_FROM_TITLE_MAX_LENGTH = 40;

/** Names a branch after a title, cut after a whole word. Null when the title has letters that the name would lose. */
export function branchNameFromTitle(title: string): string | null {
  const letters = foldLatinDiacritics(title).toLowerCase().match(/\p{L}/gu);
  if (!letters?.every((letter) => /[a-z]/.test(letter))) return null;
  const name = sanitizeBranchFragment(title).replaceAll("/", "-");
  if (name.length <= BRANCH_FROM_TITLE_MAX_LENGTH) return name;
  return name
    .slice(0, BRANCH_FROM_TITLE_MAX_LENGTH + 1)
    .replace(/-[^-]*$/, "")
    .slice(0, BRANCH_FROM_TITLE_MAX_LENGTH);
}

export function sanitizeFeatureBranchName(raw: string): string {
  const sanitized = sanitizeBranchFragment(raw);
  return sanitized.includes("/") ? sanitized : `feature/${sanitized}`;
}

const AUTO_FEATURE_BRANCH_FALLBACK = "feature/update";

// `base-N` is taken by any ref nested under it, so index those parents once instead of rescanning per suffix.
function nestedRefParentsUnder(refNames: ReadonlySet<string>, base: string): Set<string> {
  const parents = new Set<string>();
  for (const refName of refNames) {
    if (!refName.startsWith(base)) continue;
    const slash = refName.indexOf("/", base.length);
    if (slash !== -1) parents.add(refName.slice(0, slash));
  }
  return parents;
}

export function resolveBranchNameSuffix(
  existingRefs: ReadonlySet<string>,
  base: string,
  isLeaf = true,
): string {
  const nestedParents = isLeaf ? nestedRefParentsUnder(existingRefs, base) : undefined;
  let candidate = base;
  for (let suffix = 2; existingRefs.has(candidate) || nestedParents?.has(candidate); suffix++) {
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

export function resolveAutoFeatureBranchName(
  existingBranchNames: readonly string[],
  preferredBranch?: string,
): string {
  const preferred = preferredBranch?.trim();
  const resolvedBase = sanitizeFeatureBranchName(
    preferred && preferred.length > 0 ? preferred : AUTO_FEATURE_BRANCH_FALLBACK,
  );
  const existingRefs = new Set(existingBranchNames.map((refName) => refName.toLowerCase()));
  const parts = resolvedBase.split("/");
  let resolved = "";

  for (const [index, part] of parts.entries()) {
    const base = resolved ? `${resolved}/${part}` : part;
    resolved = resolveBranchNameSuffix(existingRefs, base, index === parts.length - 1);
  }

  return resolved;
}

// A remote name can itself contain slashes; the known remote name beats guessing at the first one.
export function deriveLocalBranchNameFromRemoteRef(
  branchName: string,
  remoteName?: string,
): string {
  if (remoteName && branchName.startsWith(`${remoteName}/`)) {
    return branchName.slice(remoteName.length + 1);
  }
  const firstSeparatorIndex = branchName.indexOf("/");
  if (firstSeparatorIndex <= 0 || firstSeparatorIndex === branchName.length - 1) {
    return branchName;
  }
  return branchName.slice(firstSeparatorIndex + 1);
}

export function buildTemporaryWorktreeBranchName(
  randomHex: (byteLength: number) => string,
  prefix: string = WORKTREE_BRANCH_PREFIX,
): string {
  const token = randomHex(4)
    .toLowerCase()
    .replace(/[^0-9a-f]/g, "")
    .slice(0, 8);
  return `${sanitizeWorktreeBranchPrefix(prefix)}/${token}`;
}

/**
 * Git stores refs as paths, so a plain prefix branch makes every nested ref
 * below it impossible. Move a temporary branch to the flat sibling form.
 */
export function flattenTemporaryWorktreeBranchName(
  refName: string,
  prefix: string = WORKTREE_BRANCH_PREFIX,
): string {
  const normalized = refName.trim().toLowerCase();
  const slash = normalized.lastIndexOf("/");
  const token = slash === -1 ? normalized.slice(-8) : normalized.slice(slash + 1, slash + 9);
  return `${sanitizeWorktreeBranchPrefix(prefix)}-${token}`;
}

export function isTemporaryWorktreeBranch(
  refName: string,
  prefixes: ReadonlyArray<string> = temporaryWorktreeBranchPrefixes(),
): boolean {
  return temporaryWorktreeBranchPattern(prefixes).test(refName.trim().toLowerCase());
}

const stripGitSuffix = (path: string) => path.replace(/\.git$/i, "");

function canonicalPathSegment(segment: string): string {
  try {
    // Lowercase before encoding: lowercasing the escape `%C3%84` never reaches the `Ä` it names.
    return encodeURIComponent(decodeURIComponent(segment).toLowerCase()).toLowerCase();
  } catch {
    return segment.toLowerCase();
  }
}

/**
 * A repository path in one lower-case spelling. Remotes, browsers and agents escape a name
 * differently (`a%20(b)`, `a%20%28b%29`, `a (b)`), and keys built from them are compared as text.
 */
export function canonicalRepositoryPath(path: string): string {
  return path.split("/").map(canonicalPathSegment).join("/");
}

/** Git's `<helper>::<address>` remote form, which names a transport helper rather than a host. */
const GIT_REMOTE_HELPER = /^\s*([a-z][a-z0-9+.-]*)::([\s\S]*)$/i;

function lowerCaseRemote(value: string, dropSuffix = stripGitSuffix): string {
  return dropSuffix(value.trim().replace(/\/+$/g, "")).toLowerCase();
}

/** A non-ASCII host in punycode, as `URL` spells it for https; SCP keeps it raw and ssh:// escapes it. */
function asciiHost(host: string): string {
  try {
    const decoded = decodeURIComponent(host);
    return /[^\p{ASCII}]/u.test(decoded) ? new URL(`https://${decoded}`).hostname : host;
  } catch {
    return host;
  }
}

/**
 * The host and repository path a remote names, lower case and without a port, or null for a
 * remote that names no host, such as a local path or a helper's `<helper>::<address>`. Most hosts
 * serve `name.git` as `name`, so the path drops that suffix unless `keepGitSuffix` asks for the
 * name as written.
 */
export function parseGitRemoteRepository(
  value: string,
  options?: { readonly keepGitSuffix?: boolean },
): { readonly host: string; readonly path: string } | null {
  if (GIT_REMOTE_HELPER.test(value)) return null;
  const dropSuffix = options?.keepGitSuffix ? (path: string) => path : stripGitSuffix;
  const normalized = lowerCaseRemote(value, (remote) => remote);

  if (/^(?:ssh|https?|git):\/\//i.test(normalized)) {
    try {
      // Apply suffix policy to the path: `.git` may sit before a query or fragment.
      const url = new URL(value.trim().toLowerCase());
      const path = canonicalRepositoryPath(url.pathname.replace(/\/+$/, ""));
      const repositorySegments = path.split("/").filter((segment) => segment.length > 0);
      if (url.hostname && repositorySegments.length > 1) {
        return {
          host: asciiHost(url.hostname),
          path: dropSuffix(repositorySegments.join("/")).replace(/\/+$/, ""),
        };
      }
    } catch {
      return null;
    }
  }

  // A userless one-letter prefix is a Windows drive, not an SCP host.
  const scpStyleHostAndPath = /^[a-z]:/i.test(normalized)
    ? null
    : /^(?:[^-@/\\:\s][^/\\:\s]*@)?(\[[0-9a-f:.]+\]|[^@:/\\\s[\]]+):\/?((?:[^/\s]| )+(?:\/+(?:[^/\s]| )+)+)$/i.exec(
        normalized,
      );
  const scpHost = scpStyleHostAndPath?.[1];
  const scpPath = scpStyleHostAndPath?.[2];
  if (!scpHost || !scpPath) return null;
  const path = dropSuffix(canonicalRepositoryPath(scpPath.replace(/\/+/g, "/"))).replace(
    /\/+$/,
    "",
  );
  if (!scpHost.startsWith("[")) return { host: asciiHost(scpHost), path };
  try {
    // Spell an IPv6 host as the URL branch does, so `[::1]:a/b` and `ssh://[::1]/a/b` share a key.
    return { host: new URL(`ssh://${scpHost}`).hostname, path };
  } catch {
    return null;
  }
}

/**
 * `host/path` for a remote that names a host, otherwise the remote itself, lower case. A host that
 * spells repositories differently over SSH or treats `.git` literally has its source control registry's
 * `repositoryKeyFromRemote` rewrite this, so persisted keys come from that, not from here.
 */
export function normalizeGitRemoteUrl(value: string): string {
  // Key a helper's address, which may carry a login, under the helper.
  const helper = GIT_REMOTE_HELPER.exec(value);
  if (helper) return `${helper[1]!.toLowerCase()}::${normalizeGitRemoteUrl(helper[2]!)}`;
  const repository = parseGitRemoteRepository(value);
  if (repository !== null) return `${repository.host}/${repository.path}`;
  // The key is shown to clients and persisted, so a URL it cannot parse keeps only what names the
  // repository: no password, query or fragment, and a user only over SSH, where it is a login name.
  const remote = lowerCaseRemote(value);
  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:([^/?#]*)@)?([^?#]*)/.exec(remote);
  if (url === null) return remote;
  const [, scheme = "", userinfo = "", rest = ""] = url;
  const colonIndex = userinfo.indexOf(":");
  const user = colonIndex === -1 ? userinfo : userinfo.slice(0, colonIndex);
  return lowerCaseRemote(`${scheme}://${scheme === "ssh" && user ? `${user}@` : ""}${rest}`);
}

function* gitConfigLines(configText: string) {
  let pending = "";
  let quoted = false;
  // Git accepts one UTF-8 BOM at the start of a config file.
  for (const line of configText.replace(/^\uFEFF/u, "").split(/\r?\n/)) {
    let continued = false;
    if (line.endsWith("\\") || pending.length > 0) {
      for (const [token] of line.matchAll(/\\[\s\S]?|["#;]/g)) {
        if (token === '"') quoted = !quoted;
        else if (!quoted && (token === "#" || token === ";")) break;
        else if (token === "\\") continued = true;
      }
    }
    if (continued) {
      pending += line.slice(0, -1);
      continue;
    }
    if (!quoted) yield pending + line;
    pending = "";
    quoted = false;
  }
  if (pending.length > 0 && !quoted) yield pending;
}

// Mirrors Git's parse_value: unquoted whitespace is dropped at the edges and written as one
// space per character between other characters, which includes `""` and escapes.
function parseGitConfigValue(raw: string): string {
  let out = "";
  let pendingSpaces = 0;
  let quoted = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (!quoted && GIT_WHITESPACE.has(char)) {
      if (out.length > 0) pendingSpaces += 1;
      continue;
    }
    if (!quoted && (char === "#" || char === ";")) break;
    out += " ".repeat(pendingSpaces);
    pendingSpaces = 0;
    if (char === "\\" && index + 1 < raw.length) {
      const escape = raw[index + 1]!;
      out += escape === "t" ? "\t" : escape === "n" ? "\n" : escape === "b" ? "\b" : escape;
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    out += char;
  }
  return out;
}

// Git trims only ASCII whitespace; String#trim would also drop U+2028/U+2029 from a value.
// Git trims only ASCII whitespace; String#trim would also drop U+2028/U+2029 from a value.
function trimGitWhitespaceStart(value: string): string {
  let start = 0;
  while (start < value.length && GIT_WHITESPACE.has(value[start]!)) start += 1;
  return value.slice(start);
}

const GIT_WHITESPACE = new Set([" ", "\t", "\n", "\r", "\f", "\v"]);

function isTrueGitConfigValue(value: string): boolean {
  if (value === "true" || value === "yes" || value === "on") return true;
  const numeric = /^([+-]?)(0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)([kmg]?)$/.exec(
    trimGitWhitespaceStart(value),
  );
  if (numeric === null) return false;
  const digits = numeric[2]!;
  const magnitude = digits.startsWith("0x")
    ? Number.parseInt(digits.slice(2), 16)
    : Number.parseInt(digits, digits.startsWith("0") ? 8 : 10);
  const scale =
    numeric[3] === "k" ? 1024 : numeric[3] === "m" ? 1024 ** 2 : numeric[3] === "g" ? 1024 ** 3 : 1;
  const number = magnitude * scale * (numeric[1] === "-" ? -1 : 1);
  // Git's boolean parser accepts integers only within its signed 32-bit range.
  return number !== 0 && number >= -2147483648 && number <= 2147483647;
}

export function isBareGitConfig(configText: string): boolean {
  let inCore = false;
  let bare = false;
  for (const rawLine of gitConfigLines(configText)) {
    let line = rawLine.trim();
    // Git accepts the first setting on the section header's own line.
    const header = /^\[\s*([^\]]*?)\s*\](.*)$/s.exec(line);
    if (header !== null) {
      inCore = header[1]!.toLowerCase() === "core";
      line = header[2]!.trim();
    }
    if (!inCore) continue;
    const match = /^bare\s*(?:=(.*)|[#;].*)?$/is.exec(line);
    if (match === null) continue;
    const value = match[1] === undefined ? "true" : parseGitConfigValue(match[1]).toLowerCase();
    bare = isTrueGitConfigValue(value);
  }
  return bare;
}

export function parseOriginUrlFromGitConfig(configText: string): string | null {
  let section: string | null = null;
  const fetchUrls = new Map<string, string>();
  for (const rawLine of gitConfigLines(configText)) {
    let line = trimGitWhitespaceStart(rawLine);
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    // Git preserves case in quoted remote subsections but lowercases legacy dotted ones,
    // and accepts the first setting on the section header's own line.
    const header = /^\[\s*remote(?:\s+"((?:\\.|[^"\\])+)"|\.([^\]\s]+))\s*\](.*)$/is.exec(line);
    if (header) {
      section = header[1]?.replace(/\\(.)/g, "$1") ?? header[2]?.toLowerCase() ?? null;
      line = trimGitWhitespaceStart(header[3]!);
    } else if (line.startsWith("[")) {
      section = null;
      continue;
    }
    if (section === null) continue;
    const match = /^url\s*=(.*)$/is.exec(line);
    if (!match) continue;
    const raw = match[1]!;
    // Only a genuinely empty value resets the list. Normalizing first loses quoted spaces.
    if (/^(?:[ \t\r]|"")*(?:[#;]|$)/.test(raw)) {
      fetchUrls.delete(section);
    } else if (!fetchUrls.has(section)) {
      const url = parseGitConfigValue(raw);
      if (url.length > 0) fetchUrls.set(section, url);
    }
  }
  const url = fetchUrls.get("origin") ?? fetchUrls.values().next().value;
  // Git keeps a whitespace-only URL, but it names no repository and would key unrelated projects alike.
  return url === undefined || trimGitWhitespaceStart(url).length === 0 ? null : url;
}

// Lowercasing a query that ends in Σ yields final ς, while the longer ref name keeps σ.
function foldRefSearchText(value: string): string {
  return value.toLowerCase().replace(/ς/g, "σ");
}

export function refSearchMatches(name: string, query: string): boolean {
  return refSearchMatcher(query)(name);
}

const ASCII_TEXT = /^[\x00-\x7f]*$/;

// NFD makes composed and decomposed accents equal, but its mark reordering can split a
// literal match (`café` in `café` + U+0327), so both comparisons count. `foldSearchText` finds
// names typed without accents, but alone it would lose partial letters (`하` in `한`, `и` in `й`).
export function refSearchMatcher(query: string): (name: string) => boolean {
  const literal = foldRefSearchText(query);
  const decomposed = foldRefSearchText(query.normalize("NFD"));
  const unaccented = foldSearchText(query);
  return (name) => {
    // `literal` and `decomposed` can match an ASCII name only when they equal `unaccented`.
    if (ASCII_TEXT.test(name)) return name.toLowerCase().includes(unaccented);
    return (
      foldRefSearchText(name).includes(literal) ||
      foldRefSearchText(name.normalize("NFD")).includes(decomposed) ||
      foldSearchText(name).includes(unaccented)
    );
  };
}

// Replace only Git-rejected whitespace; nonbreaking spaces are valid ref characters.
export function sanitizeNewRefName(rawName: string): string {
  return trimAsciiWhitespace(rawName).replace(/[ \t\n\r\f\v]+/g, "-");
}

export function dedupeRemoteBranchesWithLocalMatches(
  refs: ReadonlyArray<VcsRef>,
): ReadonlyArray<VcsRef> {
  const localBranchNames = new Set(
    Arr.filterMap(refs, (refName) =>
      refName.isRemote ? Result.failVoid : Result.succeed(refName.name),
    ),
  );

  return refs.filter((refName) => !isOriginRefShadowedByLocal(refName, localBranchNames));
}

// A checkout of origin's short name resolves to the local branch, so the remote ref is hidden.
export function isOriginRefShadowedByLocal(
  refName: VcsRef,
  localBranchNames: ReadonlySet<string>,
): boolean {
  if (!refName.isRemote || refName.remoteName !== "origin") return false;
  const localBranchName = deriveLocalBranchNameFromRemoteRef(refName.name);
  return localBranchName.length > 0 && localBranchNames.has(localBranchName);
}

const EMPTY_GIT_STATUS_REMOTE: VcsStatusRemoteResult = {
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
  pr: null,
};

export function mergeGitStatusParts(
  local: VcsStatusLocalResult,
  remote: VcsStatusRemoteResult | null,
): VcsStatusResult {
  return {
    ...local,
    ...(remote ?? EMPTY_GIT_STATUS_REMOTE),
  };
}

function toRemoteStatusPart(status: VcsStatusResult): VcsStatusRemoteResult {
  return {
    hasUpstream: status.hasUpstream,
    aheadCount: status.aheadCount,
    behindCount: status.behindCount,
    ...(status.aheadOfDefaultCount === undefined
      ? {}
      : { aheadOfDefaultCount: status.aheadOfDefaultCount }),
    pr: status.pr,
    ...(status.refsRevision === undefined ? {} : { refsRevision: status.refsRevision }),
  };
}

function toLocalStatusPart(status: VcsStatusResult): VcsStatusLocalResult {
  return {
    isRepo: status.isRepo,
    ...(status.sourceControlProvider
      ? { sourceControlProvider: status.sourceControlProvider }
      : {}),
    hasPrimaryRemote: status.hasPrimaryRemote,
    isDefaultRef: status.isDefaultRef,
    refName: status.refName,
    ...(status.headSha ? { headSha: status.headSha } : {}),
    hasWorkingTreeChanges: status.hasWorkingTreeChanges,
    workingTree: status.workingTree,
    ...(status.branchChanges ? { branchChanges: status.branchChanges } : {}),
  };
}

export function applyGitStatusStreamEvent(
  current: VcsStatusResult | null,
  event: VcsStatusStreamEvent,
): VcsStatusResult {
  switch (event._tag) {
    case "snapshot":
      return mergeGitStatusParts(event.local, event.remote);
    case "localUpdated":
      return mergeGitStatusParts(event.local, current ? toRemoteStatusPart(current) : null);
    case "remoteUpdated":
      if (current === null) {
        return mergeGitStatusParts(
          {
            isRepo: true,
            hasPrimaryRemote: false,
            isDefaultRef: false,
            refName: null,
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
          },
          event.remote,
        );
      }
      return mergeGitStatusParts(toLocalStatusPart(current), event.remote);
  }
}
