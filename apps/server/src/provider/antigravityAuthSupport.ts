// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import type { AntigravityAuthMethod, ProviderInstanceId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "./Drivers/AntigravitySkills.ts";

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";
export const ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE =
  "Sign in to Antigravity in Settings before you continue.";

const maxAuthorizationUrlLength = 16_384;
const maxBrowserHelperLineLength =
  Math.max(ANTIGRAVITY_AUTH_BROWSER_MARKER.length, ANTIGRAVITY_AUTH_STDOUT_PREFIX.length) +
  maxAuthorizationUrlLength +
  2;
const maxStdoutLineBytes = 16 * 1024 * 1024;
const authPrefixBytes = new TextEncoder().encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
const decodeUrl = Schema.decodeUnknownEffect(Schema.URLFromString);
const decodeBrowserHelperUrl = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const ProfileSettingsFile = Schema.Struct({
  auth: Schema.Struct({ type: Schema.String }),
  gcp: Schema.optional(
    Schema.Struct({
      project: Schema.optional(Schema.String),
      location: Schema.optional(Schema.String),
    }),
  ),
});
const encodeProfileSettings = Schema.encodeSync(Schema.fromJsonString(ProfileSettingsFile));
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

// Python splits BROWSER on path separators before parsing quotes. Exit 0 on EPIPE to prevent browser fallback after cancellation.
const browserHelperSource =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;
const browserPreflightUrl = "https://example.invalid/t3-antigravity-browser-preflight";

const removedEnvironmentKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  // An inherited pipe whose owner exited makes Electron-as-Node print Crashpad errors to stderr.
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export interface AntigravityProfile {
  readonly platform: NodeJS.Platform;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly tokenPath: string;
  readonly browserCommand: string;
  readonly caBundlePath?: string;
}

export interface AntigravityAuthConfig {
  readonly authMethod: AntigravityAuthMethod;
  readonly apiKey: string;
  readonly gcpProject: string;
  readonly gcpLocation: string;
}

const ANTIGRAVITY_PERSONAL_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

export function antigravityAuthUsesBrowser(authMethod: AntigravityAuthMethod): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

export function antigravityAuthLabel(authMethod: AntigravityAuthMethod): string {
  switch (authMethod) {
    case "oauth-personal":
      return "Google account";
    case "oauth-business":
      return "Gemini Enterprise";
    case "gemini-api-key":
      return "Gemini API key";
    case "agent-platform":
      return "Agent Platform";
  }
}

export function antigravityAuthConfigIssue(auth: AntigravityAuthConfig): string | null {
  switch (auth.authMethod) {
    case "oauth-personal":
      return null;
    case "oauth-business":
      return auth.gcpProject && auth.gcpLocation
        ? null
        : "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.";
    case "gemini-api-key":
      return auth.apiKey ? null : "Enter a Gemini API key in the Antigravity provider settings.";
    case "agent-platform":
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : "Agent Platform needs an API key, or a GCP project and location, in the Antigravity provider settings.";
  }
}

/**
 * `auth.type` names the selected method so a native logout clears only that method's credentials
 * instead of every stored token. Never holds a credential.
 */
function antigravityProfileSettings(auth: AntigravityAuthConfig): string {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  return `${encodeProfileSettings({
    auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  })}\n`;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

function authSupportError(detail: string) {
  return new AcpErrors.AcpTransportError({ detail, cause: undefined });
}

// The 1.5 CLI answers `authenticate` with this internal error when it has no sign-in and no display.
const NATIVE_CLI_NO_BROWSER_PREFIX = "No browser is available here";

export function isAntigravitySignInRequiredError(error: unknown): boolean {
  return (
    (isAcpRequestError(error) &&
      (error.code === -32000 ||
        (error.code === -32603 && error.errorMessage.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX)))) ||
    (isAcpTransportError(error) && error.detail === ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)
  );
}

export interface AntigravityInstanceDirectories {
  readonly profile: string;
  /** Per-process temp folders from earlier releases; the driver only sweeps leftovers here. */
  readonly runtimeTemp: string;
}

