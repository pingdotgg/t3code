// oxlint-disable effecttsgo/node-builtin-import -- links and lstat checks keep summary stores isolated without copying auth files.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { ANTIGRAVITY_SHARED_APP_DATA_DIR, authSupportError } from "../antigravityAuthSupport.ts";

export const ANTIGRAVITY_RUNTIME_SLOTS_DIR = "runtime-slots";

const RETIRED_SLOTS_PREFIX = `${ANTIGRAVITY_RUNTIME_SLOTS_DIR}.old-`;
const RUNTIME_SLOT_ID_PATTERN =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const RUNTIME_SLOT_ID_REGEX = new RegExp(`^${RUNTIME_SLOT_ID_PATTERN}$`);
const UUID_LENGTH = 36;
const UUID_HYPHEN_INDICES = new Set([8, 13, 18, 23]);
const REGEX_META_CHARS = /[.*+?^${}()|[\]\\]/g;
const PATH_START_BOUNDARY_CHAR = /[\s"'`(<[{=,;:*|（“【《：]/;
const FILE_URI_PREFIX_BOUNDARY = /file:\/\/(?:localhost)?$/i;
const ENTRY_TRAILING_PUNCTUATION = /[.,;:!?]+$/;
const ENTRY_DELIMITER = /[/\\\s"'<>)}`\]]/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const FILE_URL_SEGMENT_UNSAFE = /[\u0000-\u0020\u007F"%#?<>\\^`{|}[\]]|[^\u0000-\u007F]/gu;
const WINDOWS_LINK_FALLBACK_CODES = ["EXDEV", "EPERM", "ENOTSUP", "ENOSYS", "EACCES"] as const;

/**
 * Shared profile directories pre-created inside `antigravity-acp/` before linking a per-process
 * slot so conversations, transcripts, auth state, and MCP data always land in the canonical dir.
 */
const SHARED_PROFILE_DIRECTORIES = [
  "annotations",
  "brain",
  "cache",
  "conversations",
  "crashes",
  "implicit",
  "log",
  "mcp",
  "plugin_data",
] as const;

const SLOT_AUTH_TOKEN_FILES: ReadonlyArray<string> = ["antigravity-oauth-token", "acp_token.json"];

/**
 * Entries kept private to each `agy acp` process. Startup auto-resume scans only the summary store,
 * so leaving it private stops concurrent processes from resuming each other's in-flight turns.
 */
const PRIVATE_ENTRY_EXACT = ["tmp"] as const;
const PRIVATE_ENTRY_PREFIXES = ["conversation_summaries.db", "jetbox_summaries"] as const;
const MAX_PRIVATE_PREFIX_LEN = Math.max(...PRIVATE_ENTRY_PREFIXES.map((entry) => entry.length));

function isPrivateRuntimeEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    PRIVATE_ENTRY_EXACT.some((entry) => lower === entry) ||
    PRIVATE_ENTRY_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

const hasCode = (error: unknown, ...codes: ReadonlyArray<string>) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  codes.includes(error.code);

const lstatOrUndefined = (target: string) =>
  NodeFSP.lstat(target).catch((error) => {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
    throw error;
  });

const isRealDirectory = async (target: string): Promise<boolean> => {
  const info = await lstatOrUndefined(target);
  return info !== undefined && !info.isSymbolicLink() && info.isDirectory();
};

const readdirOrEmpty = (directory: string) =>
  NodeFSP.readdir(directory).catch((error) => {
    if (hasCode(error, "ENOENT")) return [] as Array<string>;
    throw error;
  });

const ensurePrivateDirectory = async (directory: string, platform: NodeJS.Platform) => {
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await isRealDirectory(directory))) {
    throw new Error(`Expected directory at ${directory}`);
  }
  if (platform !== "win32") await NodeFSP.chmod(directory, 0o700);
};

