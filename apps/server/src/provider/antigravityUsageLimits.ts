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
import { resolveAntigravityUserHome } from "./Drivers/AntigravitySkills.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const LOCATION_INELIGIBLE_MESSAGE =
  "Antigravity limits are unavailable in this account's location. Check your Google account region or proxy exit node.";
const ELIGIBILITY_FAILED_MESSAGE =
  "Antigravity account failed the usage eligibility check. Refresh provider status to retry.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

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

const StoredOAuthToken = Schema.Struct({
  id_token_email: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
});
const decodeStoredOAuthToken = Schema.decodeUnknownOption(Schema.fromJsonString(StoredOAuthToken));

const MAX_METADATA_FILE_BYTES = 512 * 1024;
const CLI_LOG_EMAIL_PATTERN =
  /\b(?:applyAuthResult:\s+email=([^\s,;"'()<>]+)|OAuth:\s+authenticated successfully as\s+([^\s,;"'()<>]+))/g;

export interface AntigravityUsageProbeResult {
  readonly usageLimits: ServerProviderUsageLimits;
  readonly email?: string | undefined;
  readonly cliRead?: boolean | undefined;
}

function parseAntigravityEmail(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/\.+$/, "");
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  const at = trimmed.indexOf("@");
  if (at <= 0 || at !== trimmed.lastIndexOf("@") || at === trimmed.length - 1) return undefined;
  return trimmed;
}

function extractAntigravityLogEmail(logText: string): string | undefined {
  let latest: string | undefined;
  for (const match of logText.matchAll(CLI_LOG_EMAIL_PATTERN)) {
    const email = parseAntigravityEmail(match[1] ?? match[2]);
    if (email) latest = email;
  }
  return latest;
}

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
  credentialFingerprint?: string,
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
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label: `${group.name?.trim() || "Antigravity"} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? {
        checkedAt,
        windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows),
        ...(credentialFingerprint ? { credentialFingerprint } : {}),
      }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

/** Checks keychain metadata without reading the secret, so macOS never prompts for access. */
const hasMacosKeychainCredential = Effect.fn("antigravityUsageLimits.hasMacosKeychainCredential")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly userHome: string;
    readonly userKeychainsDir: string;
  }) {
    if (!(yield* input.fs.exists(input.userKeychainsDir))) return false;
    const child = yield* input.spawner.spawn(
      ChildProcess.make(
        "/usr/bin/security",
        ["find-generic-password", "-s", "gemini", "-a", "antigravity"],
        {
          env: { HOME: input.userHome },
          extendEnv: false,
          shell: false,
          stdin: "ignore",
        },
      ),
    );
    const [exitCode] = yield* Effect.all(
      [child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)],
      { concurrency: "unbounded" },
    );
    return Number(exitCode) === 0;
  },
);

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
  readonly platform?: NodeJS.Platform;
  readonly hasKeychainCredential?: Effect.Effect<boolean>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome = resolveAntigravityUserHome(input.environment, yield* HostProcess.HomeDirectory);
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const profile = path.join(input.profileDirectory, "antigravity-acp");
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
    const decoded = decodeStoredOAuthToken(text);
    const email = Option.isSome(decoded)
      ? parseAntigravityEmail(decoded.value.id_token_email ?? decoded.value.email)
      : undefined;
    return { email, fingerprint };
  });
  let lastRead:
    | {
        token: string | undefined;
        fingerprint: string | undefined;
        email: string | undefined;
      }
    | undefined;

  const userKeychainsDir = path.join(userHome, "Library", "Keychains");
  const hasKeychainCredential =
    input.hasKeychainCredential ??
    (platform === "darwin"
      ? hasMacosKeychainCredential({ fs, spawner, userHome, userKeychainsDir }).pipe(
          Effect.scoped,
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false));

  // Older builds left a copy and keychain link in the persistent usage home.
  const legacyUsageHome = path.join(input.profileDirectory, "usage-home");
  const removeOldCopy = Effect.all(
    [
      fs
        .remove(path.join(legacyUsageHome, ".gemini", "antigravity-cli", legacy), { force: true })
        .pipe(Effect.ignore),
      fs
        .remove(path.join(legacyUsageHome, "Library", "Keychains"), { force: true })
        .pipe(Effect.ignore),
    ],
    { discard: true },
  );

  const readBoundedString = Effect.fn("antigravityUsageLimits.readBoundedString")(
    function* (filePath: string, maxBytes: number) {
      const info = yield* fs.stat(filePath);
      if (info.type !== "File" || Number(info.size) > maxBytes) return undefined;
      return yield* fs.readFileString(filePath);
    },
    Effect.orElseSucceed(() => undefined),
  );

  const readCliLogEmail = Effect.fn("antigravityUsageLimits.readCliLogEmail")(function* (
    logFile: string,
    usageCliDir: string,
  ) {
    const logContent = yield* readBoundedString(logFile, MAX_METADATA_FILE_BYTES);
    const fromFlaggedLog = logContent ? extractAntigravityLogEmail(logContent) : undefined;
    if (fromFlaggedLog) return fromFlaggedLog;
    const direct = yield* readBoundedString(
      path.join(usageCliDir, "cli.log"),
      MAX_METADATA_FILE_BYTES,
    );
    const fromDirect = direct ? extractAntigravityLogEmail(direct) : undefined;
    if (fromDirect) return fromDirect;
    const usageCliLogDir = path.join(usageCliDir, "log");
    const entries = yield* fs
      .readDirectory(usageCliLogDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const latestLog = entries
      .filter((entry) => /^cli-.*\.log$/.test(entry))
      .toSorted()
      .at(-1);
    if (!latestLog) return undefined;
    const fallback = yield* readBoundedString(
      path.join(usageCliLogDir, latestLog),
      MAX_METADATA_FILE_BYTES,
    );
    return fallback ? extractAntigravityLogEmail(fallback) : undefined;
  });

  const readPersonalProjectFingerprint = Effect.fn(
    "antigravityUsageLimits.readPersonalProjectFingerprint",
  )(function* (usageCliDir: string) {
    // Enterprise accounts can share a GCP project across users, so only personal managed projects identify an account.
    if (input.authMethod !== "oauth-personal") return undefined;
    const raw = yield* readBoundedString(
      path.join(usageCliDir, "cache", "default_project_id.txt"),
      1024,
    );
    const projectId = raw?.trim();
    if (!projectId || projectId.length > 256 || /\s/.test(projectId)) return undefined;
    return yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(`antigravity-project\0${projectId}`))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
  });

  const linkUsageKeychains = Effect.fn("antigravityUsageLimits.linkUsageKeychains")(function* (
    usageKeychainsLink: string,
  ) {
    yield* fs.makeDirectory(path.dirname(usageKeychainsLink), { recursive: true, mode: 0o700 });
    const existing = yield* fs.readLink(usageKeychainsLink).pipe(
      Effect.map((target): string | undefined =>
        path.resolve(path.dirname(usageKeychainsLink), target),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    if (existing === userKeychainsDir) return;
    yield* fs.remove(usageKeychainsLink, { force: true });
    yield* fs.symlink(userKeychainsDir, usageKeychainsLink);
  });

  const result = (
    usageLimits: ServerProviderUsageLimits,
    email?: string,
    cliRead?: boolean,
  ): AntigravityUsageProbeResult => ({
    usageLimits,
    ...(email ? { email } : {}),
    ...(cliRead ? { cliRead } : {}),
  });

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return result(makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }));
    }
    yield* removeOldCopy;
    const token = yield* activeToken;
    const hasMissingUnified = token === unified && !(yield* fs.exists(path.join(profile, token)));
    const useMacosKeychain = !token && platform === "darwin";
    // Gemini Enterprise (`oauth-business`) signs in via the OS keyring on all platforms; on macOS,
    // `agy` 1.5.x also keeps `oauth-personal` in the login keychain despite SSH_CONNECTION.
    const mayUseOsKeyring = !token && input.authMethod === "oauth-business";
    if (!token || hasMissingUnified) {
      if (hasMissingUnified) {
        lastRead = undefined;
        return result(
          makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: SIGN_IN_MESSAGE,
          }),
        );
      }
      if (useMacosKeychain) {
        if (!(yield* hasKeychainCredential)) {
          lastRead = undefined;
          return result(
            makeUnavailableUsageLimits({
              checkedAt,
              reason: "unsupported",
              message: SIGN_IN_MESSAGE,
            }),
          );
        }
      } else if (!mayUseOsKeyring) {
        lastRead = undefined;
        return result(
          makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: SIGN_IN_MESSAGE,
          }),
        );
      }
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return result(
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: UPDATE_MESSAGE,
        }),
      );
    }
    const usageHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
    const usageCliDir = path.join(usageHome, ".gemini", "antigravity-cli");
    const logFile = path.join(usageHome, "usage.log");
    let copy: string | undefined;
    if (token) {
      yield* fs.makeDirectory(usageCliDir, { recursive: true, mode: 0o700 });
      copy = path.join(usageCliDir, token);
      // Copy each time so the read follows the instance's current sign-in, not an older account.
      yield* fs.copyFile(path.join(profile, token), copy);
      yield* fs.chmod(copy, 0o600);
      if (token === unified) yield* fs.writeFileString(path.join(usageCliDir, marker), "");
    } else if (useMacosKeychain) {
      // Link only Library/Keychains into usageHome so agy reads the login keychain without writing to ~/.gemini.
      yield* linkUsageKeychains(path.join(usageHome, "Library", "Keychains"));
    }
    const stored = copy ? yield* tokenIdentity(copy) : undefined;
    const usageEnvironment = antigravityUsageEnvironment(
      input.environment,
      usageHome,
      caBundlePath,
      {
        useFileToken: Boolean(token),
      },
    );
    const args = ["--log-file", logFile, "usage", "--json"];
    const resolved = yield* resolveSpawnCommand(executable.executablePath, args, {
      env: usageEnvironment,
    });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env: usageEnvironment,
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
      (token &&
        (yield* tokenIdentity(path.join(profile, token))).fingerprint !== stored?.fingerprint)
    ) {
      lastRead = undefined;
      return yield* Effect.fail("credentialChanged" as const);
    }

    const email = (yield* readCliLogEmail(logFile, usageCliDir)) ?? stored?.email;
    if (Number(exitCode) === 0) {
      const credentialFingerprint = yield* readPersonalProjectFingerprint(usageCliDir);
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt, credentialFingerprint);
      if (!limits.windows.length) return result(limits);
      lastRead = { token, fingerprint: stored?.fingerprint, email };
      return result(limits, email, true);
    }
    if (/please sign in/i.test(stderr.text)) {
      lastRead = undefined;
      return result(
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        }),
      );
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return result(
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: UPDATE_MESSAGE,
        }),
      );
    }
    if (/not currently available in your location|location_not_eligible/i.test(stderr.text)) {
      return result(
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: LOCATION_INELIGIBLE_MESSAGE,
        }),
        email,
      );
    }
    if (/eligibility check failed/i.test(stderr.text)) {
      return result(
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: ELIGIBILITY_FAILED_MESSAGE,
        }),
        email,
      );
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        result(
          makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
          email,
        ),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.retry({ times: 1, while: (error) => error === "credentialChanged" }),
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          result(
            makeUnavailableUsageLimits({
              checkedAt: DateTime.formatIso(now),
              reason: "probeFailed",
              message: FAILED_MESSAGE,
            }),
          ),
        ),
      ),
    ),
    // A health check can detect a profile switch before the next quota read.
    accountEmail: Effect.gen(function* () {
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
        return undefined;
      }
      const token = yield* activeToken;
      const stored = token ? yield* tokenIdentity(path.join(profile, token)) : undefined;
      return lastRead && lastRead.token === token && lastRead.fingerprint === stored?.fingerprint
        ? lastRead.email
        : stored?.email;
    }).pipe(Effect.orElseSucceed(() => undefined)),
    // Sign-out removes any stale copy and keychain link from older builds.
    clear: Effect.gen(function* () {
      lastRead = undefined;
      yield* removeOldCopy;
    }),
  };
});
