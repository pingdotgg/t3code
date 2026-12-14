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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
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
  antigravityTokenVersion,
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 5_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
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
const decodeTokenAccount = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      auth_method: Schema.optional(Schema.String),
      id_token_email: Schema.optional(Schema.String),
    }),
  ),
);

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

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly useLegacyKeychain?: Effect.Effect<boolean>;
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const caBundlePath = yield* resolveAntigravityCaBundle(
    yield* HostProcess.Platform,
    input.environment,
  );
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  const tokenVersion = antigravityTokenVersion(fs, tokenPath);
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = path.join(
    usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );

  let cliEmail: string | undefined;
  const run = Effect.fn("AntigravityUsage.run")(function* (
    executablePath: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
  ) {
    const resolved = yield* resolveSpawnCommand(executablePath, args, { env });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    return yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
  });

  // The CLI can leave a personal token in place after switching to Gemini Enterprise.
  const profileAccount = fs.readFileString(tokenPath).pipe(
    Effect.map((text) => {
      const account = Option.getOrUndefined(decodeTokenAccount(text));
      const method = account?.auth_method;
      if (method) {
        const personal = method === "consumer" || method === "oauth-personal";
        const business =
          method === "enterprise" || method === "oauth-business" || method === "business";
        if (input.authMethod === "oauth-personal" ? !personal : !business) return null;
      }
      const email = account?.id_token_email?.trim();
      return { email: email && /^[^\s@]+@[^\s@]+$/.test(email) ? email : undefined };
    }),
  );

  const read = Effect.gen(function* () {
    const started = yield* DateTime.now;
    const checkedAt = DateTime.formatIso(started);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const token = yield* tokenVersion;
    const keychain =
      !token && input.authMethod === "oauth-personal" ? input.useLegacyKeychain : undefined;
    const signInRequired = makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: SIGN_IN_MESSAGE,
    });
    const discard = fs.remove(usageTokenPath, { force: true }).pipe(Effect.as(signInRequired));
    const account = token ? yield* profileAccount : null;
    if (!account) {
      yield* fs.remove(usageTokenPath, { force: true });
      // An empty profile must not pick up the account signed in to the terminal or IDE.
      if (!keychain || !(yield* keychain)) return signInRequired;
    }
    // A refreshed token is still valid for the same account. Without an address, even a
    // replacement in the same profile could belong to someone else.
    const stillCurrent =
      keychain ??
      Effect.gen(function* () {
        const current = yield* tokenVersion;
        if (!current) return false;
        if (Equal.equals(token, current)) return true;
        return (
          account?.email !== undefined &&
          (yield* profileAccount)?.email?.toLowerCase() === account.email.toLowerCase()
        );
      });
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
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
    if (token) {
      cliEmail = undefined;
      // Copy each time so the read follows the instance's current sign-in, not an older account.
      yield* fs.copyFile(tokenPath, usageTokenPath);
      yield* fs.chmod(usageTokenPath, 0o600);
    }
    const env = antigravityUsageEnvironment(
      input.environment,
      token ? usageHome : undefined,
      caBundlePath,
    );
    // Status verifies the login online. Keep it off the session and health check paths.
    const statusEmail = run(executable.executablePath, env, ["login", "--status"]).pipe(
      Effect.scoped,
      Effect.timeout(STATUS_TIMEOUT_MS),
      Effect.map(([status, , code]) =>
        Number(code) === 0
          ? /^Signed in as ([^\s@]+@[^\s@]+) \(Google OAuth\)\.$/u.exec(status.text.trim())?.[1]
          : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
    if (!(yield* stillCurrent)) return yield* discard;
    const before = token ? undefined : yield* statusEmail;
    const [stdout, stderr, exitCode] = yield* run(executable.executablePath, env, [
      "usage",
      "--json",
    ]);
    if (!(yield* stillCurrent)) return yield* discard;
    if (Number(exitCode) === 0) {
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt);
      if (token || !limits.windows.length) return limits;

      // A shared Keychain login can change outside T3 during the quota read. Only merge
      // windows when both checks agree, and never let the last check time out the quota.
      const elapsed = DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(started);
      cliEmail =
        before && elapsed + STATUS_TIMEOUT_MS < PROBE_TIMEOUT_MS && (yield* statusEmail) === before
          ? before
          : undefined;
      return { ...limits, cliEmail };
    }
    if (/please sign in/i.test(stderr.text)) {
      cliEmail = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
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
      Effect.timeout(PROBE_TIMEOUT_MS),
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
    accountEmail:
      input.authMethod === "oauth-personal" || input.authMethod === "oauth-business"
        ? profileAccount.pipe(
            Effect.map((account) => account?.email),
            Effect.orElseSucceed((error) =>
              error.reason._tag === "NotFound" ? cliEmail : undefined,
            ),
          )
        : Effect.undefined,
    // Sign-out removes the copied credential with the instance's own.
    clear: Effect.gen(function* () {
      cliEmail = undefined;
      yield* fs.remove(usageTokenPath, { force: true }).pipe(Effect.ignore);
    }),
  };
});
