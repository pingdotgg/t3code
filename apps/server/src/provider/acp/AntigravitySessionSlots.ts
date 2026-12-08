// @effect-diagnostics nodeBuiltinImport:off -- slot isolation manages per-file symlinks, NTFS links, and unlinked files with lstat.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  ANTIGRAVITY_DISPOSABLE_DIR,
  ANTIGRAVITY_SESSIONS_DIR,
  ANTIGRAVITY_SESSION_SLOTS_DIR,
  ANTIGRAVITY_SHARED_APP_DATA_DIR,
  antigravityManagedPath,
  antigravityProfileRoot,
  isValidAntigravityNativeId,
  isValidAntigravitySlotId,
} from "./AntigravityProfilePaths.ts";
import { retiredRuntimePrefix, RETIRED_RUNTIME_SUBDIR } from "./AntigravitySessionFiles.ts";
import {
  readAntigravityInvokeChildIds,
  readAntigravitySwarmChildIds,
} from "./AntigravityChildWork.ts";
import {
  antigravityProfileSettings,
  authSupportError,
  type AntigravityAuthConfig,
  type AntigravityProfile,
} from "../antigravityAuthSupport.ts";

const SHARED_AUTH_FILES = ["antigravity-oauth-token", "acp_token.json"] as const;
const MCP_TOKENS_FILE = "mcp_oauth_tokens.json";

const hasCode = (error: unknown, ...codes: ReadonlyArray<string>) =>
  error instanceof Error &&
  "code" in error &&
  typeof error.code === "string" &&
  codes.includes(error.code);

const linkFallbackReason = (error: unknown) =>
  hasCode(error, "EXDEV", "EPERM", "ENOTSUP", "ENOSYS", "EACCES");

function unlessMissing(error: unknown): undefined {
  if (!hasCode(error, "ENOENT")) throw error;
}

const lstatOrUndefined = (filePath: string) => NodeFSP.lstat(filePath).catch(unlessMissing);
const statOrUndefined = (filePath: string) => NodeFSP.stat(filePath).catch(unlessMissing);

async function ensurePrivateDirectory(directory: string, platform: NodeJS.Platform) {
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await NodeFSP.lstat(directory)).isDirectory()) {
    throw new Error("Expected a managed Antigravity directory.");
  }
  if (platform !== "win32") await NodeFSP.chmod(directory, 0o700);
}

const profileIO = <A>(detail: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => authSupportError(detail, cause) });

function linkMatches(existing: string | undefined, expected: string, junction: boolean) {
  if (existing === undefined) return false;
  return junction
    ? existing.replace(/[\\/]+$/, "") === expected.replace(/[\\/]+$/, "")
    : existing === expected;
}

async function symlinkPreservingExisting(
  source: string,
  target: string,
  type: "file" | "dir" | "junction",
) {
  await NodeFSP.symlink(source, target, type).catch(async (error: unknown) => {
    if (hasCode(error, "EEXIST")) {
      const current = await NodeFSP.readlink(target).catch(() => undefined);
      if (linkMatches(current, source, type === "junction")) return;
    }
    throw error;
  });
}

async function seedEmptyJsonFile(source: string) {
  const temp = NodePath.join(
    NodePath.dirname(source),
    `.mcp_oauth_tokens.${NodeCrypto.randomUUID()}.tmp`,
  );
  try {
    await NodeFSP.writeFile(temp, "{}\n", { flag: "wx", mode: 0o600 });
    await NodeFSP.link(temp, source).catch(async (error: unknown) => {
      if (hasCode(error, "EEXIST")) return;
      if (!linkFallbackReason(error)) throw error;
      await NodeFSP.writeFile(source, "{}\n", { flag: "wx", mode: 0o600 }).catch(
        (fallbackError: unknown) => {
          if (!hasCode(fallbackError, "EEXIST")) throw fallbackError;
        },
      );
    });
  } finally {
    await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
  }
}

