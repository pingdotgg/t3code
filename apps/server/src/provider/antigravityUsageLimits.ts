import type {
  AntigravitySettings,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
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
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityAuthUsesBrowser,
  antigravityOAuthTokenPath,
  antigravityUsageEnvironment,
  parseAntigravityAccountEmail,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

export interface AntigravityUsageProbeResult {
  readonly usageLimits: ServerProviderUsageLimits;
  readonly accountEmail?: string | undefined;
}

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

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
    ? makeUsageLimits({ checkedAt, windows })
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
  const tokenPath = antigravityOAuthTokenPath(path, input.profileDirectory);
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = path.join(
    usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );

  const withAccountEmail = (
    usageLimits: ServerProviderUsageLimits,
    accountEmail: string | undefined,
  ): AntigravityUsageProbeResult =>
    accountEmail ? { usageLimits, accountEmail } : { usageLimits };

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (!antigravityAuthUsesBrowser(input.authMethod)) {
      return withAccountEmail(
        makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
        undefined,
      );
    }
    if (!(yield* fs.exists(tokenPath))) {
      yield* fs.remove(usageTokenPath, { force: true });
      return withAccountEmail(
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        }),
        undefined,
      );
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return withAccountEmail(
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: UPDATE_MESSAGE,
        }),
        undefined,
      );
    }
    // Read once so the email and the token copied for `agy usage` come from the same snapshot.
    const tokenContents = yield* fs.readFileString(tokenPath);
    const accountEmail = parseAntigravityAccountEmail(tokenContents);
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(usageTokenPath, tokenContents);
    yield* fs.chmod(usageTokenPath, 0o600);
    return yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(executable.executablePath, ["usage", "--json"], {
          cwd: usageHome,
          env: antigravityUsageEnvironment(input.environment, usageHome, caBundlePath),
          extendEnv: false,
          shell: false,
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
      if (Number(exitCode) === 0) {
        return withAccountEmail(
          antigravityUsageOutputToLimits(stdout.text, checkedAt),
          accountEmail,
        );
      }
      if (/please sign in/i.test(stderr.text)) {
        return withAccountEmail(
          makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: SIGN_IN_MESSAGE,
          }),
          accountEmail,
        );
      }
      // A PATH or custom executable has no known version until it rejects the subcommand.
      if (/unexpected argument "usage"/.test(stderr.text)) {
        return withAccountEmail(
          makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: UPDATE_MESSAGE,
          }),
          accountEmail,
        );
      }
      return yield* Effect.logWarning("Antigravity usage read failed.", {
        exitCode: Number(exitCode),
      }).pipe(
        Effect.as(
          withAccountEmail(
            makeUnavailableUsageLimits({
              checkedAt,
              reason: "probeFailed",
              message: FAILED_MESSAGE,
            }),
            accountEmail,
          ),
        ),
      );
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          withAccountEmail(
            makeUnavailableUsageLimits({
              checkedAt: DateTime.formatIso(now),
              reason: "probeFailed",
              message: FAILED_MESSAGE,
            }),
            accountEmail,
          ),
        ),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          withAccountEmail(
            makeUnavailableUsageLimits({
              checkedAt: DateTime.formatIso(now),
              reason: "probeFailed",
              message: FAILED_MESSAGE,
            }),
            undefined,
          ),
        ),
      ),
    ),
    // Sign-out removes the copied credential with the instance's own.
    clear: fs.remove(usageTokenPath, { force: true }).pipe(Effect.ignore),
  };
});