const detachLink = async (target: string) => {
  try {
    await NodeFSP.unlink(target);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    if (hasCode(error, "EPERM", "EISDIR")) {
      await NodeFSP.rmdir(target).catch((rmdirError) => {
        if (!hasCode(rmdirError, "ENOENT")) throw rmdirError;
      });
      return;
    }
    throw error;
  }
};

async function listRetiredSlotRuntimeDirs(root: string, path: Path.Path) {
  const result: Array<{ readonly retired: string; readonly runtimeDir: string }> = [];
  for (const entry of await readdirOrEmpty(root)) {
    if (!entry.startsWith(RETIRED_SLOTS_PREFIX)) continue;
    const retired = path.join(root, entry);
    if (await isRealDirectory(retired)) {
      result.push({ retired, runtimeDir: path.join(retired, "runtime") });
    }
  }
  return result;
}

async function promoteSlotEntry(
  name: string,
  child: string,
  canonicalDir: string,
  path: Path.Path,
): Promise<boolean> {
  if (isPrivateRuntimeEntry(name) || name.startsWith(".")) return false;
  const canonicalEntry = path.join(canonicalDir, name);
  const childInfo = await NodeFSP.lstat(child, { bigint: true }).catch((error) => {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
    throw error;
  });
  if (childInfo === undefined || childInfo.isSymbolicLink()) return false;
  if (SLOT_AUTH_TOKEN_FILES.includes(name)) {
    if (!childInfo.isFile()) return false;
    const canonInfo = await NodeFSP.lstat(canonicalEntry, { bigint: true }).catch((error) => {
      if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
      throw error;
    });
    if (
      canonInfo === undefined ||
      canonInfo.isSymbolicLink() ||
      !canonInfo.isFile() ||
      (childInfo.dev === canonInfo.dev && childInfo.ino === canonInfo.ino) ||
      childInfo.mtimeNs <= canonInfo.mtimeNs
    ) {
      return false;
    }
    return NodeFSP.rename(child, canonicalEntry).then(
      () => true,
      () => false,
    );
  }
  if ((await lstatOrUndefined(canonicalEntry)) !== undefined) return false;
  if (childInfo.isFile()) {
    const linked = await NodeFSP.link(child, canonicalEntry).then(
      () => true,
      () => false,
    );
    if (!linked) return false;
    await detachLink(child);
    return true;
  }
  if (childInfo.isDirectory()) {
    return NodeFSP.rename(child, canonicalEntry).then(
      () => true,
      () => false,
    );
  }
  return false;
}

/**
 * Safely removes a runtime slot directory by detaching symlinks/junctions first so cleanup can
 * never follow a link into canonical `antigravity-acp/` user data. When `canonicalDir` is given,
 * newly created non-private root entries and newer renamed OAuth tokens are promoted back first.
 */
async function removeRuntimeSlotTree(
  slotDir: string,
  path: Path.Path,
  canonicalDir?: string,
): Promise<void> {
  const info = await lstatOrUndefined(slotDir);
  if (info === undefined) return;
  if (info.isSymbolicLink() || !info.isDirectory()) {
    await detachLink(slotDir);
    return;
  }
  const verifiedCanonical =
    canonicalDir !== undefined && (await isRealDirectory(canonicalDir)) ? canonicalDir : undefined;
  for (const name of await readdirOrEmpty(slotDir)) {
    const child = path.join(slotDir, name);
    const childInfo = await lstatOrUndefined(child);
    if (childInfo === undefined) continue;
    if (childInfo.isSymbolicLink()) {
      await detachLink(child);
    } else if (
      verifiedCanonical !== undefined &&
      (await promoteSlotEntry(name, child, verifiedCanonical, path))
    ) {
      continue;
    } else {
      await NodeFSP.rm(child, { recursive: true, force: true });
    }
  }
  await NodeFSP.rm(slotDir, { recursive: true, force: true });
}

export interface AntigravitySlotLinkOps {
  readonly link: (existingPath: string, newPath: string) => Promise<void>;
  readonly symlink: (target: string, linkPath: string, type?: "file" | "junction") => Promise<void>;
}

