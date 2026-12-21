import {
  buildAntigravityCoordinatorHooksJson,
  renderAntigravityCoordinatorHookScript,
} from "@t3tools/provider-core/server/coordinatorReadOnly";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { nodeRuntimeUnavailableMessage, resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import {
  prepareAntigravityProfile,
  type AntigravityAuthConfig,
  type AntigravityProfile,
} from "./antigravityAuthSupport.ts";

export const ANTIGRAVITY_COORDINATOR_PROFILE_SUBDIR = "coordinator-readonly";
export const ANTIGRAVITY_COORDINATOR_HOOK_FILENAME = "coordinator-readonly-hook.cjs";

const ANTIGRAVITY_OAUTH_TOKEN_FILES = [
  "antigravity-oauth-token",
  "antigravity-oauth-token-unified",
  "acp_token.json",
] as const;

const ANTIGRAVITY_OAUTH_MARKER_FILES = ["antigravity-oauth-token-unified-session"] as const;

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readTrimmedString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractOAuthRefreshToken(contents: string): string | undefined {
  const root = asRecord(Option.getOrUndefined(decodeJsonUnknown(contents)));
  if (root === undefined) return undefined;
  return (
    readTrimmedString(asRecord(root.token), "refresh_token") ??
    readTrimmedString(root, "refresh_token")
  );
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function resolveAntigravityCoordinatorProfileDirectory(
  profileDirectory: string,
  path: Pick<Path.Path, "join">,
): string {
  return path.join(profileDirectory, ANTIGRAVITY_COORDINATOR_PROFILE_SUBDIR);
}

/**
 * Formats the hooks.json command with explicit `ELECTRON_RUN_AS_NODE=1` injection so packaged
 * Electron runtimes execute as Node even when `agy` does not forward parent env vars.
 * On Windows, leading `set` also avoids `cmd /c` stripping an opening quote around paths with spaces.
 */
export function formatAntigravityCoordinatorHookCommand(input: {
  readonly nodeExecutable: string;
  readonly scriptPath: string;
  readonly platform: NodeJS.Platform;
}): string {
  if (input.platform === "win32") {
    const node = input.nodeExecutable.replaceAll("/", "\\");
    const script = input.scriptPath.replaceAll("/", "\\");
    return `set "ELECTRON_RUN_AS_NODE=1" && "${node}" "${script}"`;
  }
  return `ELECTRON_RUN_AS_NODE=1 ${quotePosixShellArg(input.nodeExecutable)} ${quotePosixShellArg(input.scriptPath)}`;
}

const isSymlink = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readLink(filePath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const readOptionalString = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readFileString(filePath).pipe(
    Effect.map((text): string | undefined => text),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );

const statOptionalMtimeMs = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.stat(filePath).pipe(
    Effect.map((info) => info.mtime.valueOrUndefined?.getTime()),
    Effect.orElseSucceed(() => undefined),
  );

const writeSecretFileAtomically = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  contents: string,
  platform: NodeJS.Platform,
) {
  yield* writeFileStringAtomically({ filePath, contents });
  if (platform !== "win32") {
    yield* fs.chmod(filePath, 0o600).pipe(Effect.ignore);
  }
});

/**
 * Mirrors OAuth credential files from the main Antigravity instance profile into the isolated
 * Coordinator sub-profile without modifying the main profile or creating shared file locks.
 */
export const syncAntigravityCoordinatorCredentials = Effect.fn(
  "syncAntigravityCoordinatorCredentials",
)(function* (input: {
  readonly mainProfileDirectory: string;
  readonly coordinatorProfileDirectory: string;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const mainAcpDir = path.join(input.mainProfileDirectory, "antigravity-acp");
  const coordAcpDir = path.join(input.coordinatorProfileDirectory, "antigravity-acp");

  yield* fs.makeDirectory(coordAcpDir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);

  for (const fileName of ANTIGRAVITY_OAUTH_TOKEN_FILES) {
    const sourcePath = path.join(mainAcpDir, fileName);
    const targetPath = path.join(coordAcpDir, fileName);
    yield* Effect.gen(function* () {
      const sourceText = yield* readOptionalString(fs, sourcePath);
      if (sourceText === undefined) {
        yield* fs.remove(targetPath, { force: true }).pipe(Effect.ignore);
        return;
      }
      const targetText = yield* readOptionalString(fs, targetPath);
      if (targetText === sourceText) return;
      if (targetText !== undefined) {
        const sourceRefresh = extractOAuthRefreshToken(sourceText);
        const targetRefresh = extractOAuthRefreshToken(targetText);
        if (sourceRefresh !== undefined && sourceRefresh === targetRefresh) {
          const [sourceMtime, targetMtime] = yield* Effect.all([
            statOptionalMtimeMs(fs, sourcePath),
            statOptionalMtimeMs(fs, targetPath),
          ]);
          // Keep a fresher access-token rotation from the Coordinator for the same account.
          if (sourceMtime !== undefined && targetMtime !== undefined && targetMtime > sourceMtime) {
            return;
          }
        }
      }
      yield* writeSecretFileAtomically(fs, targetPath, sourceText, platform);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not sync Antigravity Coordinator credential file.", {
          fileName,
          error,
        }),
      ),
    );
  }

  for (const fileName of ANTIGRAVITY_OAUTH_MARKER_FILES) {
    const sourcePath = path.join(mainAcpDir, fileName);
    const targetPath = path.join(coordAcpDir, fileName);
    yield* Effect.gen(function* () {
      const sourceText = yield* readOptionalString(fs, sourcePath);
      if (sourceText === undefined) {
        yield* fs.remove(targetPath, { force: true }).pipe(Effect.ignore);
        return;
      }
      const targetText = yield* readOptionalString(fs, targetPath);
      if (targetText === sourceText) return;
      yield* writeSecretFileAtomically(fs, targetPath, sourceText, platform);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not sync Antigravity Coordinator credential marker.", {
          fileName,
          error,
        }),
      ),
    );
  }
});

