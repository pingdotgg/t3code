import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;

const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";
const AUTH_EXPIRED_MESSAGE =
  "Antigravity sign-in expired or is required. Sign in again in provider settings.";
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;
const AUTH_REQUIRED_MARKERS = ["Authentication required", "https://accounts.google.com/"] as const;

const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);

const BLOCKED_LEGACY_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GEMINI_HOME",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
  "DISPLAY",
  "WAYLAND_DISPLAY",
]);

const OVERRIDDEN_LEGACY_ENV_KEYS = new Set([
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "SSH_CONNECTION",
]);

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

const CliUsageBucket = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.optional(Schema.NullOr(Schema.String)),
  remaining_fraction: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
  disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const CliUsageGroup = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  buckets: Schema.optional(Schema.NullOr(Schema.Array(CliUsageBucket))),
});

const CliUsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.String,
        data: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              groups: Schema.optional(Schema.NullOr(Schema.Array(CliUsageGroup))),
              buckets: Schema.optional(Schema.NullOr(Schema.Array(CliUsageBucket))),
            }),
          ),
        ),
      }),
    ),
  ),
});

const decodeCliUsageOutput = Schema.decodeEffect(Schema.fromJsonString(CliUsageOutput));

class AntigravityUsageParseError extends Schema.TaggedError<AntigravityUsageParseError>()(
  "AntigravityUsageParseError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

class AntigravityUsageAuthRequiredError extends Schema.TaggedError<AntigravityUsageAuthRequiredError>()(
  "AntigravityUsageAuthRequiredError",
  {},
) {
  override get message(): string {
    return "Antigravity sign-in is required to read usage limits.";
  }
}

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    const name = group.name?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const family =
        name ||
        (bucket.id.startsWith("gemini-")
          ? "Gemini"
          : bucket.id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label:
          window && family.toLowerCase() === "gemini"
            ? window.label
            : `${family} ${window?.kind ?? (bucket.name?.trim() || "quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

function cliResetTime(
  bucket: typeof CliUsageBucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number,
): string | undefined {
  if (!bucket.reset_time) return undefined;
  const resetMs = Date.parse(bucket.reset_time);
  if (!Number.isFinite(resetMs) || resetMs <= 0) return undefined;
  const untouched =
    bucket.remaining_fraction === 1 &&
    !bucket.description &&
    windowDurationMins !== undefined &&
    Math.abs(resetMs - requestedAt - windowDurationMins * 60_000) <= 60_000;
  if (untouched) return undefined;
  const parsed = DateTime.make(bucket.reset_time);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

export const parseAntigravityCliUsageOutput = Effect.fn("parseAntigravityCliUsageOutput")(
  function* (stdout: string, requestedAt: number) {
    const output = yield* decodeCliUsageOutput(stdout);
    if (
      output.status !== "SUCCESS" ||
      output.command?.name !== "usage" ||
      output.command.data == null
    ) {
      return yield* new AntigravityUsageParseError({
        detail: "Antigravity CLI did not return a valid /usage command result.",
      });
    }
    const { data } = output.command;
    const groups: ReadonlyArray<typeof CliUsageGroup.Type> = data.groups?.some(
      (group) => (group.buckets?.length ?? 0) > 0,
    )
      ? data.groups
      : [{ buckets: data.buckets }];
    const windows = new Map<string, ServerProviderUsageWindow>();
    for (const group of groups) {
      const groupName = group.name?.trim();
      for (const bucket of group.buckets ?? []) {
        if (
          bucket.disabled === true ||
          bucket.remaining_fraction == null ||
          !Number.isFinite(bucket.remaining_fraction)
        ) {
          continue;
        }
        const family = bucket.id.startsWith("gemini-argon-")
          ? groupName || "Gemini Argon"
          : bucket.id.startsWith("gemini-carbon-")
            ? groupName || "Gemini Carbon"
            : bucket.id.startsWith("gemini-")
              ? "Gemini"
              : bucket.id.startsWith("3p-")
                ? "Claude & GPT (shared)"
                : groupName || bucket.id;
        const weekly = bucket.window === "weekly";
        const session = bucket.window === "5h";
        const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
        const suffix = weekly ? "Weekly" : session ? "5-hour" : bucket.name?.trim() || "Quota";
        const resetsAt = cliResetTime(bucket, windowDurationMins, requestedAt);
        const window: ServerProviderUsageWindow = {
          id: bucket.id,
          kind: weekly ? "weekly" : session ? "session" : "other",
          label: `${family} · ${suffix}`,
          usedPercent: clampPercent(
            (1 - Math.max(0, Math.min(1, bucket.remaining_fraction))) * 100,
          ),
          ...(resetsAt ? { resetsAt } : {}),
          ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
        };
        if (!windows.has(window.id)) windows.set(window.id, window);
      }
    }
    return [...windows.values()];
  },
);

export function buildAntigravityUsageEnv(input: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly tempDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly caBundlePath?: string | undefined;
}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  let sshConnection = "";
  for (const [key, value] of Object.entries(input.baseEnv)) {
    const upper = key.toUpperCase();
    if (upper === "SSH_CONNECTION" && value) {
      sshConnection = value;
    }
    if (
      BLOCKED_LEGACY_ENV_KEYS.has(upper) ||
      OVERRIDDEN_LEGACY_ENV_KEYS.has(upper) ||
      upper.startsWith("ANTIGRAVITY_") ||
      upper.startsWith("AGY_")
    ) {
      continue;
    }
    environment[key] = value;
  }
  return {
    ...environment,
    ...(input.caBundlePath !== undefined &&
    input.baseEnv.SSL_CERT_FILE === undefined &&
    input.baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: input.caBundlePath }
      : {}),
    HOME: input.homeDirectory,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    SSH_CONNECTION: sshConnection || "127.0.0.1 0 127.0.0.1 0",
    ...(input.platform === "win32"
      ? {
          USERPROFILE: input.homeDirectory,
          TEMP: input.tempDirectory,
          TMP: input.tempDirectory,
        }
      : { TMPDIR: input.tempDirectory }),
  };
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly runtimeTempDirectory?: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const profile = path.join(input.profileDirectory, "antigravity-acp");
  const settingsPath = path.join(profile, "settings.json");
  const legacyTempBase =
    input.runtimeTempDirectory ?? path.join(input.profileDirectory, "usage-tmp");
  const legacy = "antigravity-oauth-token";
  const unified = `${legacy}-unified`;
  const marker = `${unified}-session`;
  const allowUnified = ["", "1", "true", "on"].includes(
    (input.environment.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
  // agy 1.5.30 can keep both accounts. Only the session marker selects the unified one.
  const activeToken = Effect.gen(function* () {
    if (allowUnified && (yield* fs.exists(path.join(profile, marker)))) return unified;
    return (yield* fs.exists(path.join(profile, legacy))) ? legacy : undefined;
  });
  const tokenIdentity = Effect.fn("AntigravityUsage.tokenIdentity")(function* (file: string) {
    const text = yield* fs.readFileString(file);
    // The CLI can report an address absent from the file. Keep it only for these exact contents.
    const fingerprint = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)),
    );
    const email =
      Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined;
    return { email, fingerprint };
  });
  let lastRead:
    | {
        token: string;
        fingerprint: string;
        email: string | undefined;
      }
    | undefined;

  // Older builds left a copy in the persistent usage home.
  const removeOldCopy = fs
    .remove(path.join(input.profileDirectory, "usage-home", ".gemini", "antigravity-cli", legacy), {
      force: true,
    })
    .pipe(Effect.ignore);

  const probeLegacyPrintUsage = Effect.fn("AntigravityUsage.probeLegacyPrintUsage")(
    function* (args: {
      readonly executablePath: string;
      readonly tokenName: string;
      readonly tokenText: string;
      readonly credentialFingerprint: string;
      readonly checkedAt: string;
    }) {
      yield* fs.makeDirectory(legacyTempBase, { recursive: true, mode: 0o700 });
      const tempRoot = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ directory: legacyTempBase, prefix: "usage-" }),
        (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
      );
      const homeDirectory = path.join(tempRoot, "home");
      const cliDirectory = path.join(homeDirectory, ".gemini", "antigravity-cli");
      const cwdDirectory = path.join(tempRoot, "cwd");
      const tempDirectory = path.join(tempRoot, "tmp");
      for (const directory of [cliDirectory, cwdDirectory, tempDirectory]) {
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      }
      const copiedTokenPath = path.join(cliDirectory, args.tokenName);
      yield* fs.writeFileString(copiedTokenPath, args.tokenText);
      if (platform !== "win32") {
        yield* fs.chmod(copiedTokenPath, 0o600);
      }
      if (yield* fs.exists(settingsPath)) {
        const settingsText = yield* fs.readFileString(settingsPath);
        yield* fs.writeFileString(path.join(cliDirectory, "settings.json"), settingsText);
      }

      const requestedAt = yield* Clock.currentTimeMillis;
      const child = yield* spawner.spawn(
        ChildProcess.make(args.executablePath, ["-p", "/usage", "--output-format", "json"], {
          cwd: cwdDirectory,
          env: buildAntigravityUsageEnv({
            baseEnv: input.environment,
            homeDirectory,
            tempDirectory,
            platform,
            caBundlePath,
          }),
          extendEnv: false,
          shell: false,
          stdin: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      yield* Effect.addFinalizer(() =>
        child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore),
      );

      let stderrTail = "";
      const monitorStderr = child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => {
          const combined = stderrTail + chunk;
          if (AUTH_REQUIRED_MARKERS.some((marker) => combined.includes(marker))) {
            return Effect.fail(new AntigravityUsageAuthRequiredError());
          }
          stderrTail = combined.slice(-64);
          return Effect.void;
        }),
      );

      const [stdout, , exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_USAGE_STDOUT_BYTES }),
          monitorStderr,
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      if (Number(exitCode) !== 0 || stdout.truncated) {
        return makeUnavailableUsageLimits({
          checkedAt: args.checkedAt,
          reason: "probeFailed",
          message: FAILED_MESSAGE,
        });
      }

      const windows = yield* parseAntigravityCliUsageOutput(stdout.text, requestedAt);
      if (windows.length === 0) {
        return makeUnavailableUsageLimits({
          checkedAt: args.checkedAt,
          reason: "probeFailed",
          message: "Antigravity did not return usable quota information.",
        });
      }
      return {
        checkedAt: args.checkedAt,
        windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows),
        credentialFingerprint: args.credentialFingerprint,
      };
    },
  );

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    yield* removeOldCopy;
    const token = yield* activeToken;
    // Sessions force profile-local file token storage, so a missing profile token must not fall
    // through to the host Keychain or a terminal login.
    if (!token || (token === unified && !(yield* fs.exists(path.join(profile, token))))) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    const executable = yield* input.executable;
    const tokenPath = path.join(profile, token);
    const tokenText = yield* fs.readFileString(tokenPath);
    const storedForLegacy = yield* tokenIdentity(tokenPath);
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return yield* probeLegacyPrintUsage({
        executablePath: executable.executablePath,
        tokenName: token,
        tokenText,
        credentialFingerprint: storedForLegacy.fingerprint,
        checkedAt,
      });
    }
    const usageHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
    const logFile = path.join(usageHome, "usage.log");
    const dir = path.join(usageHome, ".gemini", "antigravity-cli");
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    const copy = path.join(dir, token);
    yield* fs.copyFile(path.join(profile, token), copy);
    yield* fs.chmod(copy, 0o600);
    if (token === unified) yield* fs.writeFileString(path.join(dir, marker), "");
    const stored = yield* tokenIdentity(copy);
    const env = antigravityUsageEnvironment(platform, input.environment, usageHome, caBundlePath);
    const args = ["--log-file", logFile, "usage", "--json"];
    const resolved = yield* resolveSpawnCommand(executable.executablePath, args, { env });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );

    // The CLI used a private copy. A session may have replaced the original while it ran,
    // even when neither credential carries an email.
    if (
      (yield* activeToken) !== token ||
      (yield* tokenIdentity(path.join(profile, token))).fingerprint !== stored.fingerprint
    ) {
      lastRead = undefined;
      return yield* Effect.fail("credentialChanged" as const);
    }
    if (Number(exitCode) === 0) {
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt);
      if (!limits.windows.length) return limits;

      // The JSON omits identity; prefer this invocation's auth log over a token file without an email.
      const log = yield* collectUint8StreamText({
        stream: fs.stream(logFile, { bytesToRead: 256 * 1024 }),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const email =
        log?.text.match(
          /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u,
        )?.[1] ?? stored.email;
      lastRead = { token, fingerprint: stored.fingerprint, email };
      return { ...limits, cliEmail: email, credentialFingerprint: stored.fingerprint };
    }
    if (/please sign in/i.test(stderr.text)) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // Unversioned or older CLIs reject `agy usage`; fall back to `-p /usage`.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return yield* probeLegacyPrintUsage({
        executablePath: executable.executablePath,
        tokenName: token,
        tokenText,
        credentialFingerprint: stored.fingerprint,
        checkedAt,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.retry({ times: 1, while: (error) => error === "credentialChanged" }),
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catchTags({
        AntigravityUsageAuthRequiredError: () =>
          Effect.map(DateTime.now, (now) =>
            makeUnavailableUsageLimits({
              checkedAt: DateTime.formatIso(now),
              reason: "probeFailed",
              message: AUTH_EXPIRED_MESSAGE,
            }),
          ),
      }),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    // A health check can detect a profile switch before the next quota read.
    accountEmail: Effect.gen(function* () {
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business")
        return undefined;
      const token = yield* activeToken;
      const stored = token ? yield* tokenIdentity(path.join(profile, token)) : undefined;
      return lastRead && lastRead.token === token && lastRead.fingerprint === stored?.fingerprint
        ? lastRead.email
        : stored?.email;
    }).pipe(Effect.orElseSucceed(() => undefined)),
    clear: Effect.gen(function* () {
      lastRead = undefined;
      yield* removeOldCopy;
    }),
  };
});