/** Hashes the instance ID so case-only differences stay separate on case-insensitive filesystems. */
export const resolveAntigravityInstanceDirectories = Effect.fn(
  "resolveAntigravityInstanceDirectories",
)(function* (stateDir: string, instanceId: ProviderInstanceId) {
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const key = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(instanceId)));
  return {
    profile: path.join(stateDir, "providers", "antigravity", key),
    runtimeTemp: path.join(stateDir, "antigravity-tmp", key.slice(0, 12)),
  } satisfies AntigravityInstanceDirectories;
});

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function antigravityEnvironment(
  profile: AntigravityProfile,
  baseEnv: NodeJS.ProcessEnv,
  auth: AntigravityAuthConfig,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // Windows treats environment keys as case-insensitive. Remove aliases too.
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  // Put the GCP pair in settings.json because GOOGLE_API_KEY takes precedence in the environment.
  const credential =
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? { GEMINI_API_KEY: auth.apiKey }
      : auth.authMethod === "agent-platform" && auth.apiKey
        ? { GOOGLE_API_KEY: auth.apiKey }
        : {};
  return {
    ...environment,
    ...credential,
    ...(profile.caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: profile.caBundlePath }
      : {}),
    // The 1.5 CLI ignores AGY_ACP_FORCE_FILE_STORAGE and keeps Google sign-ins in one OS keyring
    // entry for every profile, unless it believes it runs over SSH. Sign-in then uses `--login`.
    ...(auth.authMethod === "oauth-personal"
      ? { SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0" }
      : {}),
    GEMINI_HOME: profile.geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: profile.browserCommand,
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
  };
}

/** Bundled Python may look for certificates at paths absent on this Linux distribution. */
export const resolveAntigravityCaBundle = Effect.fn("resolveAntigravityCaBundle")(function* (
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
) {
  if (platform !== "linux") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Relative paths would resolve differently when the agent runs in the project directory.
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (
      candidate &&
      path.isAbsolute(candidate) &&
      (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return candidate;
    }
  }
  return undefined;
});

/** `agy usage` ignores GEMINI_HOME and reads its sign-in under `$HOME/.gemini`, so it runs with a private home. */
export function antigravityUsageEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  home: string,
  caBundlePath: string | undefined,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  return {
    ...environment,
    ...(caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: caBundlePath }
      : {}),
    HOME: home,
    USERPROFILE: home,
    // Keeps the CLI on the copied token file instead of the keyring entry every profile shares.
    SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

