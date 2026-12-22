import {
  trimAsciiWhitespace,
  type BranchNamingOptions,
  type VcsRef,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";

import { foldLatinDiacritics } from "./path.ts";

export const WORKTREE_BRANCH_PREFIX = "t3";

export function isMainOrMasterBranch(name: string, remoteName?: string): boolean {
  if (/^(?:refs\/heads\/)?(?:main|master)$/.test(name)) return true;
  if (/^refs\/remotes\/[^/]+\/(?:main|master)$/.test(name)) return true;
  return (
    remoteName !== undefined &&
    ["main", "master"].some(
      (branch) =>
        name === `${remoteName}/${branch}` || name === `refs/remotes/${remoteName}/${branch}`,
    )
  );
}
const TEMP_WORKTREE_HEX_TOKEN = "[0-9a-f]{8}";
const TEMP_WORKTREE_UUID_V4_TOKEN =
  "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const TEMP_WORKTREE_BRANCH_PATTERN = new RegExp(
  `^(?:${WORKTREE_BRANCH_PREFIX}[-/]${TEMP_WORKTREE_HEX_TOKEN}|t3-multi-${TEMP_WORKTREE_UUID_V4_TOKEN}(?:-\\d+)?|t3code(?:[-/]${TEMP_WORKTREE_HEX_TOKEN}|\\/${TEMP_WORKTREE_UUID_V4_TOKEN}))$`,
);
const TEMP_HEX_ONLY_PATTERN = new RegExp(`^${TEMP_WORKTREE_HEX_TOKEN}$`);

