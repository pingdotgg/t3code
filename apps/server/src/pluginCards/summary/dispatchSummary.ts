import {
  type PluginDispatchSummary,
  PluginSummaryAllowance,
  PluginSummaryAttention,
  PluginSummaryMachine,
  PluginSummaryPauseCandidate,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberHandle from "effect/FiberHandle";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { decodeVersionedDpJson, locateDp, runDpJson } from "../runs/dpCommand.ts";

const UnprojectedRows = Schema.NullOr(Schema.Array(Schema.Unknown));
const DpSummaryJson = Schema.Struct({
  generated_at: Schema.String.check(
    Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
  ),
  hub: Schema.Struct({ machine: Schema.String, account: Schema.String }),
  attention: Schema.NullOr(Schema.Array(PluginSummaryAttention)),
  needs_you: UnprojectedRows,
  pairs: UnprojectedRows,
  work: Schema.NullOr(
    Schema.Array(Schema.Struct({ running: UnprojectedRows, queued: UnprojectedRows })),
  ),
  allowance: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        account_uuid: PluginSummaryAllowance.fields.accountUuid,
        organization_name: PluginSummaryAllowance.fields.organizationName,
        used_percentage: PluginSummaryAllowance.fields.usedPercentage,
        resets_at: PluginSummaryAllowance.fields.resetsAt,
        forecast: Schema.Struct({
          state: PluginSummaryAllowance.fields.forecast,
          runs_out_at: PluginSummaryAllowance.fields.runsOutAt,
        }),
        warning: PluginSummaryAllowance.fields.warning,
        hours_left: PluginSummaryAllowance.fields.hoursLeft,
      }),
    ),
  ),
  pause_candidates: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        machine: PluginSummaryPauseCandidate.fields.machine,
        account: PluginSummaryPauseCandidate.fields.account,
        initiative: PluginSummaryPauseCandidate.fields.initiative,
        usd_per_hour: PluginSummaryPauseCandidate.fields.usdPerHour,
        command: PluginSummaryPauseCandidate.fields.command,
      }),
    ),
  ),
  machines: Schema.NullOr(Schema.Array(PluginSummaryMachine)),
});

interface SummaryIdentity {
  readonly machine: string;
  readonly account: string;
}

export function toPluginSummary(
  doc: typeof DpSummaryJson.Type,
  identity: SummaryIdentity | null,
): PluginDispatchSummary {
  let running = 0;
  let queued = 0;
  for (const row of doc.work ?? []) {
    running += row.running?.length ?? 0;
    queued += row.queued?.length ?? 0;
  }
  return {
    hub: doc.hub,
    isHub:
      identity !== null &&
      doc.hub.machine === identity.machine &&
      doc.hub.account === identity.account,
    generatedAt: doc.generated_at,
    attention: (doc.attention ?? []).slice(0, 50),
    allowance: (doc.allowance ?? []).map((row) => ({
      accountUuid: row.account_uuid,
      organizationName: row.organization_name,
      usedPercentage: row.used_percentage,
      resetsAt: row.resets_at,
      forecast: row.forecast.state,
      runsOutAt: row.forecast.runs_out_at,
      warning: row.warning,
      hoursLeft: row.hours_left,
    })),
    pauseCandidates: (doc.pause_candidates ?? []).slice(0, 10).map((row) => ({
      machine: row.machine,
      account: row.account,
      initiative: row.initiative,
      usdPerHour: row.usd_per_hour,
      command: row.command,
    })),
    counts: {
      needsYou: doc.needs_you?.length ?? 0,
      openPairs: doc.pairs?.length ?? 0,
      running,
      queued,
    },
    machines: doc.machines ?? [],
  };
}

const summaryContent = ({ generatedAt: _, ...content }: PluginDispatchSummary) => content;
const timestampStepMs = Duration.toMillis(Duration.minutes(5));