async function linkSharedEntry(
  canonicalPath: string,
  slotPath: string,
  platform: NodeJS.Platform,
  fsOps: AntigravitySlotLinkOps = NodeFSP,
): Promise<void> {
  if (platform !== "win32") {
    await fsOps.symlink(canonicalPath, slotPath);
    return;
  }
  const info = await lstatOrUndefined(canonicalPath);
  if (info === undefined) return;
  const resolved = info.isSymbolicLink()
    ? await NodeFSP.stat(canonicalPath).catch(() => undefined)
    : info;
  if (resolved === undefined) return;
  if (resolved.isDirectory()) {
    await fsOps.symlink(canonicalPath, slotPath, "junction");
    return;
  }
  if (!resolved.isFile()) return;
  try {
    await fsOps.link(canonicalPath, slotPath);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    if (!hasCode(error, ...WINDOWS_LINK_FALLBACK_CODES)) throw error;
    await fsOps.symlink(canonicalPath, slotPath, "file").catch((symlinkError) => {
      if (!hasCode(symlinkError, "ENOENT")) throw symlinkError;
    });
  }
}

export const prepareAntigravityRuntimeSlot = Effect.fn("prepareAntigravityRuntimeSlot")(
  function* (input: {
    readonly profileDirectory: string;
    readonly slotId: string;
    readonly platform?: NodeJS.Platform;
    readonly fsOps?: AntigravitySlotLinkOps;
  }) {
    const path = yield* Path.Path;
    const platform = input.platform ?? (yield* HostProcess.Platform);
    return yield* Effect.tryPromise({
      try: async () => {
        const root = await NodeFSP.realpath(input.profileDirectory);
        const canonicalDir = path.join(root, ANTIGRAVITY_SHARED_APP_DATA_DIR);
        await ensurePrivateDirectory(canonicalDir, platform);
        for (const directory of SHARED_PROFILE_DIRECTORIES) {
          const target = path.join(canonicalDir, directory);
          if ((await lstatOrUndefined(target)) === undefined) {
            await NodeFSP.mkdir(target, { recursive: true });
          }
        }
        const slotsRoot = path.join(root, ANTIGRAVITY_RUNTIME_SLOTS_DIR);
        await ensurePrivateDirectory(slotsRoot, platform);
        const slotDir = path.join(slotsRoot, input.slotId);
        await NodeFSP.mkdir(slotDir, { mode: 0o700 });
        if (platform !== "win32") await NodeFSP.chmod(slotDir, 0o700);
        try {
          for (const name of await NodeFSP.readdir(canonicalDir)) {
            if (isPrivateRuntimeEntry(name)) continue;
            await linkSharedEntry(
              path.join(canonicalDir, name),
              path.join(slotDir, name),
              platform,
              input.fsOps,
            );
          }
        } catch (error) {
          await removeRuntimeSlotTree(slotDir, path).catch(() => undefined);
          throw error;
        }
        return {
          appDataDir: path.join(ANTIGRAVITY_RUNTIME_SLOTS_DIR, input.slotId),
          slotDir,
          canonicalDir,
        };
      },
      catch: (cause) =>
        authSupportError("Could not prepare an isolated Antigravity runtime directory.", cause),
    });
  },
);

export const removeAntigravityRuntimeSlot = Effect.fn("removeAntigravityRuntimeSlot")(function* (
  slotDir: string,
  canonicalDir?: string,
) {
  const path = yield* Path.Path;
  return yield* Effect.tryPromise({
    try: () => removeRuntimeSlotTree(slotDir, path, canonicalDir),
    catch: (cause) =>
      authSupportError("Could not remove an Antigravity runtime slot directory.", cause),
  });
});

/**
 * Moves leftover runtime slots aside at startup and returns a background cleanup Effect that
 * safely detaches links before deleting each retired slot directory.
 */
