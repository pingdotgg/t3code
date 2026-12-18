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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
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
import { ANTIGRAVITY_ACP_USAGE_MIN_VERSION, acpUsageSupport } from "./antigravityCliRelease.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;
const RECOVERY_TIMEOUT_MS = 2_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const ACP_UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_ACP_USAGE_MIN_VERSION} or newer to check limits via ACP.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageGroup = Schema.Struct({
  name: Schema.optional(Schema.String),
  buckets: Schema.optional(Schema.Array(UsageBucket)),
});

const UsageOutput = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({ groups: Schema.Array(UsageGroup) }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

function usageLimits(
  groups: ReadonlyArray<typeof UsageGroup.Type>,
  checkedAt: string,
): ServerProviderUsageLimits {
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of groups) {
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
}) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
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
    const email =
      Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined;
    return { email, fingerprint };
  });
  // A session can replace the credential during a read, even when neither sign-in has an email.
  const sameSignIn = Effect.fn("AntigravityUsage.sameSignIn")(function* (
    token: string,
    fingerprint: string,
  ) {
    if ((yield* activeToken) !== token) return false;
    return (yield* tokenIdentity(path.join(profile, token))).fingerprint === fingerprint;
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

  const prepareHome = Effect.fn("AntigravityUsage.prepareHome")(function* (token: string) {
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
    return { usageHome, logFile, env, stored };
  });

  const readEmail = Effect.fn("AntigravityUsage.readEmail")(function* (
    logFile: string,
    token: string,
    stored: Effect.Success<ReturnType<typeof tokenIdentity>>,
  ) {
    // The JSON omits identity. Prefer the auth log from this invocation.
    const log = yield* collectUint8StreamText({
      stream: fs.stream(logFile, { bytesToRead: 256 * 1024 }),
    }).pipe(Effect.orElseSucceed(() => undefined));
    return (
      log?.text.match(
        /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u,
      )?.[1] ??
      stored.email ??
      (lastRead?.token === token && lastRead.fingerprint === stored.fingerprint
        ? lastRead.email
        : undefined)
    );
  });

  const readAcpGroups = Effect.fn("AntigravityUsage.readAcpGroups")(
    function* (
      executable: Effect.Success<typeof input.executable>,
      cwd: string,
      env: NodeJS.ProcessEnv,
      logFile: string,
    ) {
      const { readAcpQuota } = yield* Effect.tryPromise({
        try: () => import("./acp/AntigravityQuota.ts"),
        catch: () => "acpUnavailable" as const,
      });
      return yield* readAcpQuota({ ...executable, cwd, env, logFile }).pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    },
    Effect.orElseSucceed(() => undefined),
  );

  const readCliGroups = Effect.fn("AntigravityUsage.readCliGroups")(function* (
    executablePath: string,
    usageHome: string,
    env: NodeJS.ProcessEnv,
    logFile: string,
  ) {
    const args = ["--log-file", logFile, "usage", "--json"];
    const resolved = yield* resolveSpawnCommand(executablePath, args, { env });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
        forceKillAfter: "5 seconds",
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

    if (Number(exitCode) === 0) {
      const output = Option.getOrUndefined(decodeUsageOutput(stdout.text.trim()));
      if (!output) yield* Effect.logWarning("Invalid Antigravity usage response.");
      return output?.command.data.groups;
    }
    if (/please sign in/i.test(stderr.text)) return "signedOut" as const;
    // Unversioned launchers may reject the usage subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) return "updateRequired" as const;
    yield* Effect.logWarning("Antigravity usage command failed.", { exitCode: Number(exitCode) });
    return undefined;
  });

  // Only the opaque id leaves the server. A client can still have the old warning after a sign-in.
  type SignIn = { token: string; fingerprint: string };
  let latest: (SignIn & { limits: ServerProviderUsageLimits }) | undefined;
  const probe = Effect.fn("AntigravityUsage.probe")(function* (
    viaAcp: boolean,
    acpRetryId?: string,
  ) {
    let candidate: (SignIn & { canCheckViaAcp: boolean }) | undefined;
    let discardCached = false;
    const changedSignIn = (checkedAt: string) => {
      lastRead = undefined;
      // A probe failure would retain the previous sign-in's windows on publication.
      return {
        ...makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: FAILED_MESSAGE,
        }),
        cliEmail: undefined,
      };
    };
    const failed = (checkedAt: string, message?: string): ServerProviderUsageLimits => ({
      ...(discardCached
        ? changedSignIn(checkedAt)
        : makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: message ?? FAILED_MESSAGE,
          })),
      ...(candidate?.canCheckViaAcp && { acpRetryId: SecureRandom.uuidV4Unsafe() }),
    });

    const recover = Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      // The draft can still belong to an older sign-in. Replay only the verified result.
      if (acpRetryId && !latest) return changedSignIn(checkedAt);
      // Setup can fail before the private home has a credential to fingerprint.
      const saved = candidate ? undefined : latest;
      const identity = candidate ?? saved ?? lastRead;
      if (!identity) return failed(checkedAt);
      const current = yield* sameSignIn(identity.token, identity.fingerprint).pipe(
        Effect.timeout(RECOVERY_TIMEOUT_MS),
        Effect.orElseSucceed(() => false),
      );
      if (!current) return changedSignIn(checkedAt);
      if (!saved || (!acpRetryId && !saved.limits.acpRetryId)) return failed(checkedAt);
      return acpRetryId && saved.limits.acpRetryId !== acpRetryId
        ? { ...saved.limits, retrySkipped: true }
        : saved.limits;
    });

    const read = Effect.gen(function* () {
      candidate = undefined;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      // API-key and Agent Platform sign-ins have no account quota.
      if (
        input.authMethod !== "oauth-personal" &&
        (viaAcp || input.authMethod !== "oauth-business")
      ) {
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
      if (
        executable.version !== null &&
        compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
      ) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: UPDATE_MESSAGE,
        });
      }
      const canCheckViaAcp =
        input.authMethod === "oauth-personal" &&
        (executable.version === null || acpUsageSupport(executable.version) === "supported");
      if (viaAcp && !canCheckViaAcp) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: ACP_UPDATE_MESSAGE,
        });
      }
      const { usageHome, logFile, env, stored } = yield* prepareHome(token);
      if (acpRetryId !== undefined) {
        // The CLI can finish before its result reaches the provider draft.
        if (latest?.limits.acpRetryId !== acpRetryId) return yield* recover;
        if (latest.token !== token || latest.fingerprint !== stored.fingerprint)
          return changedSignIn(checkedAt);
      }
      // Neither sign-in necessarily has an email for the provider's account check.
      if (lastRead && (lastRead.token !== token || lastRead.fingerprint !== stored.fingerprint)) {
        discardCached = true;
      }
      candidate = { token, fingerprint: stored.fingerprint, canCheckViaAcp };
      const result = viaAcp
        ? yield* readAcpGroups(executable, usageHome, env, logFile)
        : yield* readCliGroups(executable.executablePath, usageHome, env, logFile);

      const limits = typeof result === "object" ? usageLimits(result, checkedAt) : undefined;
      const email = limits?.windows.length ? yield* readEmail(logFile, token, stored) : undefined;
      if (!(yield* sameSignIn(token, stored.fingerprint))) {
        if (viaAcp) return changedSignIn(checkedAt);
        discardCached = true;
        lastRead = undefined;
        candidate = undefined;
        return yield* Effect.fail("credentialChanged" as const);
      }
      if (result === "signedOut" || result === "updateRequired") {
        if (result === "signedOut") lastRead = undefined;
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message:
            result === "signedOut" ? SIGN_IN_MESSAGE : viaAcp ? ACP_UPDATE_MESSAGE : UPDATE_MESSAGE,
        });
      }
      if (limits?.windows.length) {
        lastRead = { token, fingerprint: stored.fingerprint, email };
        return { ...limits, cliEmail: email };
      }
      if (viaAcp || result) yield* Effect.logWarning("Antigravity usage read failed.", { viaAcp });
      return failed(checkedAt, limits?.unavailable?.message);
    });

    const previous = latest;
    const result = yield* read.pipe(
      Effect.scoped,
      Effect.retry({ times: 1, while: (error) => error === "credentialChanged" }),
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catch(() => recover),
    );
    if (latest === previous) {
      if (!result.acpRetryId && !result.windows.length) latest = undefined;
      else if (candidate) latest = { ...candidate, limits: result };
    }
    return result;
  });

  return {
    probe: probe(false),
    probeViaAcp: (acpRetryId?: string) => probe(true, acpRetryId),
    // A health check can detect a profile switch before the next quota read.
    accountEmail: Effect.gen(function* () {
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business")
        return undefined;
      const token = yield* activeToken;
      if (!token) return undefined;
      const stored = yield* tokenIdentity(path.join(profile, token));
      return lastRead?.token === token && lastRead.fingerprint === stored.fingerprint
        ? lastRead.email
        : stored.email;
    }).pipe(
      Effect.timeout(RECOVERY_TIMEOUT_MS),
      Effect.orElseSucceed(() => undefined),
    ),
    clear: Effect.gen(function* () {
      lastRead = undefined;
      latest = undefined;
      yield* removeOldCopy;
    }),
  };
});
