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
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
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

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

function parseResetTime(resetTime: string | undefined): string | undefined {
  const reset = DateTime.make(resetTime ?? "");
  // An untouched bucket reports the Unix epoch: its window has not started.
  return Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
    ? DateTime.formatIso(reset.value)
    : undefined;
}

function usedPercentOf(bucket: typeof UsageBucket.Type): number | null {
  if (bucket.disabled === true) return 100;
  const fraction = bucket.remaining_fraction;
  return fraction !== undefined && Number.isFinite(fraction)
    ? clampPercent((1 - fraction) * 100)
    : null;
}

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
    const buckets = group.buckets ?? [];
    const spentWeeklyReset = buckets
      .filter((bucket) => bucket.window === "weekly" && usedPercentOf(bucket) === 100)
      .map((bucket) => parseResetTime(bucket.reset_time))
      .find((reset) => reset !== undefined);
    for (const bucket of buckets) {
      const usedPercent = usedPercentOf(bucket);
      if (usedPercent === null) continue;
      const disabled = bucket.disabled === true;
      const window = WINDOWS[bucket.window ?? ""];
      // A weekly-disabled 5h bucket omits reset_time and keeps a stale remaining_fraction.
      const resetsAt =
        disabled && window?.kind === "session"
          ? (spentWeeklyReset ?? parseResetTime(bucket.reset_time))
          : parseResetTime(bucket.reset_time);
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label: `${group.name?.trim() || "Antigravity"} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent,
        ...(resetsAt ? { resetsAt } : {}),
        ...(window && !disabled ? { windowDurationMins: window.mins } : {}),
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
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const caBundlePath = yield* resolveAntigravityCaBundle(
    yield* HostProcess.Platform,
    input.environment,
  );
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = path.join(
    usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const hasToken = yield* fs.exists(tokenPath);
    if (!hasToken) {
      yield* fs.remove(usageTokenPath, { force: true });
      // Personal sign-ins only: for Gemini Enterprise, agy reports buckets that ignore the shared quota pool.
      if (input.authMethod !== "oauth-personal") {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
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
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
    if (hasToken) {
      // Copy each time so the read follows the instance's current sign-in, not an older account.
      yield* fs.copyFile(tokenPath, usageTokenPath);
      yield* fs.chmod(usageTokenPath, 0o600);
    }
    // No token file means the CLI keeps the sign-in itself (the 1.5 CLI prefers an unlocked macOS
    // Keychain), so it reads from the real home. A signed-out CLI answers "Please sign in".
    const env = antigravityUsageEnvironment(
      input.environment,
      hasToken ? usageHome : undefined,
      caBundlePath,
    );
    const resolved = yield* resolveSpawnCommand(executable.executablePath, ["usage", "--json"], {
      env,
    });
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
    if (Number(exitCode) === 0) return antigravityUsageOutputToLimits(stdout.text, checkedAt);
    if (/please sign in/i.test(stderr.text)) {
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
      Effect.timeout("30 seconds"),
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
    // Only the address is decoded, so the same account merges across machines and instances.
    accountEmail:
      input.authMethod === "oauth-personal" || input.authMethod === "oauth-business"
        ? fs.readFileString(tokenPath).pipe(
            Effect.map(
              (text) =>
                Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined,
            ),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined,
    // Sign-out removes the copied credential with the instance's own.
    clear: fs.remove(usageTokenPath, { force: true }).pipe(Effect.ignore),
  };
});