export const retireAntigravityRuntimeSlots = Effect.fn("retireAntigravityRuntimeSlots")(function* (
  profileDirectory: string,
) {
  const path = yield* Path.Path;
  const slotsDir = path.join(profileDirectory, ANTIGRAVITY_RUNTIME_SLOTS_DIR);
  yield* Effect.tryPromise({
    try: async () => {
      if (!(await isRealDirectory(slotsDir))) return;
      const retired = await NodeFSP.mkdtemp(path.join(profileDirectory, RETIRED_SLOTS_PREFIX));
      await NodeFSP.rename(slotsDir, path.join(retired, "runtime"));
    },
    catch: () => undefined,
  }).pipe(
    Effect.catch(() => Effect.logWarning("Could not retire leftover Antigravity runtime slots.")),
  );
  return Effect.tryPromise({
    try: async () => {
      const canonicalDir = path.join(profileDirectory, ANTIGRAVITY_SHARED_APP_DATA_DIR);
      let firstError: unknown;
      for (const { retired, runtimeDir } of await listRetiredSlotRuntimeDirs(
        profileDirectory,
        path,
      )) {
        try {
          const runtimeInfo = await lstatOrUndefined(runtimeDir);
          let canRemoveRetired = true;
          if (runtimeInfo !== undefined) {
            if (runtimeInfo.isSymbolicLink() || !runtimeInfo.isDirectory()) continue;
            const slotNames = await NodeFSP.readdir(runtimeDir).catch((error) => {
              if (hasCode(error, "ENOENT")) return [] as Array<string>;
              canRemoveRetired = false;
              firstError ??= error;
              return [] as Array<string>;
            });
            for (const slotName of slotNames) {
              try {
                await removeRuntimeSlotTree(path.join(runtimeDir, slotName), path, canonicalDir);
              } catch (error) {
                canRemoveRetired = false;
                firstError ??= error;
              }
            }
          }
          if (canRemoveRetired) {
            await NodeFSP.rm(retired, { recursive: true, force: true });
          }
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    },
    catch: () => undefined,
  }).pipe(
    Effect.catch(() => Effect.logWarning("Could not remove retired Antigravity runtime slots.")),
  );
});

/**
 * Unlinks hard-linked OAuth credential files inside active and retired runtime slots on logout
 * (POSIX symlinks already break when the canonical token is deleted and are skipped via lstat).
 */
export const clearAntigravityRuntimeSlotAuthFiles = Effect.fn(
  "clearAntigravityRuntimeSlotAuthFiles",
)(function* (profileDirectory: string) {
  const path = yield* Path.Path;
  return yield* Effect.tryPromise({
    try: async () => {
      const root = await NodeFSP.realpath(profileDirectory).catch((error) => {
        if (hasCode(error, "ENOENT")) return undefined;
        throw error;
      });
      if (root === undefined) return;
      const parents = [
        path.join(root, ANTIGRAVITY_RUNTIME_SLOTS_DIR),
        ...(await listRetiredSlotRuntimeDirs(root, path)).map((entry) => entry.runtimeDir),
      ];
      let firstError: unknown;
      for (const parent of parents) {
        if (!(await isRealDirectory(parent))) continue;
        for (const slot of await readdirOrEmpty(parent)) {
          const slotDir = path.join(parent, slot);
          if (!(await isRealDirectory(slotDir))) continue;
          for (const tokenFile of SLOT_AUTH_TOKEN_FILES) {
            const target = path.join(slotDir, tokenFile);
            try {
              const info = await lstatOrUndefined(target);
              if (info !== undefined && !info.isSymbolicLink() && info.isFile()) {
                await NodeFSP.unlink(target);
              }
            } catch (error) {
              if (!hasCode(error, "ENOENT")) firstError ??= error;
            }
          }
        }
      }
      if (firstError !== undefined) throw firstError;
    },
    catch: (cause) =>
      authSupportError("Could not clear Antigravity runtime slot credentials.", cause),
  });
});

const stripTrailingSeparators = (value: string) => value.replace(/[/\\]+$/, "");
const isSep = (ch: string | undefined) => ch === "/" || ch === "\\";

function isUuidPrefix(value: string): boolean {
  if (value.length > UUID_LENGTH) return false;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]!;
    if (UUID_HYPHEN_INDICES.has(index) ? ch !== "-" : !/[0-9a-f]/i.test(ch)) return false;
  }
  return true;
}

