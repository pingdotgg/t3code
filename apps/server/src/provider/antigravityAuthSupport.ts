// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { linkPath } from "./Drivers/ClaudeAccountHome.ts";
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
const encodeCliToken = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      token: Schema.Struct({
        access_token: Schema.String,
        token_type: Schema.String,
        refresh_token: Schema.String,
        expiry: Schema.String,
      }),
      auth_method: Schema.String,
    }),
  ),
);
const decodeLegacyToken = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ refresh_token: Schema.optional(Schema.NonEmptyString) })),
);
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
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "TMPDIR",
  "TMP",
  "TEMP",
  // An inherited pipe whose owner exited makes Electron-as-Node print Crashpad errors to stderr.
  "CHROME_CRASHPAD_PIPE_NAME",
]);

// Otherwise the runtime keeps Google sign-ins in one OS keyring entry that every profile shares.
// Runtime 1.5.25 obeys only the second switch, and runtimes before 1.5 only the first.
const fileStorageEnvironment = {
  AGY_ACP_FORCE_FILE_STORAGE: "1",
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
} as const;

export interface AntigravityProfile {
  readonly platform: NodeJS.Platform;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly tempDirectory: string;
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

/**
 * Runtime 1.5.25 keeps every Google sign-in in `antigravity-oauth-token` and no longer reads the
 * per-method ACP file that earlier supported runtimes still write. The current name comes first.
 */
export function antigravityTokenFileNames(
  authMethod: AntigravityAuthMethod,
): readonly [current: string, legacy: string] {
  return [
    "antigravity-oauth-token",
    authMethod === "oauth-business" ? "acp_business_token.json" : "acp_token.json",
  ];
}

/**
 * The only token shape runtime 1.5.25 reads for a Google account. It is written already expired, so
 * the runtime refreshes it first.
 */
export function encodeAntigravityCliToken(refreshToken: string): string {
  return encodeCliToken({
    token: {
      access_token: "",
      token_type: "Bearer",
      refresh_token: refreshToken,
      expiry: "2000-01-01T00:00:00Z",
    },
    auth_method: "consumer",
  });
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
  /** Keep beside the profile: 120-character archive members under its longer name would exceed Windows' 260-character limit. */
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

/** Each native process keeps its GEMINI_HOME for life. Only the selector changes on publication. */
export const makeAntigravityLoginProfiles = Effect.fn("AntigravityAuth.makeLoginProfiles")(
  function* (
    base: string,
    instanceId: ProviderInstanceId,
    authMethod: AntigravityAuthMethod = "oauth-personal",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const generations = path.join(path.dirname(base), "sign-ins", path.basename(base));
    const selector = path.join(generations, "active-login");
    const decodeId = Schema.decodeUnknownEffect(Schema.String.check(Schema.isUUID(4)));
    const selectedId = yield* fs.readFileString(selector).pipe(
      Effect.flatMap(decodeId),
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    let active = selectedId ? path.join(generations, selectedId) : base;
    const acp = "antigravity-acp";
    const tokenFileNames = antigravityTokenFileNames(authMethod);
    const tokenFiles = (profile: string) =>
      tokenFileNames.map((name) => path.join(profile, acp, name));
    const setupError = (operation: string, detail: string) => (cause: unknown) =>
      new ProviderSetupError({ instanceId, operation, detail, cause });
    const logSetupError = (error: ProviderSetupError) =>
      Effect.logError(error.detail, { instanceId, cause: error.cause });
    const stage = Effect.fn("AntigravityAuth.stageProfile")(
      function* (flowId: string) {
        const id = yield* decodeId(flowId);
        const home = path.join(generations, id);
        let published = false;
        yield* fs.makeDirectory(generations, { recursive: true, mode: 0o700 });
        yield* Effect.acquireRelease(fs.makeDirectory(home, { mode: 0o700 }), () =>
          Effect.suspend(() =>
            published
              ? Effect.void
              : fs.remove(home, { recursive: true }).pipe(Effect.ignore({ log: true })),
          ),
        );
        const previous = active;
        yield* fs.makeDirectory(path.join(home, acp), { mode: 0o700 });
        for (const name of ["conversations", "brain"]) {
          const target = path.join(base, acp, name);
          yield* fs.makeDirectory(target, { recursive: true, mode: 0o700 });
          yield* linkPath(target, path.join(home, acp, name), platform, true);
        }
        for (const name of ["hooks.json", "mcp_config.json"]) {
          const source = path.join(previous, "config", name);
          if (yield* fs.exists(source)) {
            yield* fs.makeDirectory(path.join(home, "config"), { recursive: true, mode: 0o700 });
            const target = yield* fs.realPath(source);
            const profileLocal = yield* Effect.isFailure(fs.readLink(source));
            if (name === "mcp_config.json" && profileLocal) {
              // The native MCP setup preserves a profile-local file but replaces a stale link.
              yield* fs.copyFile(source, path.join(home, "config", name));
            } else {
              yield* linkPath(target, path.join(home, "config", name), platform, false);
            }
          }
        }
        // The first stored credential decides, so a fault on a file the runtime never writes cannot
        // discard a completed sign-in.
        const persist = Effect.gen(function* () {
          const stored = yield* Effect.findFirst(tokenFiles(home), (file) =>
            fs.stat(file).pipe(
              Effect.map((info) => info.type === "File" && info.size > 0n),
              Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
            ),
          );
          if (Option.isNone(stored)) {
            const found = yield* fs.readDirectory(path.join(home, acp));
            // Retrying cannot help: the runtime keeps sign-ins where this version does not look.
            return yield* setupError(
              "save",
              "Antigravity finished sign-in but did not save it where T3.CodeShip reads it. Update T3.CodeShip, then sign in again.",
            )(new Error(`Expected ${tokenFileNames.join(" or ")}, found ${found.join(", ")}`));
          }
          yield* writeFileStringAtomically({ filePath: selector, contents: id, mode: 0o600 });
          published = true;
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.catchTags({
            PlatformError: setupError(
              "save",
              "Could not save the Antigravity sign-in. Check free disk space and folder permissions, then try again.",
            ),
          }),
          Effect.tapError(logSetupError),
        );
        return {
          home,
          persist,
          activate: (retired: boolean) =>
            Effect.suspend(() => {
              active = home;
              return retired
                ? Effect.forEach(
                    tokenFiles(previous),
                    (file) => fs.remove(file, { force: true }).pipe(Effect.ignore({ log: true })),
                    { discard: true },
                  )
                : Effect.void;
            }),
        };
      },
      Effect.mapError(
        setupError("start", "Could not prepare a private Antigravity sign-in profile."),
      ),
      Effect.tapError(logSetupError),
    );
    return {
      get active() {
        return active;
      },
      stage,
      /** Native logout clears only the store it uses, and a later launch would restore the rest. */
      removeSignIn: Effect.suspend(() =>
        Effect.forEach(
          antigravityAuthUsesBrowser(authMethod) ? tokenFiles(active) : [],
          (file) => fs.remove(file, { force: true }),
          { discard: true },
        ),
      ).pipe(
        Effect.mapError(
          setupError("logout", "Could not remove the saved Antigravity sign-in. Sign out again."),
        ),
        Effect.tapError(logSetupError),
      ),
    };
  },
);

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// Allocate before spawning so the scope stops the child before removing its unpacked runtime.
// Windows may keep files open after a kill. The driver sweeps leftovers at startup.
export const acquireAntigravityRuntimeTemp = Effect.fn("AntigravityAuth.acquireRuntimeTemp")(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const windows = yield* HostProcess.isWindows;
    return yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory: root, prefix: "run-" }),
      (directory) => {
        const remove = fs.remove(directory, { recursive: true, force: true });
        const warn = (error: PlatformError.PlatformError) =>
          Effect.logWarning("Could not remove an Antigravity runtime temp directory.", {
            reason: error.reason._tag,
          });
        if (!windows) return remove.pipe(Effect.catch(warn));
        const retry = remove.pipe(
          Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 40 }),
          Effect.catch(warn),
        );
        return remove.pipe(Effect.catch(() => Effect.asVoid(Effect.forkDetach(retry))));
      },
    );
  },
);