class AntigravitySkillLinkError extends Schema.TaggedError<AntigravitySkillLinkError>()(
  "AntigravitySkillLinkError",
  { link: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not link Antigravity user configuration at ${this.link}.`;
  }
}

const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "mcp_config.json"],
] as const;

const ProfileSkillsConfigPath = Schema.Struct({
  path: Schema.String,
});
const ProfileSkillsConfigJson = Schema.fromJsonString(
  Schema.Struct({
    inherits: Schema.optional(Schema.Array(ProfileSkillsConfigPath)),
    entries: Schema.optional(Schema.Array(ProfileSkillsConfigPath)),
  }),
);
const encodeProfileSkillsConfig = Schema.encodeSync(ProfileSkillsConfigJson);
const SkillsConfigStateJson = Schema.fromJsonString(
  Schema.Struct({
    current: Schema.optional(Schema.String),
    pending: Schema.optional(Schema.String),
  }),
);
const decodeSkillsConfigState = Schema.decodeUnknownOption(SkillsConfigStateJson);
const encodeSkillsConfigState = Schema.encodeSync(SkillsConfigStateJson);
const PROFILE_SKILLS_CONFIG_KEY = "config/skills.json";
const PROFILE_SKILLS_STATE_FILE = ".t3-skills-config.json";
const profileConfigLock = Semaphore.makeUnsafe(1);

type PathLinkState = "symlink" | "dir" | "other" | "missing";

/** Distinguishes symlinks/junctions from missing or regular paths; propagates permission/IO errors. */
const linkState = (target: string) =>
  Effect.tryPromise({
    try: async (): Promise<PathLinkState> => {
      try {
        const info = await NodeFSP.lstat(target);
        if (info.isSymbolicLink()) return "symlink";
        return info.isDirectory() ? "dir" : "other";
      } catch (cause) {
        if (
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          cause.code === "ENOENT"
        ) {
          return "missing";
        }
        throw cause;
      }
    },
    catch: (cause) => new AntigravitySkillLinkError({ link: target, cause }),
  });

const readFileIfExists = (fs: FileSystem.FileSystem, file: string) =>
  fs.readFileString(file).pipe(
    Effect.map((value): string | undefined => value),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );

const statTypeIfExists = (fs: FileSystem.FileSystem, target: string) =>
  fs.stat(target).pipe(
    Effect.map((info): FileSystem.File.Type | undefined => info.type),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );

/** Returns true only when profileDirectory/subdir is missing or a confirmed non-symlink directory. */
const isPrivateProfileSubdir = Effect.fn("isPrivateProfileSubdir")(function* (input: {
  readonly profileDirectory: string;
  readonly subdir: string;
}): Effect.fn.Return<boolean, never, Path.Path> {
  const path = yield* Path.Path;
  return yield* linkState(path.join(input.profileDirectory, input.subdir)).pipe(
    Effect.map((state) => state === "missing" || state === "dir"),
    Effect.orElseSucceed(() => false),
  );
});

/** Private GEMINI_HOME isolates credentials and hooks; link global rules, MCP servers, and fallback skill links from ~/.gemini. */
const linkAntigravityUserConfig = Effect.fn("linkAntigravityUserConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
  readonly linkLegacySkills: boolean;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userGemini = path.join(input.userHome, ".gemini");
  const links = antigravityUserSkillDirectories(path, input.profileDirectory);
  const targets = antigravityUserSkillDirectories(path, userGemini);
  const directoryType = input.platform === "win32" ? "junction" : "dir";
  const legacySkillLinks: Array<readonly [string, string, "dir" | "junction" | "file"]> = [];
  if (input.linkLegacySkills) {
    if (
      yield* isPrivateProfileSubdir({
        profileDirectory: input.profileDirectory,
        subdir: "config",
      })
    ) {
      legacySkillLinks.push([links[0], targets[0], directoryType]);
      if (input.platform !== "win32") {
        legacySkillLinks.push([
          path.join(input.profileDirectory, "config", "skills.json"),
          path.join(userGemini, "config", "skills.json"),
          "file",
        ]);
      }
    }
    if (
      yield* isPrivateProfileSubdir({
        profileDirectory: input.profileDirectory,
        subdir: "antigravity-cli",
      })
    ) {
      legacySkillLinks.push([links[1], targets[1], directoryType]);
    }
  }
  for (const [link, target, type] of [
    ...legacySkillLinks,
    // File symlinks need elevation or Developer Mode on Windows, so config files are copied there.
    ...(input.platform === "win32"
      ? []
      : antigravityUserConfigFiles.map(
          (segments) =>
            [
              path.join(input.profileDirectory, ...segments),
              path.join(userGemini, ...segments),
              "file",
            ] as const,
        )),
  ] as const) {
    yield* Effect.gen(function* () {
      // The harness creates these folders itself, and mkdir fails on a dangling link.
      if (!(yield* fs.exists(target))) {
        const linked = yield* fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (linked) yield* fs.remove(link);
        return;
      }
      const existing = yield* fs.readLink(link).pipe(
        Effect.map((value): string | undefined => path.resolve(path.dirname(link), value)),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        // An empty folder or file is the harness's placeholder from a launch without the link
        // (the CLI writes a 0-byte mcp_config.json). rmdir refuses a non-empty folder.
        Effect.catch((error) =>
          Effect.tryPromise({
            try: async () => {
              const info = await NodeFSP.lstat(link);
              if (info.isFile() && info.size === 0) return NodeFSP.unlink(link);
              return NodeFSP.rmdir(link);
            },
            catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
          }).pipe(
            Effect.as(undefined),
            Effect.mapError(() => error),
          ),
        ),
      );
      if (existing === target) return;
      if (existing !== undefined) {
        yield* fs.remove(link);
      }
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(target, link, type),
        catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Antigravity user configuration is not linked into the profile.", {
          link,
          target,
          error,
        }),
      ),
    );
  }
});

const RuleCopiesJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeRuleCopies = Schema.decodeUnknownOption(RuleCopiesJson);
const encodeRuleCopies = Schema.encodeSync(RuleCopiesJson);

type SkillsConfigSyncResult = "synced" | "kept" | "fallback";

/**
 * Reference ~/.gemini skill directories and skills.json from the profile's config/skills.json
 * instead of symlinking <profile>/config/skills. agy prints each skill's configured path into its
 * prompt skill-list budget, so short absolute ~/.gemini paths avoid premature skill eviction.
 */
const syncAntigravityUserSkillsConfig = Effect.fn("syncAntigravityUserSkillsConfig")(
  function* (input: {
    readonly profileDirectory: string;
    readonly userHome: string;
    readonly platform: NodeJS.Platform;
  }): Effect.fn.Return<SkillsConfigSyncResult, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userGemini = path.resolve(input.userHome, ".gemini");
    const userSkillDirs = antigravityUserSkillDirectories(path, userGemini);
    const profileSkillDirs = antigravityUserSkillDirectories(path, input.profileDirectory);
    const userSkillsJson = path.join(userGemini, "config", "skills.json");
    const profileSkillsJson = path.join(input.profileDirectory, "config", "skills.json");
    const statePath = path.join(input.profileDirectory, PROFILE_SKILLS_STATE_FILE);
    const legacyRuleCopiesPath = path.join(input.profileDirectory, ".t3-rule-copies.json");

    const hasLiveSkillsConfig = () =>
      linkState(profileSkillsJson).pipe(
        Effect.flatMap((state) =>
          state !== "other"
            ? Effect.succeed(false)
            : fs.stat(profileSkillsJson).pipe(
                Effect.map((info) => info.type === "File" && info.size > 0n),
                Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
                Effect.orElseSucceed(() => true),
              ),
        ),
        Effect.orElseSucceed(() => true),
      );

    return yield* Effect.gen(function* () {
      if (
        !(yield* isPrivateProfileSubdir({
          profileDirectory: input.profileDirectory,
          subdir: "config",
        }))
      ) {
        return "fallback" as const;
      }
      if ((yield* linkState(statePath)) === "symlink") {
        return (yield* hasLiveSkillsConfig()) ? ("kept" as const) : ("fallback" as const);
      }

      const stateText = yield* readFileIfExists(fs, statePath);
      const state: { current?: string | undefined; pending?: string | undefined } = {
        ...Option.getOrElse(decodeSkillsConfigState(stateText), () => ({})),
      };
      const writeState = (next: { current?: string | undefined; pending?: string | undefined }) =>
        writeFileStringAtomically({
          filePath: statePath,
          contents: encodeSkillsConfigState({
            ...(next.current !== undefined ? { current: next.current } : {}),
            ...(next.pending !== undefined ? { pending: next.pending } : {}),
          }),
        });
      const clearState = () =>
        state.current === undefined && state.pending === undefined
          ? Effect.void
          : writeState({}).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Antigravity skills config state could not be written.", {
                  error,
                }),
              ),
            );

      const entries: Array<{ readonly path: string }> = [];
      for (const dir of userSkillDirs) {
        if ((yield* statTypeIfExists(fs, dir)) === "Directory") {
          entries.push({ path: dir });
        }
      }
      const hasUserSkillsJson = (yield* statTypeIfExists(fs, userSkillsJson)) === "File";
      const desired =
        entries.length === 0 && !hasUserSkillsJson
          ? undefined
          : `${encodeProfileSkillsConfig({
              ...(hasUserSkillsJson ? { inherits: [{ path: userSkillsJson }] } : {}),
              ...(entries.length > 0 ? { entries } : {}),
            })}\n`;

      // POSIX legacy profiles symlinked config/skills.json; Windows used copies, so a Windows file
      // symlink is user-created and must stay untouched.
      const profileLinkState = yield* linkState(profileSkillsJson);
      if (profileLinkState === "symlink" && input.platform === "win32") {
        yield* clearState();
        return "fallback" as const;
      }
      const hasLegacyLink = profileLinkState === "symlink";
      let current: string | undefined;
      if (!hasLegacyLink) {
        const existingType = yield* statTypeIfExists(fs, profileSkillsJson);
        if (existingType !== undefined && existingType !== "File") {
          yield* clearState();
          return "fallback" as const;
        }
        if (existingType === "File") {
          current = yield* fs.readFileString(profileSkillsJson);
          let isTracked = current === "" || current === state.current || current === state.pending;
          if (!isTracked && (yield* linkState(legacyRuleCopiesPath)) !== "symlink") {
            const legacyText = yield* readFileIfExists(fs, legacyRuleCopiesPath);
            const legacyCopies = Option.getOrUndefined(decodeRuleCopies(legacyText));
            isTracked =
              current === legacyCopies?.[PROFILE_SKILLS_CONFIG_KEY] ||
              current === legacyCopies?.[`${PROFILE_SKILLS_CONFIG_KEY}:pending`];
          }
          if (!isTracked) {
            yield* Effect.logDebug("Preserving profile-owned Antigravity config/skills.json.", {
              profileSkillsJson,
            });
            yield* clearState();
            return "fallback" as const;
          }
        }
      }

      if (desired === undefined) {
        if (hasLegacyLink || (current !== undefined && current !== "")) {
          yield* fs.remove(profileSkillsJson);
        }
        yield* clearState();
      } else {
        // Two-phase atomic publish: keep the live version in `current` while staging `pending`
        // so interruptions before or after rename stay T3-managed even across repeated retries.
        const needsFilePublish = hasLegacyLink || current !== desired;
        if (needsFilePublish) {
          const nextCurrent = current !== undefined && current !== "" ? current : state.current;
          if (state.current !== nextCurrent || state.pending !== desired) {
            state.current = nextCurrent;
            state.pending = desired;
            yield* writeState(state);
          }
          // writeFileStringAtomically follows symlinks, so remove a legacy link before writing.
          if (hasLegacyLink) {
            yield* fs.remove(profileSkillsJson);
          }
          yield* writeFileStringAtomically({
            filePath: profileSkillsJson,
            contents: desired,
          });
        }
        if (state.current !== desired || state.pending !== undefined) {
          yield* writeState({ current: desired }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Antigravity skills config state could not be written.", { error }),
            ),
          );
        }
      }

      // Remove legacy skill-directory symlinks/junctions; real profile-local directories stay untouched.
      for (const [subdir, link] of [
        ["config", profileSkillDirs[0]],
        ["antigravity-cli", profileSkillDirs[1]],
      ] as const) {
        if (
          !(yield* isPrivateProfileSubdir({
            profileDirectory: input.profileDirectory,
            subdir,
          }))
        ) {
          continue;
        }
        if (
          (yield* linkState(link).pipe(Effect.orElseSucceed(() => "other" as const))) === "symlink"
        ) {
          yield* fs.remove(link).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not remove legacy Antigravity skill directory link.", {
                link,
                error,
              }),
            ),
          );
        }
      }

      return "synced" as const;
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          // If a live non-empty config/skills.json already exists on disk, keep it active instead
          // of recreating legacy skill-directory links alongside it (which reintroduces long paths).
          const keepExisting = yield* hasLiveSkillsConfig();
          yield* Effect.logWarning(
            "Antigravity user skills config could not be synced into the profile.",
            {
              profileSkillsJson,
              userSkillsJson,
              error,
            },
          );
          return keepExisting ? ("kept" as const) : ("fallback" as const);
        }),
      ),
    );
  },
);

/** Copies rule/MCP files (and fallback skills.json) on Windows where file symlinks require elevation; keeps profile-owned files untouched. */
const copyAntigravityUserConfigFiles = Effect.fn("copyAntigravityUserConfigFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly userHome: string;
    readonly skillsConfigMode: "clear" | "keep" | "copy";
  }): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(input.profileDirectory, ".t3-rule-copies.json");
    const manifestLinkState = yield* linkState(manifestPath).pipe(
      Effect.orElseSucceed(() => "symlink" as const),
    );
    if (manifestLinkState === "symlink") {
      yield* Effect.logWarning(
        "Antigravity rule copy record is a symlink or unreadable; skipping copy.",
        { manifestPath },
      );
      return;
    }
    const manifestResult = yield* Effect.result(readFileIfExists(fs, manifestPath));
    if (manifestResult._tag === "Failure") {
      yield* Effect.logWarning("Antigravity rule copy record could not be read.", {
        manifestPath,
        error: manifestResult.failure,
      });
      return;
    }
    const readOptional = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed((): string | undefined => undefined));
    const manifestText = manifestResult.success;
    let lastManifestText = manifestText;
    const copies: Record<string, string> = {
      ...Option.getOrElse(decodeRuleCopies(manifestText), () => ({})),
    };
    if (input.skillsConfigMode === "clear") {
      delete copies[PROFILE_SKILLS_CONFIG_KEY];
      delete copies[`${PROFILE_SKILLS_CONFIG_KEY}:pending`];
    }
    const configFiles =
      input.skillsConfigMode === "copy"
        ? ([...antigravityUserConfigFiles, ["config", "skills.json"]] as const)
        : antigravityUserConfigFiles;
    for (const segments of configFiles) {
      const key = segments.join("/");
      const pendingKey = `${key}:pending`;
      const link = path.join(input.profileDirectory, ...segments);
      const target = path.join(input.userHome, ".gemini", ...segments);
      yield* Effect.gen(function* () {
        if (
          key === PROFILE_SKILLS_CONFIG_KEY &&
          (!(yield* isPrivateProfileSubdir({
            profileDirectory: input.profileDirectory,
            subdir: "config",
          })) ||
            (yield* linkState(link)) === "symlink")
        ) {
          return;
        }
        const current =
          key === PROFILE_SKILLS_CONFIG_KEY
            ? yield* readFileIfExists(fs, link)
            : yield* readOptional(link);
        const isTracked =
          current === undefined ||
          current === "" ||
          (key !== PROFILE_SKILLS_CONFIG_KEY &&
            (current === copies[key] || current === copies[pendingKey]));
        if (!isTracked) {
          delete copies[key];
          delete copies[pendingKey];
          return;
        }
        const source = yield* readOptional(target);
        if (source === undefined) {
          if (current !== undefined) yield* fs.remove(link);
          delete copies[key];
          delete copies[pendingKey];
          return;
        }
        if (current !== source) {
          // Two-phase atomic publish: stage `:pending` while keeping the live version in `copies[key]`
          // so crashes or rename failures between manifest and file writes never strand ownership.
          const stagedCopies: Record<string, string> = { ...copies, [pendingKey]: source };
          if (current !== undefined && current === copies[pendingKey]) {
            stagedCopies[key] = current;
          }
          const stagedText = encodeRuleCopies(stagedCopies);
          if (stagedText !== lastManifestText) {
            yield* writeFileStringAtomically({ filePath: manifestPath, contents: stagedText });
            lastManifestText = stagedText;
          }
          yield* writeFileStringAtomically({ filePath: link, contents: source });
        }
        copies[key] = source;
        delete copies[pendingKey];
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity user configuration is not copied into the profile.", {
            link,
            target,
            error,
          }),
        ),
      );
    }
    const encodedCopies = encodeRuleCopies(copies);
    if (encodedCopies !== lastManifestText) {
      yield* writeFileStringAtomically({
        filePath: manifestPath,
        contents: encodedCopies,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity rule copy record could not be written.", { error }),
        ),
      );
    }
  },
);

export const prepareAntigravityProfile = Effect.fn("prepareAntigravityProfile")(function* (input: {
  readonly profileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
}) {
  const auth = input.auth ?? ANTIGRAVITY_PERSONAL_AUTH;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome =
    input.userHome ??
    resolveAntigravityUserHome(
      platform,
      input.baseEnv ?? process.env,
      yield* HostProcess.HomeDirectory,
    );
  const runtimeExecutablePath =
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
  const helperExecutable =
    platform === "win32" ? runtimeExecutablePath.replaceAll("\\", "/") : runtimeExecutablePath;
  const browserArguments = [helperExecutable, "-e", browserHelperSource, "--", "%s"];
  const browserCommand = browserArguments.map(quoteBrowserArgument).join(" ");
  if (
    browserCommand.includes(platform === "win32" ? ";" : ":") ||
    helperExecutable.includes("\r") ||
    helperExecutable.includes("\n") ||
    helperExecutable.includes("\0") ||
    helperExecutable.includes("%s")
  ) {
    return yield* authSupportError(
      "The T3 runtime path cannot be used to suppress Antigravity browser launches.",
    );
  }

  const geminiHome = path.resolve(input.profileDirectory);
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.baseEnv ?? process.env);
  const profile: AntigravityProfile = {
    platform,
    geminiHome,
    acpDirectory,
    tokenPath: path.join(acpDirectory, "acp_token.json"),
    browserCommand,
    ...(caBundlePath === undefined ? {} : { caBundlePath }),
  };
  const environment = antigravityEnvironment(profile, input.baseEnv ?? process.env, auth);
  yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(helperExecutable, ["-e", browserHelperSource, "--", browserPreflightUrl], {
        env: environment,
        extendEnv: false,
        shell: false,
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 4_096 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 4_096 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (
      Number(exitCode) !== 0 ||
      stdout.bytes !== 0 ||
      stdout.truncated ||
      stderr.truncated ||
      stderr.text !== `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"${browserPreflightUrl}"\n`
    ) {
      return yield* authSupportError("Antigravity browser suppression could not be verified.");
    }
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(authSupportError("Antigravity browser suppression verification timed out.")),
    }),
    Effect.mapError((error) =>
      error._tag === "AcpTransportError"
        ? error
        : authSupportError("Antigravity browser suppression could not be verified."),
    ),
  );

  for (const directory of [geminiHome, acpDirectory]) {
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(() =>
          authSupportError("The Antigravity profile directory could not be created."),
        ),
      );
    if (platform !== "win32") {
      yield* fs
        .chmod(directory, 0o700)
        .pipe(
          Effect.mapError(() =>
            authSupportError("The Antigravity profile directory permissions could not be set."),
          ),
        );
    }
  }
  yield* fs
    .writeFileString(path.join(acpDirectory, "settings.json"), antigravityProfileSettings(auth))
    .pipe(
      Effect.mapError(() =>
        authSupportError("The Antigravity profile settings could not be written."),
      ),
    );
  yield* profileConfigLock.withPermits(1)(
    Effect.gen(function* () {
      const skillsSyncResult = yield* syncAntigravityUserSkillsConfig({
        profileDirectory: geminiHome,
        userHome,
        platform,
      });
      yield* linkAntigravityUserConfig({
        profileDirectory: geminiHome,
        userHome,
        platform,
        linkLegacySkills: skillsSyncResult === "fallback",
      });
      if (platform === "win32") {
        yield* copyAntigravityUserConfigFiles({
          profileDirectory: geminiHome,
          userHome,
          skillsConfigMode:
            skillsSyncResult === "synced" ? "clear" : skillsSyncResult === "kept" ? "keep" : "copy",
        });
      }
    }),
  );
  return profile;
});

export function buildAntigravityAcpSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: input.installation.executablePath,
    args: [
      "acp",
      "--gemini-dir",
      input.profile.geminiHome,
      "--app-data-dir",
      // The CLI joins this beneath gemini-dir, including when the value is absolute.
      "antigravity-acp",
    ],
    cwd: input.cwd,
    env: antigravityEnvironment(
      input.profile,
      input.baseEnv ?? process.env,
      input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,
    ),
    extendEnv: false,
  };
}

/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

export const parseAntigravityAuthorizationUrl = Effect.fn("parseAntigravityAuthorizationUrl")(
  function* (
    authorizationUrl: string,
    kind: "loopback" | "code" = "loopback",
  ): Effect.fn.Return<AntigravityAuthorizationUrl, AcpErrors.AcpError> {
    const invalidUrl = () =>
      authSupportError("Antigravity returned an invalid Google sign-in URL.");
    if (authorizationUrl.length > maxAuthorizationUrlLength || /\s/.test(authorizationUrl)) {
      return yield* invalidUrl();
    }
    const url = yield* decodeUrl(authorizationUrl).pipe(Effect.mapError(invalidUrl));
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (
      url.origin !== "https://accounts.google.com" ||
      url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.getAll("response_type").length !== 1 ||
      url.searchParams.get("response_type") !== "code" ||
      state === null ||
      state.length === 0 ||
      state.length > 512 ||
      /\s/.test(state) ||
      redirectUri === null ||
      (kind === "loopback"
        ? !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)
        : redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI)
    ) {
      return yield* invalidUrl();
    }
    if (kind === "code") return { authorizationUrl, redirectUri, state };
    const redirect = yield* decodeUrl(redirectUri).pipe(Effect.mapError(invalidUrl));
    if (Number(redirect.port) < 1_024) return yield* invalidUrl();
    return { authorizationUrl, redirectUri, state };
  },
);

/**
 * What `agy acp --login` reads after its link: the code the Antigravity page shows, or that page's
 * URL, which must answer this sign-in. Undefined for anything else, including any line break.
 */
export function antigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > maxAuthorizationUrlLength || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url === null ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined;
  }
  return value;
}

export function makeAntigravityStdoutTransform(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  const handleLine = Effect.fn("antigravityAuthSupport.handleStdoutLine")(function* (
    line: Uint8Array,
  ) {
    if (!authPrefixBytes.every((byte, index) => line[index] === byte)) return [line];
    const message = new TextDecoder().decode(line).replace(/\r?\n$/, "");
    const request = yield* parseAntigravityAuthorizationUrl(
      message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length),
    );
    if (!input.onAuthorizationUrl) {
      return yield* authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE);
    }
    yield* input.onAuthorizationUrl(request.authorizationUrl);
    return [];
  });

  return (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ): Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpErrors.AcpError> =>
    Stream.suspend(() => {
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const finishLine = () => {
        const line = Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        return line;
      };
      return stdout.pipe(
        Stream.mapEffect(
          Effect.fn("antigravityAuthSupport.splitStdoutLines")(function* (chunk: Uint8Array) {
            const lines: Uint8Array[] = [];
            let offset = 0;
            while (offset < chunk.byteLength) {
              const newline = chunk.indexOf(10, offset);
              const end = newline === -1 ? chunk.byteLength : newline + 1;
              const part = chunk.subarray(offset, end);
              if (pendingBytes + part.byteLength > maxStdoutLineBytes) {
                return yield* authSupportError(
                  "Antigravity sent a protocol line that is too large.",
                );
              }
              pending.push(part);
              pendingBytes += part.byteLength;
              if (newline !== -1) lines.push(finishLine());
              offset = end;
            }
            return lines;
          }),
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.concat(
          Stream.suspend(() => (pendingBytes > 0 ? Stream.succeed(finishLine()) : Stream.empty)),
        ),
        Stream.mapEffect(handleLine),
        Stream.flatMap(Stream.fromIterable),
      );
    });
}

export function makeAntigravityStderrHandler(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  let pending = "";
  // Untraced: this runs for every stderr line.
  const handleLine = Effect.fnUntraced(function* (line: string) {
    const message = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (message.length > maxBrowserHelperLineLength) return;
    const url = message.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
      ? Effect.succeed(message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length))
      : message.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)
        ? decodeBrowserHelperUrl(message.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
        : undefined;
    if (url === undefined) return;
    yield* url.pipe(
      Effect.flatMap(parseAntigravityAuthorizationUrl),
      Effect.matchEffect({
        onFailure: () => Effect.void,
        onSuccess: (request) =>
          input.onAuthorizationUrl
            ? input.onAuthorizationUrl(request.authorizationUrl)
            : Effect.fail(authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)),
      }),
    );
  });

  return Effect.fn("antigravityAuthSupport.handleStderr")(function* (text: string) {
    const lines = `${pending}${text}`.split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > maxBrowserHelperLineLength) pending = "";
    yield* Effect.forEach(lines, handleLine, { discard: true });
  });
}