const hasValidPathStartBoundary = (prefix: string) =>
  prefix.length === 0 ||
  FILE_URI_PREFIX_BOUNDARY.test(prefix) ||
  PATH_START_BOUNDARY_CHAR.test(prefix[prefix.length - 1]!);

function isSkippedCanonicalEntry(entry: string): boolean {
  const clean = entry.replace(ENTRY_TRAILING_PUNCTUATION, "");
  return clean.length === 0 || clean === "." || clean === ".." || isPrivateRuntimeEntry(clean);
}

function isPartialSkippedEntry(entry: string): boolean {
  if (entry.length === 0) return true;
  const lower = entry.toLowerCase();
  const clean = lower.replace(ENTRY_TRAILING_PUNCTUATION, "");
  return (
    clean.length === 0 ||
    clean === "." ||
    clean === ".." ||
    "..".startsWith(lower) ||
    PRIVATE_ENTRY_EXACT.some((exact) => clean === exact || exact.startsWith(lower)) ||
    PRIVATE_ENTRY_PREFIXES.some(
      (prefix) => lower.length < prefix.length && prefix.startsWith(lower),
    )
  );
}

const encodeUrlSegment = (segment: string) =>
  segment.replace(FILE_URL_SEGMENT_UNSAFE, encodeURIComponent);

function buildRootVariants(roots: ReadonlyArray<string>): ReadonlyArray<string> {
  const variants = new Set<string>();
  for (const raw of roots) {
    const trimmed = stripTrailingSeparators(raw);
    if (trimmed.length === 0) continue;
    variants.add(trimmed);
    if (WINDOWS_DRIVE_PREFIX.test(trimmed)) {
      const drive = trimmed.slice(0, 2);
      const segments = trimmed
        .slice(2)
        .split(/[/\\]+/)
        .filter(Boolean);
      for (const rest of [segments.join("/"), segments.map(encodeUrlSegment).join("/")]) {
        const bare = rest.length > 0 ? `${drive}/${rest}` : drive;
        variants.add(bare);
        variants.add(`/${bare}`);
      }
    } else {
      const leading = trimmed.startsWith("//") ? "//" : trimmed.startsWith("/") ? "/" : "";
      const segments = trimmed
        .slice(leading.length)
        .split(/[/\\]+/)
        .filter(Boolean);
      if (segments.length > 0) {
        variants.add(`${leading}${segments.map(encodeUrlSegment).join("/")}`);
      }
    }
  }
  return [...variants].toSorted((left, right) => right.length - left.length);
}

function rootToRegexPattern(variant: string): string {
  const parts = variant.split(/[/\\]/);
  return parts
    .map((segment, index) =>
      (index === 0 || (index === 1 && parts[0] === "")) &&
      WINDOWS_DRIVE_PREFIX.test(segment) &&
      segment.length === 2
        ? `[${segment[0]!.toLowerCase()}${segment[0]!.toUpperCase()}]:`
        : segment.replace(REGEX_META_CHARS, "\\$&"),
    )
    .join("[/\\\\]");
}

function matchPathCharsEqual(candidate: string, variant: string, length: number): boolean {
  const driveOffset =
    variant.startsWith("/") && WINDOWS_DRIVE_PREFIX.test(variant.slice(1)) ? 1 : 0;
  const hasDrive = WINDOWS_DRIVE_PREFIX.test(variant.slice(driveOffset));
  for (let index = 0; index < length; index += 1) {
    const a = candidate[index]!;
    const b = variant[index]!;
    if (a === b || (isSep(a) && isSep(b))) continue;
    if (hasDrive && index === driveOffset && a.toLowerCase() === b.toLowerCase()) continue;
    return false;
  }
  return true;
}