// agy writes OAuth refreshes in place. All slots must address the same file.
async function linkSharedFile(profile: AntigravityProfile, directory: string, name: string) {
  const source = NodePath.join(profile.acpDirectory, name);
  const target = NodePath.join(directory, name);
  const isMcp = name === MCP_TOKENS_FILE;
  if (isMcp && !(await lstatOrUndefined(source))) await seedEmptyJsonFile(source);

  const lstatTarget = () => NodeFSP.lstat(target, { bigint: true }).catch(unlessMissing);
  const existing = await lstatTarget();
  const windows = profile.platform === "win32";
  const canonical = windows ? await NodeFSP.realpath(source).catch(unlessMissing) : source;
  const stat = windows ? NodeFSP.lstat : NodeFSP.stat;
  const info =
    canonical === undefined
      ? undefined
      : await stat(canonical, { bigint: true }).catch(unlessMissing);
  // A dangling canonical MCP symlink can be populated by the first POSIX slot that writes it.
  const danglingMcp =
    !windows && isMcp && !info && (await lstatOrUndefined(source))?.isSymbolicLink();
  if (canonical === undefined || (!info && !danglingMcp)) {
    if (
      existing &&
      (existing.isSymbolicLink() || SHARED_AUTH_FILES.some((file) => file === name))
    ) {
      await NodeFSP.rm(target, { force: true });
    }
    return;
  }
  if (info && !info.isFile()) {
    throw new Error("Expected a regular Antigravity profile file.");
  }

  if (
    existing?.isSymbolicLink() &&
    (await NodeFSP.readlink(target).catch(unlessMissing)) === canonical
  )
    return;
  const sameInode = (other: NodeFS.BigIntStats | undefined) =>
    Boolean(
      info &&
      other?.isFile() &&
      info.ino !== 0n &&
      other.dev === info.dev &&
      other.ino === info.ino,
    );
  if (windows && sameInode(existing)) return;
  if (existing) await NodeFSP.rm(target, { force: true });
  if (windows) {
    try {
      await NodeFSP.link(canonical, target);
      return;
    } catch (error) {
      if (hasCode(error, "EEXIST") && sameInode(await lstatTarget())) return;
      if (!linkFallbackReason(error)) throw error;
    }
  }
  await symlinkPreservingExisting(canonical, target, "file");
}

async function linkPluginData(source: string, target: string, platform: NodeJS.Platform) {
  if (!(await lstatOrUndefined(source))) {
    await ensurePrivateDirectory(source, platform);
  } else if (!(await statOrUndefined(source))?.isDirectory()) {
    throw new Error("Expected a managed Antigravity directory.");
  }
  const existing = await lstatOrUndefined(target);
  if (existing?.isDirectory()) {
    if ((await NodeFSP.readdir(target)).length > 0) return;
    await NodeFSP.rmdir(target);
  } else if (existing !== undefined) {
    if (
      existing.isSymbolicLink() &&
      linkMatches(
        await NodeFSP.readlink(target).catch(() => undefined),
        source,
        platform === "win32",
      )
    ) {
      return;
    }
    if (existing.isSymbolicLink() && platform === "win32") {
      await NodeFSP.rmdir(target).catch((error: unknown) => {
        if (!hasCode(error, "ENOTDIR")) throw error;
        return NodeFSP.rm(target, { force: true });
      });
    } else {
      await NodeFSP.rm(target, { force: true });
    }
  }
  await symlinkPreservingExisting(source, target, platform === "win32" ? "junction" : "dir");
}

const writeManagedFile = Effect.fn("Antigravity.writeManagedFile")(function* (
  filePath: string,
  contents: string,
) {
  const entry = yield* profileIO("Could not inspect the Antigravity profile file.", () =>
    lstatOrUndefined(filePath),
  );
  if (entry !== undefined && !entry.isFile()) {
    return yield* authSupportError("Expected a regular Antigravity profile file.");
  }
  yield* writeFileStringAtomically({ filePath, contents }).pipe(
    Effect.mapError((cause) =>
      authSupportError("Could not write the Antigravity profile file.", cause),
    ),
  );
});

