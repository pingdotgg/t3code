// oxlint-disable effecttsgo/node-builtin-import -- links and lstat checks keep summary stores isolated without copying auth files.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { ANTIGRAVITY_SHARED_APP_DATA_DIR, authSupportError } from "../antigravityAuthSupport.ts";

export const ANTIGRAVITY_RUNTIME_SLOTS_DIR = "runtime-slots";

const RUNTIME_SLOT_ID_PATTERN =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const RUNTIME_SLOT_ID_REGEX = new RegExp(`^${RUNTIME_SLOT_ID_PATTERN}$`);
const UUID_PREFIX_TEMPLATE = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx";
const REGEX_META_CHARS = /[.*+?^${}()|[\]\\]/g;
const PATH_START_BOUNDARY_CHAR = /[\s"'`(<[{=,;:*|（“【《：]/;
const FILE_URI_PREFIX_BOUNDARY = /file:\/\/(?:localhost)?$/i;
const ENTRY_TRAILING_PUNCTUATION = /[.,;:!?]+$/;
const ENTRY_DELIMITER = /[/\\\s"'<>)}`\]]/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const FILE_URL_SEGMENT_UNSAFE = /[\u0000-\u0020\u007F"%#?<>\\^`{|}[\]]|[^\u0000-\u007F]/gu;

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

const SLOT_AUTH_TOKEN_FILES = ["antigravity-oauth-token", "acp_token.json"] as const;

const isSlotAuthTokenFile = (name: string): boolean =>
  (SLOT_AUTH_TOKEN_FILES as ReadonlyArray<string>).includes(name);

/**
 * Entries kept private to each `agy acp` process. Startup auto-resume scans only the summary store,
 * so leaving it private stops concurrent processes from resuming each other's in-flight turns.
 */
function isPrivateRuntimeEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith("conversation_summaries.db") ||
    lower.startsWith("jetbox_summaries") ||
    lower === "tmp"
  );
}

const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

const hasCode = (error: unknown, ...codes: ReadonlyArray<string>) => {
  const code = errorCode(error);
  return code !== undefined && codes.includes(code);
};

const lstatOrUndefined = (target: string) =>
  NodeFSP.lstat(target).catch((error) => {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
    throw error;
  });

const lstatBigIntOrUndefined = (target: string) =>
  NodeFSP.lstat(target, { bigint: true }).catch((error) => {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
    throw error;
  });