/** Removes synced OAuth token copies from the Coordinator sub-profile on instance sign-out. */
export const clearAntigravityCoordinatorCredentials = Effect.fn(
  "clearAntigravityCoordinatorCredentials",
)(function* (
  coordinatorProfileDirectory: string,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const coordAcpDir = path.join(coordinatorProfileDirectory, "antigravity-acp");
  for (const fileName of [...ANTIGRAVITY_OAUTH_TOKEN_FILES, ...ANTIGRAVITY_OAUTH_MARKER_FILES]) {
    yield* fs.remove(path.join(coordAcpDir, fileName), { force: true }).pipe(Effect.ignore);
  }
});

/** Mirrors a profile-customized mcp_config.json (when not already linked from ~/.gemini) into the Coordinator sub-profile. */
const syncAntigravityCoordinatorMcpConfig = Effect.fn("syncAntigravityCoordinatorMcpConfig")(
  function* (input: {
    readonly mainProfileDirectory: string;
    readonly coordinatorProfileDirectory: string;
  }): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mainMcpPath = path.join(input.mainProfileDirectory, "config", "mcp_config.json");
    const coordMcpPath = path.join(input.coordinatorProfileDirectory, "config", "mcp_config.json");
    yield* Effect.gen(function* () {
      if (yield* isSymlink(fs, mainMcpPath)) return;
      const mainContents = yield* readOptionalString(fs, mainMcpPath);
      if (mainContents === undefined || mainContents.trim().length === 0) return;
      if (yield* isSymlink(fs, coordMcpPath)) {
        const linkedContents = yield* readOptionalString(fs, coordMcpPath);
        if (linkedContents === mainContents) return;
        yield* fs.remove(coordMcpPath, { force: true });
      }
      const current = yield* readOptionalString(fs, coordMcpPath);
      if (current === mainContents) return;
      yield* writeFileStringAtomically({ filePath: coordMcpPath, contents: mainContents });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not sync Antigravity Coordinator MCP configuration.", { error }),
      ),
    );
  },
);

export const prepareAntigravityCoordinatorProfile = Effect.fn(
  "prepareAntigravityCoordinatorProfile",
)(function* (input: {
  readonly mainProfileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
}): Effect.fn.Return<
  AntigravityProfile,
  AcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const coordinatorProfileDirectory = resolveAntigravityCoordinatorProfileDirectory(
    input.mainProfileDirectory,
    path,
  );
  const nodeExecutable =
    input.runtimeExecutablePath ??
    (yield* resolveNodeExecutable("Antigravity sign-in", input.baseEnv).pipe(
      Effect.mapError(
        (cause) =>
          new AcpErrors.AcpTransportError({
            detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
            cause,
          }),
      ),
    ));

  const profile = yield* prepareAntigravityProfile({
    profileDirectory: coordinatorProfileDirectory,
    ...(input.baseEnv === undefined ? {} : { baseEnv: input.baseEnv }),
    runtimeExecutablePath: nodeExecutable,
    platform,
    ...(input.auth === undefined ? {} : { auth: input.auth }),
    ...(input.userHome === undefined ? {} : { userHome: input.userHome }),
  });

  yield* syncAntigravityCoordinatorCredentials({
    mainProfileDirectory: input.mainProfileDirectory,
    coordinatorProfileDirectory: profile.geminiHome,
    platform,
  });

  yield* syncAntigravityCoordinatorMcpConfig({
    mainProfileDirectory: input.mainProfileDirectory,
    coordinatorProfileDirectory: profile.geminiHome,
  });

  const configDirectory = path.join(profile.geminiHome, "config");
  const scriptPath = path.join(configDirectory, ANTIGRAVITY_COORDINATOR_HOOK_FILENAME);
  const hooksPath = path.join(configDirectory, "hooks.json");
  const scriptContents = renderAntigravityCoordinatorHookScript();
  const hookCommand = formatAntigravityCoordinatorHookCommand({
    nodeExecutable,
    scriptPath,
    platform,
  });
  const hooksContents = buildAntigravityCoordinatorHooksJson(hookCommand);

  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(configDirectory, { recursive: true });
    const existingScript = yield* readOptionalString(fs, scriptPath);
    if (existingScript !== scriptContents) {
      yield* writeFileStringAtomically({ filePath: scriptPath, contents: scriptContents });
    }
    const existingHooks = yield* readOptionalString(fs, hooksPath);
    if (existingHooks !== hooksContents) {
      yield* writeFileStringAtomically({ filePath: hooksPath, contents: hooksContents });
    }
  }).pipe(
    Effect.mapError(
      (cause) =>
        new AcpErrors.AcpTransportError({
          detail: "The Antigravity Coordinator read-only hook could not be installed.",
          cause,
        }),
    ),
  );

  return profile;
});