function runtimeTempEnvironment(platform: NodeJS.Platform, directory: string) {
  return platform === "win32" ? { TEMP: directory, TMP: directory } : { TMPDIR: directory };
}

function antigravityEnvironment(
  profile: AntigravityProfile,
  baseEnv: NodeJS.ProcessEnv,
  auth: AntigravityAuthConfig,
  runtimeTempDirectory?: string,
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
  // Each launch unpacks about 1 GB; use T3-owned temp so the driver can reclaim files after force-kill.
  const tempDirectory = runtimeTempDirectory ?? profile.tempDirectory;
  return {
    ...environment,
    ...credential,
    ...(profile.caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: profile.caBundlePath }
      : {}),
    // Earlier 1.5 runtimes obey neither storage switch and use the file only when they believe they
    // run over SSH. It also keeps a signed-out runtime from opening a browser. Sign-in uses `--login`.
    ...(auth.authMethod === "oauth-personal"
      ? { SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0" }
      : {}),
    GEMINI_HOME: profile.geminiHome,
    ...fileStorageEnvironment,
    // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: profile.browserCommand,
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
    ...runtimeTempEnvironment(profile.platform, tempDirectory),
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
  platform: NodeJS.Platform,
  runtimeTempDirectory: string,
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
    ...runtimeTempEnvironment(platform, runtimeTempDirectory),
    // Like the storage switches, keeps earlier 1.5 runtimes on the copied token file.
    SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    ...fileStorageEnvironment,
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
  ["config", "skills.json"],
] as const;

/** Private GEMINI_HOME isolates credentials/hooks/MCP; link global skills and rules from the real ~/.gemini. */
const linkAntigravityUserConfig = Effect.fn("linkAntigravityUserConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userGemini = path.join(input.userHome, ".gemini");
  const links = antigravityUserSkillDirectories(path, input.profileDirectory);
  const targets = antigravityUserSkillDirectories(path, userGemini);
  const directoryType = input.platform === "win32" ? "junction" : "dir";
  for (const [link, target, type] of [
    [links[0], targets[0], directoryType],
    [links[1], targets[1], directoryType],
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
        // An empty folder is the harness's placeholder from a launch without the link.
        // rmdir refuses a non-empty folder, so content added meanwhile is never deleted.
        Effect.catch((error) =>
          Effect.tryPromise({
            try: () => NodeFSP.rmdir(link),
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

/** Copies refresh each launch; the recorded copy keeps a file the profile owns or edited untouched. */
const copyAntigravityUserConfigFiles = Effect.fn("copyAntigravityUserConfigFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly userHome: string;
  }): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(input.profileDirectory, ".t3-rule-copies.json");
    const readOptional = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed((): string | undefined => undefined));
    const manifestText = yield* readOptional(manifestPath);
    const copies: Record<string, string> = {
      ...Option.getOrElse(decodeRuleCopies(manifestText), () => ({})),
    };
    for (const segments of antigravityUserConfigFiles) {
      const key = segments.join("/");
      const link = path.join(input.profileDirectory, ...segments);
      const target = path.join(input.userHome, ".gemini", ...segments);
      yield* Effect.gen(function* () {
        const current = yield* readOptional(link);
        if (current !== undefined && current !== copies[key]) {
          delete copies[key];
          return;
        }
        const source = yield* readOptional(target);
        if (source === undefined) {
          if (current !== undefined) yield* fs.remove(link);
          delete copies[key];
          return;
        }
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.writeFileString(link, source);
        copies[key] = source;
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
    yield* fs
      .writeFileString(manifestPath, encodeRuleCopies(copies))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity rule copy record could not be written.", { error }),
        ),
      );
  },
);

/** Every account loads the user's own MCP servers, as Claude and Codex accounts do. */
const linkAntigravityUserMcpServers = Effect.fn("linkAntigravityUserMcpServers")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const link = path.join(input.profileDirectory, "config", "mcp_config.json");
  const target = path.join(input.userHome, ".gemini", "config", "mcp_config.json");
  yield* Effect.gen(function* () {
    // undefined: nothing there; null: a file this profile wrote, which stays.
    const existing = yield* fs.readLink(link).pipe(
      Effect.map((value): string | null | undefined => path.resolve(path.dirname(link), value)),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.orElseSucceed(() => null),
    );
    if (existing === null) return;
    const present = yield* fs.exists(target);
    if (present && existing === target) return;
    if (existing !== undefined) yield* fs.remove(link);
    if (!present) return;
    yield* fs.makeDirectory(path.dirname(link), { recursive: true });
    yield* linkPath(target, link, input.platform, false);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Antigravity's MCP servers are not linked into the profile.", {
        link,
        target,
        error,
      }),
    ),
  );
});

