import {
  type HttpQuotaAccount,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  isCommandMissingCause,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Nexus has no command or documented file for plan usage. `nexus status` refreshes the record its
// own status line reads, so these shapes follow Nexus CLI 0.12 and a change must fail to decode.
// The status report and the key file also name the account, which must not reach a log or a client.
const StatusReport = Schema.Struct({
  auth: Schema.Struct({ signedIn: Schema.NullOr(Schema.Boolean) }),
});
const MintedKey = Schema.Struct({
  keyFingerprint: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
const PlanUsage = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    fetchedAt: Schema.Finite,
    sessionUsedPercent: Schema.NullOr(Schema.Finite),
    monthlyUsedPercent: Schema.NullOr(Schema.Finite),
  }),
  Schema.Struct({ status: Schema.Literal("none"), fetchedAt: Schema.Finite }),
]);

const decodeStatusReport = Schema.decodeUnknownEffect(Schema.fromJsonString(StatusReport));
const decodeMintedKey = Schema.decodeUnknownEffect(Schema.fromJsonString(MintedKey));
const decodePlanUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(PlanUsage));

// Not `credit-standing-<key>.last.json`, which describes the last failed refresh.
const PLAN_USAGE_FILE = /^credit-standing-[0-9a-f]{16}\.json$/;
// How long `nexus status` reuses a record. An older one means the refresh failed.
const PLAN_USAGE_MAX_AGE_MS = { ok: 60_000, none: 5 * 60_000 };
// Nexus replaces a record dated further ahead than this, so one that stays was not refreshed either.
const PLAN_USAGE_MAX_CLOCK_SKEW_MS = 60_000;

const NOT_REFRESHED = "Nexus could not refresh its plan usage. Try again in a minute.";
const UNREADABLE =
  "Could not read the plan usage Nexus saved. This version of the Nexus CLI may not be supported.";

const describeStatusFailure = (error: unknown): string => {
  if (isCommandMissingCause(error)) {
    return "The Nexus CLI (`nexus`) is not installed or not on PATH.";
  }
  if (Cause.isTimeoutError(error)) {
    return "Nexus did not answer within 15 seconds. Fireworks may be unreachable.";
  }
  return "Could not run the Nexus CLI.";
};

export const makeNexusUsage = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const refresh = Effect.fn("NexusUsage.refresh")(function* (environment: NodeJS.ProcessEnv) {
    const output = yield* resolveSpawnCommand("nexus", ["status", "--json"], {
      env: environment,
    }).pipe(
      Effect.flatMap((command) =>
        spawnAndCollect(
          "nexus",
          ChildProcess.make(command.command, command.args, {
            env: environment,
            shell: command.shell,
          }),
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeout("15 seconds"),
      Effect.mapError(
        (error) => new UsageLimitSourceError({ detail: describeStatusFailure(error) }),
      ),
    );
    // A signed-out Nexus reports so and exits 1, so the exit code says nothing more.
    const { auth } = yield* decodeStatusReport(output.stdout).pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
          new UsageLimitSourceError({
            detail: "Nexus returned an unreadable status. Run `nexus status` to check it.",
          }),
      ),
    );
    if (auth.signedIn === null) {
      return yield* new UsageLimitSourceError({ detail: "Could not reach Fireworks." });
    }
    if (!auth.signedIn) {
      return yield* new UsageLimitSourceError({
        detail: "Nexus is signed out. Run `nexus login` on this environment, then refresh.",
      });
    }
  });

  const readPlanUsage = Effect.fn("NexusUsage.readPlanUsage")(
    function* (environment: NodeJS.ProcessEnv, home: string) {
      const cacheRoot = environment.NEXUS_CACHE_DIR
        ? path.join(
            environment.NEXUS_CACHE_DIR,
            (yield* digest.digestHex(Digest.sha1, new TextEncoder().encode(home))).slice(0, 12),
          )
        : path.join(home, ".nexus");
      const directory = path.join(cacheRoot, "statusline-refresh");
      const readRecord = (name: string) =>
        fileSystem.readFileString(path.join(directory, name)).pipe(Effect.flatMap(decodePlanUsage));

      // A key that was pasted in, not made by browser sign-in, has no key file.
      const minted = yield* fileSystem
        .readFileString(path.join(home, ".nexus", "minted-key.json"))
        .pipe(
          Effect.flatMap(decodeMintedKey),
          Effect.catchTags({
            PlatformError: (error) =>
              error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
          }),
        );
      if (minted) {
        return yield* readRecord(`credit-standing-${minted.keyFingerprint.slice(0, 16)}.json`);
      }
      const names = (yield* fileSystem.readDirectory(directory)).filter((name) =>
        PLAN_USAGE_FILE.test(name),
      );
      const records = yield* Effect.forEach(names, (name) => Effect.option(readRecord(name)));
      const [newest] = records
        .flatMap(Option.toArray)
        .toSorted((left, right) => right.fetchedAt - left.fetchedAt);
      return (
        newest ??
        (yield* new UsageLimitSourceError({
          detail: names.length === 0 ? NOT_REFRESHED : UNREADABLE,
        }))
      );
    },
    Effect.catchTags({
      SchemaError: () => Effect.fail(new UsageLimitSourceError({ detail: UNREADABLE })),
      PlatformError: (error) =>
        Effect.fail(
          new UsageLimitSourceError({
            detail: error.reason._tag === "NotFound" ? NOT_REFRESHED : UNREADABLE,
          }),
        ),
    }),
  );

  /** Plan usage of the account Nexus is signed in to on this machine. */
  return Effect.fn("NexusUsage.read")(function* (): Effect.fn.Return<
    typeof HttpQuotaAccount.Type,
    UsageLimitSourceError
  > {
    const inherited = stripAppImageRuntimeEnv(yield* HostProcess.Environment);
    const home = inherited.HOME || (yield* HostProcess.HomeDirectory);
    // Nexus stops without HOME, which Windows does not set. Its installer uses `~/.local/bin`.
    const environment = yield* withVendorCliInstallPath(
      providerProbeEnvironment({ ...inherited, HOME: home }),
    );
    const startedAt = yield* Clock.currentTimeMillis;
    yield* refresh(environment);
    const usage = yield* readPlanUsage(environment, home);
    const age = startedAt - usage.fetchedAt;
    if (age > PLAN_USAGE_MAX_AGE_MS[usage.status] || age < -PLAN_USAGE_MAX_CLOCK_SKEW_MS) {
      return yield* new UsageLimitSourceError({ detail: NOT_REFRESHED });
    }
    if (usage.status === "none") {
      return yield* new UsageLimitSourceError({
        detail: "Nexus reports no active plan for this account.",
      });
    }
    const windows = (
      [
        { id: "session", kind: "session", label: "Session", used: usage.sessionUsedPercent },
        { id: "monthly", kind: "monthly", label: "Monthly", used: usage.monthlyUsedPercent },
      ] as const
    ).flatMap(({ used, ...window }) =>
      used === null ? [] : [{ ...window, usedPercent: clampPercent(used) }],
    );
    if (windows.length === 0) {
      return yield* new UsageLimitSourceError({
        detail: "Nexus reported no session or monthly usage for this plan.",
      });
    }
    return { id: "nexus", label: "Nexus plan", windows };
  });
});