function matchPrefixFromRoots(filePath: string, roots: ReadonlyArray<string>) {
  const sorted = [...new Set(roots.map(stripTrailingSeparators).filter(Boolean))].toSorted(
    (left, right) => right.length - left.length,
  );
  for (const root of sorted) {
    if (filePath.length <= root.length || !isSep(filePath[root.length])) continue;
    if (!matchPathCharsEqual(filePath, root, root.length)) continue;
    return { matchedRoot: filePath.slice(0, root.length), remainder: filePath.slice(root.length) };
  }
  return undefined;
}

function rewriteSlotTail(prefix: string, remainder: string): string | undefined {
  const match = /^([/\\])runtime-slots[/\\]([^/\\]+)([/\\])(.+)$/.exec(remainder);
  if (match === null) return undefined;
  const [, sep1, slotId, sep3, rest] = match;
  if (!RUNTIME_SLOT_ID_REGEX.test(slotId!)) return undefined;
  const segments = rest!.split(/[/\\]/);
  if (
    segments[0]!.length === 0 ||
    isPrivateRuntimeEntry(segments[0]!) ||
    segments.some((segment) => segment === "." || segment === "..")
  ) {
    return undefined;
  }
  return `${prefix}${sep1}${ANTIGRAVITY_SHARED_APP_DATA_DIR}${sep3}${rest}`;
}

/**
 * Rewrites a single path inside `<profileRoot>/runtime-slots/<uuid>/<shared-rest>` back to its
 * canonical `<profileRoot>/antigravity-acp/<shared-rest>` location. Returns `undefined` for
 * private slot entries, traversal segments, or paths outside the given profile roots.
 */
export function resolveCanonicalAntigravitySlotPath(
  filePath: string,
  profileRoots: ReadonlyArray<string>,
): string | undefined {
  const matched = matchPrefixFromRoots(filePath, profileRoots);
  return matched === undefined
    ? undefined
    : rewriteSlotTail(matched.matchedRoot, matched.remainder);
}

/**
 * Rewrites a single path inside `<providersRoot>/<profile>/runtime-slots/<uuid>/<shared-rest>`
 * back to `<providersRoot>/<profile>/antigravity-acp/<shared-rest>` for read-time asset fallback.
 */
export function resolveCanonicalAntigravitySlotPathUnderProvidersRoot(
  filePath: string,
  providersRoots: ReadonlyArray<string>,
): string | undefined {
  const matched = matchPrefixFromRoots(filePath, providersRoots);
  if (matched === undefined) return undefined;
  const profileMatch = /^([/\\])([^/\\]+)(.+)$/.exec(matched.remainder);
  if (profileMatch === null || profileMatch[2] === "." || profileMatch[2] === "..") {
    return undefined;
  }
  return rewriteSlotTail(
    `${matched.matchedRoot}${profileMatch[1]}${profileMatch[2]}`,
    profileMatch[3]!,
  );
}

export const resolveAntigravityProfileRoots = Effect.fn("resolveAntigravityProfileRoots")(
  function* (profileDirectory: string) {
    const path = yield* Path.Path;
    const resolved = path.resolve(profileDirectory);
    const real = yield* Effect.promise(() => NodeFSP.realpath(resolved).catch(() => undefined));
    return real !== undefined && real !== resolved ? [real, resolved] : [resolved];
  },
);

type StreamTextChunkNotification = EffectAcpSchema.SessionNotification & {
  readonly update:
    | (Extract<EffectAcpSchema.SessionUpdate, { readonly sessionUpdate: "agent_message_chunk" }> & {
        readonly content: { readonly type: "text"; readonly text: string };
      })
    | (Extract<EffectAcpSchema.SessionUpdate, { readonly sessionUpdate: "agent_thought_chunk" }> & {
        readonly content: { readonly type: "text"; readonly text: string };
      });
};

const isStreamTextChunk = (
  notification: EffectAcpSchema.SessionNotification,
): notification is StreamTextChunkNotification =>
  (notification.update.sessionUpdate === "agent_message_chunk" ||
    notification.update.sessionUpdate === "agent_thought_chunk") &&
  notification.update.content.type === "text";