/**
 * Runtime 1.5.25 does not read the token file earlier runtimes saved, so that Google sign-in is
 * copied into the file it does read. The old file stays for an earlier custom executable.
 */
const carryOverAntigravitySignIn = Effect.fn("carryOverAntigravitySignIn")(function* (
  acpDirectory: string,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [current, legacy] = antigravityTokenFileNames("oauth-personal");
  const filePath = path.join(acpDirectory, current);
  yield* Effect.gen(function* () {
    // The runtime refreshes its own file in place.
    if (yield* fs.exists(filePath)) return;
    const saved = yield* fs.readFileString(path.join(acpDirectory, legacy)).pipe(
      Effect.flatMap(decodeLegacyToken),
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (saved?.refresh_token === undefined) return;
    yield* writeFileStringAtomically({
      filePath,
      contents: encodeAntigravityCliToken(saved.refresh_token),
      mode: 0o600,
    });
  }).pipe(
    Effect.catch((error) =>
      // A decode error can quote the token, so only its kind is logged.
      Effect.logWarning("The saved Antigravity sign-in could not be carried over.", {
        acpDirectory,
        reason: error._tag,
      }),
    ),
  );
});

export const prepareAntigravityProfile = Effect.fn("prepareAntigravityProfile")(function* (input: {
  readonly profileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
  readonly tempDirectory?: string;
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
  const tempDirectory = input.tempDirectory ?? path.join(acpDirectory, "tmp");
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.baseEnv ?? process.env);
  const profile: AntigravityProfile = {
    platform,
    geminiHome,
    acpDirectory,
    tempDirectory,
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

  for (const directory of [geminiHome, acpDirectory, tempDirectory]) {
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
  if (auth.authMethod === "oauth-personal") yield* carryOverAntigravitySignIn(acpDirectory);
  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });
  if (platform === "win32") {
    yield* copyAntigravityUserConfigFiles({ profileDirectory: geminiHome, userHome });
  }
  yield* linkAntigravityUserMcpServers({ profileDirectory: geminiHome, userHome, platform });
  return profile;
});

export function buildAntigravityAcpSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
  readonly runtimeTempDirectory?: string;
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
      input.runtimeTempDirectory,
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