const read = Effect.fn("DispatchSummary.read")(function* (refresh: boolean) {
  const dp = yield* locateDp;
  if (dp === null) return { kind: "missing" } as const;
  const args = ["summary", "show", "--json"];
  if (!refresh) args.push("--no-refresh");
  return yield* runDpJson(
    dp,
    args,
    (stdout) => decodeVersionedDpJson(stdout, "dp-summary", DpSummaryJson),
    { timeout: Duration.seconds(refresh ? 60 : 20) },
  );
});

const toMillis = (input: Duration.Input) => Duration.toMillis(Duration.fromInputUnsafe(input));

export const makeDispatchSummary = Effect.fn("DispatchSummary.make")(function* (options: {
  readonly pollInterval?: Duration.Input;
  readonly refreshInterval?: Duration.Input;
  readonly keepLastGood?: Duration.Input;
  readonly identity?: SummaryIdentity;
}) {
  const account = yield* HostProcess.Username;
  const hostname = yield* HostProcess.Hostname;
  const identity =
    options.identity ??
    (account === null
      ? null
      : {
          machine: hostname.split(".")[0]!,
          account,
        });
  const pollMs = toMillis(options.pollInterval ?? "1 minute");
  const refreshMs = toMillis(options.refreshInterval ?? "10 minutes");
  const keepMs = toMillis(options.keepLastGood ?? "30 minutes");
  const clock = yield* Clock.Clock;
  const nowMs = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
  // A first read can settle before PluginCards finishes subscribing to the signal.
  const signals = yield* PubSub.sliding<void>({ capacity: 1, replay: 1 });
  const expiry = yield* FiberHandle.make<void>();
  let published: PluginDispatchSummary | null = null;
  let lastSuccessAt: number | null = null;
  let failure: "missing" | "incompatible" | "unknown-command" | "failed" | null = null;

  const publish = Effect.fn("DispatchSummary.publish")(function* (
    next: PluginDispatchSummary | null,
  ) {
    published = next;
    yield* PubSub.publish(signals, undefined);
  });

  yield* Effect.gen(function* () {
    let nextPollAt = nowMs();
    let nextRefreshAt = Infinity;
    while (true) {
      const startedAt = nowMs();
      const refresh = nextRefreshAt < nextPollAt;
      if (refresh) {
        nextRefreshAt = startedAt + refreshMs;
      } else {
        nextPollAt = startedAt + pollMs;
      }

      const result = yield* read(refresh);
      if (result.kind === "ok") {
        failure = null;
        lastSuccessAt = nowMs();
        yield* FiberHandle.clear(expiry);
        const next = toPluginSummary(result.value, identity);
        if (!next.isHub) {
          nextRefreshAt = Infinity;
        } else if (nextRefreshAt === Infinity) {
          nextRefreshAt = lastSuccessAt;
        }
        if (
          published === null ||
          !Equal.equals(summaryContent(published), summaryContent(next)) ||
          Date.parse(next.generatedAt) - Date.parse(published.generatedAt) >= timestampStepMs
        ) {
          yield* publish(next);
        }
      } else {
        const reason =
          result.kind === "failed" && result.code === "unknown_command"
            ? "unknown-command"
            : result.kind;
        if (reason !== failure) {
          failure = reason;
          yield* Effect.logWarning("dp summary is unavailable", { reason });
        }
        if (reason !== "failed") {
          nextPollAt = nowMs() + refreshMs;
          nextRefreshAt = Infinity;
        }
        if (lastSuccessAt !== null && published !== null) {
          const remaining = lastSuccessAt + keepMs - nowMs();
          yield* FiberHandle.run(
            expiry,
            Effect.sleep(Duration.millis(remaining)).pipe(Effect.andThen(publish(null))),
            { onlyIfMissing: true },
          );
        }
      }

      yield* Effect.sleep(Duration.millis(Math.min(nextPollAt, nextRefreshAt) - nowMs()));
    }
  }).pipe(Effect.withSpan("DispatchSummary.poll"), Effect.forkScoped({ startImmediately: true }));

  return { current: Effect.sync(() => published), changes: Stream.fromPubSub(signals) };
});
