// @effect-diagnostics nodeBuiltinImport:off -- links and lstat checks keep summary stores isolated without copying auth files.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { ANTIGRAVITY_SHARED_APP_DATA_DIR, authSupportError } from "../antigravityAuthSupport.ts";

export const ANTIGRAVITY_RUNTIME_SLOTS_DIR = "runtime-slots";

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
  return (
    name.startsWith("conversation_summaries.db") ||
    name.startsWith("jetbox_summaries") ||
    name === "tmp"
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