const streamChunkKey = (notification: StreamTextChunkNotification) =>
  `${notification.sessionId}\u0000${notification.update.sessionUpdate}\u0000${
    "messageId" in notification.update ? (notification.update.messageId ?? "") : ""
  }`;

const withChunkText = (
  notification: StreamTextChunkNotification,
  text: string,
): StreamTextChunkNotification => ({
  ...notification,
  update: { ...notification.update, content: { ...notification.update.content, text } },
});

export interface AntigravitySlotPathNormalizer {
  readonly rewriteText: (text: string, prevTail?: string) => string;
  readonly rewriteValue: <T>(value: T) => T;
  readonly createSessionUpdateRewriter: () => {
    readonly transform: (
      notification: EffectAcpSchema.SessionNotification,
    ) => ReadonlyArray<EffectAcpSchema.SessionNotification>;
    readonly flush: () => EffectAcpSchema.SessionNotification | undefined;
  };
}

/**
 * Rewrites ephemeral `<profile>/runtime-slots/<uuid>/<shared>` paths emitted by `agy` back to
 * `<profile>/antigravity-acp/<shared>`, including paths split across streamed text chunks.
 */
export function createAntigravitySlotPathNormalizer(
  profileRoots: ReadonlyArray<string>,
): AntigravitySlotPathNormalizer {
  const variants = buildRootVariants(profileRoots);
  if (variants.length === 0) {
    return {
      rewriteText: (text) => text,
      rewriteValue: (value) => value,
      createSessionUpdateRewriter: () => ({
        transform: (notification) => [notification],
        flush: () => undefined,
      }),
    };
  }
  const pattern = new RegExp(
    `(${variants.map(rootToRegexPattern).join("|")})([/\\\\])${ANTIGRAVITY_RUNTIME_SLOTS_DIR}[/\\\\]${RUNTIME_SLOT_ID_PATTERN}([/\\\\])([^/\\\\\\s"'<>)\`\\]}]+)`,
    "g",
  );
  const maxHoldWindow =
    variants[0]!.length +
    1 +
    ANTIGRAVITY_RUNTIME_SLOTS_DIR.length +
    1 +
    UUID_LENGTH +
    1 +
    MAX_PRIVATE_PREFIX_LEN;

  const rewriteText = (text: string, prevTail = ""): string => {
    if (!text.includes(ANTIGRAVITY_RUNTIME_SLOTS_DIR)) return text;
    return text.replace(
      pattern,
      (full, root: string, sep1: string, sep3: string, entry: string, offset: number) => {
        const before = offset === 0 ? prevTail : `${prevTail}${text.slice(0, offset)}`;
        if (!hasValidPathStartBoundary(before) || isSkippedCanonicalEntry(entry)) return full;
        return `${root}${sep1}${ANTIGRAVITY_SHARED_APP_DATA_DIR}${sep3}${entry}`;
      },
    );
  };

  const isPartialSlotPathPrefix = (tail: string): boolean => {
    for (const variant of variants) {
      if (tail.length < variant.length) {
        if (matchPathCharsEqual(tail, variant, tail.length)) return true;
        continue;
      }
      if (!matchPathCharsEqual(tail, variant, variant.length)) continue;
      if (tail.length === variant.length) return true;
      if (!isSep(tail[variant.length])) continue;
      const afterSep1 = tail.slice(variant.length + 1);
      if (afterSep1.length <= ANTIGRAVITY_RUNTIME_SLOTS_DIR.length) {
        if (ANTIGRAVITY_RUNTIME_SLOTS_DIR.startsWith(afterSep1)) return true;
        continue;
      }
      if (
        !afterSep1.startsWith(ANTIGRAVITY_RUNTIME_SLOTS_DIR) ||
        !isSep(afterSep1[ANTIGRAVITY_RUNTIME_SLOTS_DIR.length])
      ) {
        continue;
      }
      const afterSep2 = afterSep1.slice(ANTIGRAVITY_RUNTIME_SLOTS_DIR.length + 1);
      if (afterSep2.length <= UUID_LENGTH) {
        if (isUuidPrefix(afterSep2)) return true;
        continue;
      }
      if (
        !RUNTIME_SLOT_ID_REGEX.test(afterSep2.slice(0, UUID_LENGTH)) ||
        !isSep(afterSep2[UUID_LENGTH])
      ) {
        continue;
      }
      const entry = afterSep2.slice(UUID_LENGTH + 1);
      if (!ENTRY_DELIMITER.test(entry) && isPartialSkippedEntry(entry)) return true;
    }
    return false;
  };

  const findHoldStart = (combined: string, prevTail: string): number => {
    for (
      let index = Math.max(0, combined.length - maxHoldWindow);
      index < combined.length;
      index += 1
    ) {
      const before = index === 0 ? prevTail : `${prevTail}${combined.slice(0, index)}`;
      if (hasValidPathStartBoundary(before) && isPartialSlotPathPrefix(combined.slice(index))) {
        return index;
      }
    }
    return combined.length;
  };

  const rewriteValue = <T>(value: T): T => {
    if (typeof value === "string") return rewriteText(value) as T;
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((entry) => {
        const rewritten = rewriteValue(entry);
        if (rewritten !== entry) changed = true;
        return rewritten;
      });
      return (changed ? next : value) as T;
    }
    if (
      value !== null &&
      typeof value === "object" &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    ) {
      let changed = false;
      const entries = Object.entries(value as Record<string, unknown>).map(([key, entry]) => {
        const rewritten = rewriteValue(entry);
        if (rewritten !== entry) changed = true;
        return [key, rewritten] as const;
      });
      return (changed ? Object.fromEntries(entries) : value) as T;
    }
    return value;
  };

  const createSessionUpdateRewriter = () => {
    let held:
      | {
          readonly notification: StreamTextChunkNotification;
          readonly key: string;
          readonly text: string;
        }
      | undefined;
    let lastStreamTail: { readonly key: string; readonly tail: string } | undefined;

    const flush = (): EffectAcpSchema.SessionNotification | undefined => {
      const current = held;
      const priorTail =
        current !== undefined && lastStreamTail?.key === current.key ? lastStreamTail.tail : "";
      held = undefined;
      lastStreamTail = undefined;
      if (current === undefined) return undefined;
      const emitted = rewriteText(current.text, priorTail);
      return emitted.length === 0 ? undefined : withChunkText(current.notification, emitted);
    };

    const transform = (
      notification: EffectAcpSchema.SessionNotification,
    ): ReadonlyArray<EffectAcpSchema.SessionNotification> => {
      if (!isStreamTextChunk(notification)) {
        const flushed = flush();
        const rewritten = rewriteValue(notification);
        return flushed === undefined ? [rewritten] : [flushed, rewritten];
      }
      const key = streamChunkKey(notification);
      const out: Array<EffectAcpSchema.SessionNotification> = [];
      if (held !== undefined && held.key !== key) {
        const flushed = flush();
        if (flushed !== undefined) out.push(flushed);
      }
      const priorTail = lastStreamTail?.key === key ? lastStreamTail.tail : "";
      const combined = `${held?.key === key ? held.text : ""}${notification.update.content.text}`;
      const holdStart = findHoldStart(combined, priorTail);
      const ready = combined.slice(0, holdStart);
      const pending = combined.slice(holdStart);
      held = pending.length > 0 ? { notification, key, text: pending } : undefined;
      if (ready.length > 0) {
        const emitted = rewriteText(ready, priorTail);
        if (emitted.length > 0) {
          lastStreamTail = { key, tail: `${priorTail}${emitted}`.slice(-16) };
          out.push(withChunkText(notification, emitted));
        }
      }
      return out;
    };

    return { transform, flush };
  };

  return { rewriteText, rewriteValue, createSessionUpdateRewriter };
}