export function sanitizeBranchFragment(raw: string): string {
  const normalized = foldLatinDiacritics(raw)
    .trim()
    .toLowerCase()
    .replace(/['"`]/g, "")
    .replace(/^[./\s_-]+|[./\s_-]+$/g, "");

  const branchFragment = normalized
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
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
      part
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

export function resolveAutoFeatureBranchName(
  existingBranchNames: readonly string[],
  preferredBranch?: string,
): string {
  const preferred = preferredBranch?.trim();
  const resolvedBase = sanitizeFeatureBranchName(
    preferred && preferred.length > 0 ? preferred : AUTO_FEATURE_BRANCH_FALLBACK,
  );
  const existingNames = existingBranchNames.map((refName) => refName.toLowerCase());
  const existingRefs = new Set(existingNames);
  const parts = resolvedBase.split("/");
  let resolved = "";

  for (const [index, part] of parts.entries()) {
    const base = resolved ? `${resolved}/${part}` : part;
    let candidate = base;
    let suffix = 2;
    while (
      existingRefs.has(candidate) ||
      (index === parts.length - 1 &&
        existingNames.some((refName) => refName.startsWith(`${candidate}/`)))
    ) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    resolved = candidate;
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

export function getBranchDisplayName(
  branch: Pick<VcsRef, "name" | "isRemote" | "remoteName">,
): string {
  return branch.isRemote &&
    (branch.remoteName === undefined || branch.remoteName === "origin") &&
    branch.name.startsWith("origin/")
    ? branch.name.slice("origin/".length)
    : branch.name;
}

export function buildTemporaryWorktreeBranchName(
  randomHex: (byteLength: number) => string,
): string {
  const token = randomHex(4)
    .toLowerCase()
    .replace(/[^0-9a-f]/g, "")
    .slice(0, 8);
  return `${WORKTREE_BRANCH_PREFIX}/${token}`;
}

/** Flatten temporary t3/<hex> refs because an existing t3 branch blocks nested refs. */
export function flattenTemporaryWorktreeBranchName(refName: string): string {
  const normalized = refName.trim().toLowerCase();
  const tokenStart = normalized.search(/[-/]/) + 1;
  const token = normalized.slice(tokenStart, tokenStart + 8);
  return `${WORKTREE_BRANCH_PREFIX}-${token}`;
}

export function isTemporaryWorktreeBranch(refName: string, naming?: BranchNamingOptions): boolean {
  const normalized = refName.trim().toLowerCase();
  if (TEMP_WORKTREE_BRANCH_PATTERN.test(normalized)) return true;
  if (naming?.mode === "custom") return TEMP_HEX_ONLY_PATTERN.test(normalized);
  if (naming?.mode === "static") {
    const sample = formatGeneratedBranchName("00000000", naming).toLowerCase();
    const slash = sample.lastIndexOf("/");
    if (slash < 0) return TEMP_HEX_ONLY_PATTERN.test(normalized);
    const prefix = sample.slice(0, slash);
    const flattenedPrefix = prefix.replaceAll("/", "-");
    for (const candidate of [prefix, flattenedPrefix]) {
      if (
        (normalized.startsWith(`${candidate}/`) || normalized.startsWith(`${candidate}-`)) &&
        TEMP_HEX_ONLY_PATTERN.test(normalized.slice(candidate.length + 1))
      ) {
        return true;
      }
    }
  }
  return false;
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
          host: url.hostname,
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
  if (!scpHost.startsWith("[")) return { host: scpHost, path };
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

function parseGitConfigValue(raw: string): string {
  let out = "";
  let quoted = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char === "\\" && index + 1 < raw.length) {
      out += raw[index + 1];
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && (char === "#" || char === ";")) break;
    out += char;
  }
  return trimGitWhitespace(out);
}

// Git trims only ASCII whitespace; String#trim would also drop U+2028/U+2029 from a value.
function trimGitWhitespace(value: string, side: "both" | "start" = "both"): string {
  let start = 0;
  let end = value.length;
  while (start < end && GIT_WHITESPACE.has(value[start]!)) start += 1;
  if (side === "start") return value.slice(start);
  while (end > start && GIT_WHITESPACE.has(value[end - 1]!)) end -= 1;
  return value.slice(start, end);
}

const GIT_WHITESPACE = new Set([" ", "\t", "\n", "\r", "\f", "\v"]);

function isTrueGitConfigValue(value: string): boolean {
  if (value === "true" || value === "yes" || value === "on") return true;
  const numeric = /^([+-]?)(0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)([kmg]?)$/.exec(value);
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
    const header = /^\[\s*([^\]]*?)\s*\](.*)$/.exec(line);
    if (header !== null) {
      inCore = header[1]!.toLowerCase() === "core";
      line = header[2]!.trim();
    }
    if (!inCore) continue;
    const match = /^bare\s*(?:=(.*)|[#;].*)?$/i.exec(line);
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
    let line = trimGitWhitespace(rawLine, "start");
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    // Git preserves case in quoted remote subsections but lowercases legacy dotted ones,
    // and accepts the first setting on the section header's own line.
    const header = /^\[\s*remote(?:\s+"((?:\\.|[^"\\])+)"|\.([^\]\s]+))\s*\](.*)$/is.exec(line);
    if (header) {
      section = header[1]?.replace(/\\(.)/g, "$1") ?? header[2]?.toLowerCase() ?? null;
      line = trimGitWhitespace(header[3]!, "start");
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
  return fetchUrls.get("origin") ?? fetchUrls.values().next().value ?? null;
}

// Lowercasing a query that ends in Σ yields final ς, while the longer ref name keeps σ.
function foldRefSearchText(value: string): string {
  return value.toLowerCase().replace(/ς/g, "σ");
}

// NFD makes composed and decomposed accents equal, but its mark reordering can split a
// literal match (`café` in `café` + U+0327), so both comparisons count.
export function refSearchMatches(name: string, query: string): boolean {
  return (
    foldRefSearchText(name).includes(foldRefSearchText(query)) ||
    foldRefSearchText(name.normalize("NFD")).includes(foldRefSearchText(query.normalize("NFD")))
  );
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

  return refs.filter((refName) => {
    if (!refName.isRemote || refName.remoteName !== "origin") {
      return true;
    }

    const localBranchName = deriveLocalBranchNameFromRemoteRef(refName.name);
    return localBranchName.length === 0 || !localBranchNames.has(localBranchName);
  });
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
    ...(status.repositoryId ? { repositoryId: status.repositoryId } : {}),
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

export function canonicalRepositoryCloneKey(remote: string): string | null {
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(remote);
  const scp = hasScheme ? null : /^(?:([^@/]+)@)?([^:/\\]+):(.+)$/.exec(remote);
  const value = hasScheme
    ? remote
    : scp && !/^[a-z]:[\\/]/i.test(remote)
      ? `ssh://${scp[1] ? `${scp[1]}@` : ""}${scp[2]}/${scp[3]}`
      : null;
  if (value === null) return null;
  try {
    const url = new URL(value);
    if (!["ssh:", "http:", "https:", "git:"].includes(url.protocol) || !url.hostname) return null;
    const host = url.hostname.toLowerCase();
    let path = (scp?.[3] ?? url.pathname).replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
    if (!path) return null;
    if (host === "github.com") path = path.toLowerCase();
    const defaultPort = { "ssh:": "22", "http:": "80", "https:": "443", "git:": "9418" }[
      url.protocol
    ];
    const port = url.port && url.port !== defaultPort ? url.port : "";
    if (
      ["github.com", "gitlab.com", "bitbucket.org", "git.cafe"].includes(host) &&
      !port &&
      (url.protocol !== "ssh:" || url.username === "git")
    )
      return `${host}/${path}`;
    // Generic SSH hosts distinguish home-relative SCP paths from absolute URI paths.
    const protocol = scp && !scp[3]!.startsWith("/") ? "ssh-home:" : url.protocol;
    const user = url.protocol === "ssh:" ? url.username : "";
    return `${protocol}//${user ? `${user}@` : ""}${host}${port ? `:${port}` : ""}/${path}`;
  } catch {
    return null;
  }
}