export const prepareAntigravitySessionAppDataDir = Effect.fn("prepareAntigravitySessionAppDataDir")(
  function* (input: {
    readonly profile: AntigravityProfile;
    readonly auth?: AntigravityAuthConfig;
    readonly kind: "session" | "disposable";
    readonly slotId: string;
    readonly clearSummaryState?: boolean;
  }) {
    const path = yield* Path.Path;
    const { profile, kind, slotId } = input;
    if (!isValidAntigravitySlotId(slotId)) {
      return yield* authSupportError("Invalid Antigravity slot ID.");
    }
    const parentFolder = kind === "session" ? ANTIGRAVITY_SESSIONS_DIR : ANTIGRAVITY_DISPOSABLE_DIR;
    const appDataDir = `${parentFolder}/${slotId}`;
    const parentDirectory = path.join(profile.geminiHome, parentFolder);
    const directory = path.join(parentDirectory, slotId);

    yield* profileIO("Could not create the Antigravity session directory.", async () => {
      await ensurePrivateDirectory(parentDirectory, profile.platform);
      await ensurePrivateDirectory(directory, profile.platform);
      await ensurePrivateDirectory(path.join(directory, "conversations"), profile.platform);
    });

    yield* writeManagedFile(
      path.join(directory, "settings.json"),
      antigravityProfileSettings(input.auth),
    );

    yield* profileIO("Could not link shared Antigravity profile files.", async () => {
      for (const name of [...SHARED_AUTH_FILES, "installation_id"]) {
        await linkSharedFile(profile, directory, name);
      }
      if (kind === "session") {
        await linkSharedFile(profile, directory, MCP_TOKENS_FILE);
        await linkPluginData(
          path.join(profile.acpDirectory, "plugin_data"),
          path.join(directory, "plugin_data"),
          profile.platform,
        );
      }
      // agy’s ResumeConversationsFromRestart resumes crashed turns when slot summaries survive.
      if (input.clearSummaryState) {
        for (const name of [
          "jetbox_summaries_proto.pb",
          "conversation_summaries.db",
          "conversation_summaries.db-wal",
          "conversation_summaries.db-shm",
          "conversation_summaries.db-journal",
        ]) {
          await NodeFSP.rm(path.join(directory, name), { force: true });
        }
        const cache = path.join(directory, "cache");
        const cacheEntry = await lstatOrUndefined(cache);
        if (cacheEntry !== undefined && !cacheEntry.isDirectory()) {
          throw new Error("Expected a managed Antigravity cache directory.");
        }
        if (cacheEntry)
          await NodeFSP.rm(path.join(cache, "conversation_metadata.json"), { force: true });
      }
    });

    return { appDataDir, directory };
  },
);

export const writeAntigravitySessionSlot = Effect.fn("writeAntigravitySessionSlot")(function* (
  profileDirectory: string,
  sessionId: string,
  slotId: string,
) {
  if (!isValidAntigravityNativeId(sessionId) || !isValidAntigravitySlotId(slotId)) {
    return yield* authSupportError("Invalid Antigravity session or slot ID.");
  }
  const path = yield* Path.Path;
  const directory = path.join(profileDirectory, ANTIGRAVITY_SESSION_SLOTS_DIR);
  const platform = yield* HostProcess.Platform;
  yield* profileIO("Could not create the Antigravity session slot index.", () =>
    ensurePrivateDirectory(directory, platform),
  );
  yield* writeManagedFile(path.join(directory, sessionId), `${slotId}\n`);
});

async function copyManagedFile(source: string, destination: string, platform: NodeJS.Platform) {
  await NodeFSP.copyFile(source, destination, NodeFS.constants.COPYFILE_EXCL);
  if (platform !== "win32") await NodeFSP.chmod(destination, 0o600);
}

async function copyManagedTree(source: string, destination: string, platform: NodeJS.Platform) {
  await ensurePrivateDirectory(destination, platform);
  for (const name of await NodeFSP.readdir(source)) {
    const childSource = NodePath.join(source, name);
    const childDestination = NodePath.join(destination, name);
    const info = await NodeFSP.lstat(childSource);
    if (info.isDirectory()) {
      await copyManagedTree(childSource, childDestination, platform);
    } else if (info.isFile()) {
      await copyManagedFile(childSource, childDestination, platform);
    }
  }
}