const ensurePrivateDirectory = async (directory: string, platform: NodeJS.Platform) => {
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await NodeFSP.lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) {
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

async function promoteSlotEntry(
  name: string,
  child: string,
  canonicalDir: string,
  path: Path.Path,
): Promise<boolean> {
  if (isPrivateRuntimeEntry(name) || name.startsWith(".")) return false;
  const canonicalEntry = path.join(canonicalDir, name);
  const childInfo = await lstatBigIntOrUndefined(child);
  if (childInfo === undefined || childInfo.isSymbolicLink()) return false;
  if (isSlotAuthTokenFile(name)) {
    if (!childInfo.isFile()) return false;
    const canonInfo = await lstatBigIntOrUndefined(canonicalEntry);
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
    canonicalDir === undefined
      ? undefined
      : await lstatOrUndefined(canonicalDir).then((canonInfo) =>
          canonInfo !== undefined && !canonInfo.isSymbolicLink() && canonInfo.isDirectory()
            ? canonicalDir
            : undefined,
        );
  const names = await NodeFSP.readdir(slotDir).catch((error) => {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  });
  for (const name of names) {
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

const WINDOWS_LINK_FALLBACK_CODES = ["EXDEV", "EPERM", "ENOTSUP", "ENOSYS", "EACCES"] as const;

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
          const entries = await NodeFSP.readdir(canonicalDir);
          for (const name of entries) {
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
  const prefix = `${ANTIGRAVITY_RUNTIME_SLOTS_DIR}.old-`;
  const slotsDir = path.join(profileDirectory, ANTIGRAVITY_RUNTIME_SLOTS_DIR);
  yield* Effect.tryPromise({
    try: async () => {
      const info = await lstatOrUndefined(slotsDir);
      if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return;
      const retired = await NodeFSP.mkdtemp(path.join(profileDirectory, prefix));
      await NodeFSP.rename(slotsDir, path.join(retired, "runtime"));
    },
    catch: () => undefined,
  }).pipe(
    Effect.catch(() => Effect.logWarning("Could not retire leftover Antigravity runtime slots.")),
  );
  return Effect.tryPromise({
    try: async () => {
      const entries = await NodeFSP.readdir(profileDirectory).catch((error) => {
        if (hasCode(error, "ENOENT")) return [];
        throw error;
      });
      let firstError: unknown;
      for (const entry of entries) {
        if (!entry.startsWith(prefix)) continue;
        const retired = path.join(profileDirectory, entry);
        try {
          const retiredInfo = await lstatOrUndefined(retired);
          if (
            retiredInfo === undefined ||
            retiredInfo.isSymbolicLink() ||
            !retiredInfo.isDirectory()
          ) {
            continue;
          }
          const runtimeDir = path.join(retired, "runtime");
          const runtimeInfo = await lstatOrUndefined(runtimeDir);
          let canRemoveRetired = true;
          if (runtimeInfo !== undefined) {
            if (runtimeInfo.isSymbolicLink() || !runtimeInfo.isDirectory()) {
              continue;
            }
            const slotNames = await NodeFSP.readdir(runtimeDir).catch((error) => {
              if (hasCode(error, "ENOENT")) return [];
              canRemoveRetired = false;
              firstError ??= error;
              return [];
            });
            const canonicalDir = path.join(profileDirectory, ANTIGRAVITY_SHARED_APP_DATA_DIR);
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
      const prefix = `${ANTIGRAVITY_RUNTIME_SLOTS_DIR}.old-`;
      const rootEntries = await NodeFSP.readdir(root).catch((error) => {
        if (hasCode(error, "ENOENT")) return [];
        throw error;
      });
      const parents: Array<string> = [path.join(root, ANTIGRAVITY_RUNTIME_SLOTS_DIR)];
      for (const entry of rootEntries) {
        if (!entry.startsWith(prefix)) continue;
        const retiredDir = path.join(root, entry);
        const retiredInfo = await lstatOrUndefined(retiredDir);
        if (
          retiredInfo !== undefined &&
          !retiredInfo.isSymbolicLink() &&
          retiredInfo.isDirectory()
        ) {
          parents.push(path.join(retiredDir, "runtime"));
        }
      }
      let firstError: unknown;
      for (const parent of parents) {
        const parentInfo = await lstatOrUndefined(parent);
        if (parentInfo === undefined || parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
          continue;
        }
        const slots = await NodeFSP.readdir(parent).catch((error) => {
          if (hasCode(error, "ENOENT")) return [];
          throw error;
        });
        for (const slot of slots) {
          const slotDir = path.join(parent, slot);
          const slotInfo = await lstatOrUndefined(slotDir);
          if (slotInfo === undefined || slotInfo.isSymbolicLink() || !slotInfo.isDirectory()) {
            continue;
          }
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

function escapeRegex(value: string): string {
  return value.replace(REGEX_META_CHARS, "\\$&");
}

function stripTrailingSeparators(value: string): string {
  return value.replace(/[/\\]+$/, "");
}

function isHexChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isUuidPrefix(value: string): boolean {
  if (value.length > UUID_PREFIX_TEMPLATE.length) return false;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]!;
    if (UUID_PREFIX_TEMPLATE[index] === "-") {
      if (ch !== "-") return false;
    } else if (!isHexChar(ch)) {
      return false;
    }
  }
  return true;
}

function hasValidPathStartBoundary(prefix: string): boolean {
  if (prefix.length === 0) return true;
  if (FILE_URI_PREFIX_BOUNDARY.test(prefix)) return true;
  return PATH_START_BOUNDARY_CHAR.test(prefix[prefix.length - 1]!);
}

function isSkippedCanonicalEntry(entry: string): boolean {
  const clean = entry.replace(ENTRY_TRAILING_PUNCTUATION, "");
  return clean.length === 0 || clean === "." || clean === ".." || isPrivateRuntimeEntry(clean);
}

function isPartialSkippedEntry(entry: string): boolean {
  if (entry.length === 0) return true;
  const lower = entry.toLowerCase();
  const clean = lower.replace(ENTRY_TRAILING_PUNCTUATION, "");
  if (clean.length === 0 || clean === "." || clean === ".." || clean === "tmp") return true;
  if ("tmp".startsWith(lower) || "..".startsWith(lower)) return true;
  return (
    (lower.length < "conversation_summaries.db".length &&
      "conversation_summaries.db".startsWith(lower)) ||
    (lower.length < "jetbox_summaries".length && "jetbox_summaries".startsWith(lower))
  );
}

function encodeFileUrlSegment(segment: string): string {
  return segment.replace(FILE_URL_SEGMENT_UNSAFE, (ch) => encodeURIComponent(ch));
}

function encodeUrlPathSegments(root: string): ReadonlyArray<string> {
  if (WINDOWS_DRIVE_PREFIX.test(root)) {
    const drive = root.slice(0, 2);
    const rest = root
      .slice(2)
      .split(/[/\\]+/)
      .filter((segment) => segment.length > 0);
    const rawRest = rest.join("/");
    const encodedRest = rest.map(encodeFileUrlSegment).join("/");
    const rawBare = rawRest.length > 0 ? `${drive}/${rawRest}` : drive;
    const encodedBare = encodedRest.length > 0 ? `${drive}/${encodedRest}` : drive;
    return [`/${rawBare}`, rawBare, `/${encodedBare}`, encodedBare];
  }
  const leading = root.startsWith("//") ? "//" : root.startsWith("/") ? "/" : "";
  const rest = root
    .slice(leading.length)
    .split(/[/\\]+/)
    .filter((segment) => segment.length > 0);
  if (rest.length === 0) return [];
  const encoded = `${leading}${rest.map(encodeFileUrlSegment).join("/")}`;
  return [encoded];
}

function rootToRegexPattern(variant: string): string {
  const parts = variant.split(/[/\\]/);
  return parts
    .map((segment, index) => {
      if (
        (index === 0 || (index === 1 && parts[0] === "")) &&
        WINDOWS_DRIVE_PREFIX.test(segment) &&
        segment.length === 2
      ) {
        const letter = segment[0]!;
        return `[${letter.toLowerCase()}${letter.toUpperCase()}]:`;
      }
      return escapeRegex(segment);
    })
    .join("[/\\\\]");
}

function buildRootVariants(roots: ReadonlyArray<string>): ReadonlyArray<string> {
  const variants = new Set<string>();
  for (const raw of roots) {
    const trimmed = stripTrailingSeparators(raw);
    if (trimmed.length === 0) continue;
    variants.add(trimmed);
    for (const encoded of encodeUrlPathSegments(trimmed)) {
      const clean = stripTrailingSeparators(encoded);
      if (clean.length > 0) variants.add(clean);
    }
  }
  return [...variants].toSorted((left, right) => right.length - left.length);
}

function matchPathCharsEqual(candidate: string, variant: string, length: number): boolean {
  const driveOffset =
    variant.startsWith("/") && WINDOWS_DRIVE_PREFIX.test(variant.slice(1)) ? 1 : 0;
  const hasDrive = WINDOWS_DRIVE_PREFIX.test(variant.slice(driveOffset));
  for (let index = 0; index < length; index += 1) {
    const a = candidate[index]!;
    const b = variant[index]!;
    if (a === b) continue;
    if ((a === "/" || a === "\\") && (b === "/" || b === "\\")) continue;
    if (hasDrive && index === driveOffset && a.toLowerCase() === b.toLowerCase()) continue;
    return false;
  }
  return true;
}

function isSafeSharedRelativeRest(rest: string): boolean {
  const segments = rest.split(/[/\\]/);
  if (segments.length === 0) return false;
  const first = segments[0]!;
  if (first.length === 0 || isPrivateRuntimeEntry(first)) return false;
  return segments.every((segment) => segment !== "." && segment !== "..");
}

function matchPrefixFromRoots(
  filePath: string,
  roots: ReadonlyArray<string>,
): { readonly matchedRoot: string; readonly remainder: string } | undefined {
  for (const rawRoot of roots) {
    const root = stripTrailingSeparators(rawRoot);
    if (root.length === 0 || filePath.length <= root.length) continue;
    const sep = filePath[root.length];
    if (sep !== "/" && sep !== "\\") continue;
    if (!matchPathCharsEqual(filePath, root, root.length)) continue;
    return {
      matchedRoot: filePath.slice(0, root.length),
      remainder: filePath.slice(root.length),
    };
  }
  return undefined;
}

function rewriteSlotTail(prefix: string, remainder: string): string | undefined {
  const restMatch = /^([/\\])runtime-slots[/\\]([^/\\]+)([/\\])(.+)$/.exec(remainder);
  if (restMatch === null) return undefined;
  const [, sep1, slotId, sep3, rest] = restMatch;
  if (!RUNTIME_SLOT_ID_REGEX.test(slotId!) || !isSafeSharedRelativeRest(rest!)) return undefined;
  return `${prefix}${sep1}${ANTIGRAVITY_SHARED_APP_DATA_DIR}${sep3}${rest}`;
}

function sortedUniqueRoots(roots: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(roots.map(stripTrailingSeparators).filter(Boolean))].toSorted(
    (left, right) => right.length - left.length,
  );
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
  const matched = matchPrefixFromRoots(filePath, sortedUniqueRoots(profileRoots));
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
  const matched = matchPrefixFromRoots(filePath, sortedUniqueRoots(providersRoots));
  if (matched === undefined) return undefined;
  const profileMatch = /^([/\\])([^/\\]+)(.+)$/.exec(matched.remainder);
  if (profileMatch === null) return undefined;
  const [, sep0, profileKey, afterProfile] = profileMatch;
  if (profileKey === "." || profileKey === "..") return undefined;
  return rewriteSlotTail(`${matched.matchedRoot}${sep0}${profileKey}`, afterProfile!);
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

function isStreamTextChunk(
  notification: EffectAcpSchema.SessionNotification,
): notification is StreamTextChunkNotification {
  const update = notification.update;
  return (
    (update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk") &&
    update.content.type === "text"
  );
}

function streamChunkKey(notification: StreamTextChunkNotification): string {
  const messageId = "messageId" in notification.update ? (notification.update.messageId ?? "") : "";
  return `${notification.sessionId}\u0000${notification.update.sessionUpdate}\u0000${messageId}`;
}

function withChunkText(
  notification: StreamTextChunkNotification,
  text: string,
): StreamTextChunkNotification {
  return {
    ...notification,
    update: {
      ...notification.update,
      content: {
        ...notification.update.content,
        text,
      },
    },
  };
}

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
  const rootAlternatives = variants.map(rootToRegexPattern).join("|");
  const pattern = new RegExp(
    `(${rootAlternatives})([/\\\\])${ANTIGRAVITY_RUNTIME_SLOTS_DIR}[/\\\\]${RUNTIME_SLOT_ID_PATTERN}([/\\\\])([^/\\\\\\s"'<>)\`\\]}]+)`,
    "g",
  );
  const maxVariantLength = variants[0]!.length;
  const maxHoldWindow =
    maxVariantLength +
    1 +
    ANTIGRAVITY_RUNTIME_SLOTS_DIR.length +
    1 +
    UUID_PREFIX_TEMPLATE.length +
    1 +
    "conversation_summaries.db".length;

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
      const afterRoot = tail.slice(variant.length);
      if (afterRoot.length === 0) return true;
      const sep1 = afterRoot[0];
      if (sep1 !== "/" && sep1 !== "\\") continue;
      const afterSep1 = afterRoot.slice(1);
      if (afterSep1.length <= ANTIGRAVITY_RUNTIME_SLOTS_DIR.length) {
        if (ANTIGRAVITY_RUNTIME_SLOTS_DIR.startsWith(afterSep1)) return true;
        continue;
      }
      if (!afterSep1.startsWith(ANTIGRAVITY_RUNTIME_SLOTS_DIR)) continue;
      const afterSlotsDir = afterSep1.slice(ANTIGRAVITY_RUNTIME_SLOTS_DIR.length);
      const sep2 = afterSlotsDir[0];
      if (sep2 !== "/" && sep2 !== "\\") continue;
      const afterSep2 = afterSlotsDir.slice(1);
      if (afterSep2.length <= UUID_PREFIX_TEMPLATE.length) {
        if (isUuidPrefix(afterSep2)) return true;
        continue;
      }
      const slotId = afterSep2.slice(0, UUID_PREFIX_TEMPLATE.length);
      if (!RUNTIME_SLOT_ID_REGEX.test(slotId)) continue;
      const sep3 = afterSep2[UUID_PREFIX_TEMPLATE.length];
      if (sep3 !== "/" && sep3 !== "\\") continue;
      const entry = afterSep2.slice(UUID_PREFIX_TEMPLATE.length + 1);
      if (!ENTRY_DELIMITER.test(entry) && isPartialSkippedEntry(entry)) return true;
    }
    return false;
  };

  const findHoldStart = (combined: string, prevTail: string): number => {
    const start = Math.max(0, combined.length - maxHoldWindow);
    for (let index = start; index < combined.length; index += 1) {
      const before = index === 0 ? prevTail : `${prevTail}${combined.slice(0, index)}`;
      if (!hasValidPathStartBoundary(before)) continue;
      if (isPartialSlotPathPrefix(combined.slice(index))) return index;
    }
    return combined.length;
  };

  const rewriteValue = <T>(value: T): T => {
    if (typeof value === "string") {
      return rewriteText(value) as T;
    }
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
      const record = value as Record<string, unknown>;
      let changed = false;
      const entries = Object.entries(record).map(([key, entry]) => {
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

    const recordTail = (key: string, emitted: string) => {
      if (emitted.length === 0) return;
      const prior = lastStreamTail?.key === key ? lastStreamTail.tail : "";
      lastStreamTail = { key, tail: `${prior}${emitted}`.slice(-16) };
    };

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
        recordTail(key, emitted);
        if (emitted.length > 0) out.push(withChunkText(notification, emitted));
      }
      return out;
    };

    return { transform, flush };
  };

  return { rewriteText, rewriteValue, createSessionUpdateRewriter };
}