export const migrateLegacyAntigravitySession = Effect.fn("migrateLegacyAntigravitySession")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string;
    readonly slotId: string;
  }) {
    const { profileDirectory, sessionId, slotId } = input;
    const root = yield* Effect.promise(() => antigravityProfileRoot(profileDirectory));
    if (
      root === undefined ||
      !isValidAntigravityNativeId(sessionId) ||
      !isValidAntigravitySlotId(slotId)
    ) {
      return false;
    }
    const source = (segments: ReadonlyArray<string>, kind: "file" | "directory") =>
      antigravityManagedPath(root, [ANTIGRAVITY_SHARED_APP_DATA_DIR, ...segments], kind);
    const database = yield* Effect.promise(() =>
      source(["conversations", `${sessionId}.db`], "file"),
    );
    if (database === undefined) return false;

    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const sessionsDir = path.join(root, ANTIGRAVITY_SESSIONS_DIR);
    const directory = path.join(sessionsDir, slotId);
    const legacyArtifacts: Array<{ segments: string[]; kind: "directory" | "file" }> = [];

    yield* profileIO("Could not create the Antigravity migration directory.", async () => {
      await ensurePrivateDirectory(sessionsDir, platform);
      await NodeFSP.mkdir(directory, { mode: 0o700 });
    });
    yield* Effect.gen(function* () {
      yield* profileIO("Could not copy legacy Antigravity session files.", async () => {
        for (const folder of ["conversations", "brain", "annotations"]) {
          await ensurePrivateDirectory(path.join(directory, folder), platform);
        }

        const copyArtifact = async (segments: string[], kind: "file" | "directory") => {
          const entry = await source(segments, kind);
          if (!entry) return;
          const destination = path.join(directory, ...segments);
          if (kind === "file") await copyManagedFile(entry.path, destination, platform);
          else await copyManagedTree(entry.path, destination, platform);
          legacyArtifacts.push({ segments, kind });
          return entry.info;
        };

        let modifiedMs = database.info.mtimeMs;
        for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
          const info = await copyArtifact(["conversations", sessionId + suffix], "file");
          if (suffix === ".db-wal" && info) modifiedMs = Math.max(modifiedMs, info.mtimeMs);
        }
        const copiedDb = path.join(directory, "conversations", sessionId + ".db");
        const seconds = modifiedMs / 1_000;
        await NodeFSP.utimes(copiedDb, seconds, seconds);
        await copyArtifact(["annotations", sessionId + ".pbtxt"], "file");
        await copyArtifact(["brain", sessionId], "directory");

        const childIds = new Set(readAntigravityInvokeChildIds(copiedDb));
        // The managed copy contains only regular files and directories.
        const systemGenerated = path.join(directory, "brain", sessionId, ".system_generated");
        const manifests = path.join(systemGenerated, "subagents");
        for (const name of (await NodeFSP.readdir(manifests).catch(unlessMissing)) ?? []) {
          if (
            name.endsWith(".json") &&
            (await lstatOrUndefined(path.join(manifests, name)))?.isFile()
          ) {
            childIds.add(path.basename(name, ".json"));
          }
        }
        for (const id of await readAntigravitySwarmChildIds(
          path.join(systemGenerated, "swarm", "members.json"),
        )) {
          childIds.add(id);
        }
        for (const id of childIds) {
          if (id !== sessionId && isValidAntigravityNativeId(id))
            await copyArtifact(["brain", id], "directory");
        }
      });
      yield* writeAntigravitySessionSlot(root, sessionId, slotId);
    }).pipe(
      Effect.onError(() =>
        profileIO("Could not remove incomplete Antigravity migration directory.", () =>
          NodeFSP.rm(directory, { recursive: true, force: true }),
        ).pipe(Effect.ignore({ log: true })),
      ),
    );

    for (const { segments, kind } of legacyArtifacts) {
      yield* profileIO("Could not remove migrated Antigravity artifact.", async () => {
        const entry = await source(segments, kind);
        if (entry !== undefined) await NodeFSP.rm(entry.path, { recursive: true, force: true });
      }).pipe(Effect.catch((error) => Effect.logWarning(error.detail, { segments })));
    }
    return true;
  },
  Effect.uninterruptible,
);

export const clearAntigravitySessionAuthFiles = Effect.fn("clearAntigravitySessionAuthFiles")(
  function* (profileDirectory: string) {
    const path = yield* Path.Path;
    yield* profileIO("Could not clear Antigravity session sign-in files.", async () => {
      if ((await lstatOrUndefined(profileDirectory)) === undefined) return;
      const root = await NodeFSP.realpath(profileDirectory);
      const slotParents = [
        path.join(root, ANTIGRAVITY_SESSIONS_DIR),
        path.join(root, ANTIGRAVITY_DISPOSABLE_DIR),
      ];
      let firstError: unknown;
      const recordError = (error: unknown) => {
        if (!hasCode(error, "ENOENT")) firstError ??= error;
      };
      const list = (dir: string) =>
        NodeFSP.readdir(dir).catch((error: unknown) => {
          recordError(error);
          return [];
        });
      const isDirectory = async (dir: string) =>
        (await NodeFSP.lstat(dir).catch(recordError))?.isDirectory();
      for (const name of await list(root)) {
        const retired = path.join(root, name);
        if (
          name.startsWith(retiredRuntimePrefix(ANTIGRAVITY_DISPOSABLE_DIR)) &&
          (await isDirectory(retired))
        ) {
          slotParents.push(path.join(retired, RETIRED_RUNTIME_SUBDIR));
        }
      }
      for (const directory of slotParents) {
        if (!(await isDirectory(directory))) continue;
        for (const slot of await list(directory)) {
          const slotDir = path.join(directory, slot);
          if (!(await isDirectory(slotDir))) continue;
          for (const name of SHARED_AUTH_FILES) {
            await NodeFSP.rm(path.join(slotDir, name), { force: true }).catch(recordError);
          }
        }
      }
      if (firstError !== undefined) throw firstError;
    });
  },
);
