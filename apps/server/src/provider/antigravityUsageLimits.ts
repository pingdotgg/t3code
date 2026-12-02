import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const WINDOWS = {
  "5h": { kind: "session", label: "5-hour", windowDurationMins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", windowDurationMins: 7 * 24 * 60 },
} as const;

const SIGN_IN_PROMPT = "Authentication required";
export const SIGNED_OUT = "signedOut";

const UsageOutput = Schema.Struct({
  num_turns: Schema.Number,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          buckets: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              window: Schema.String,
              remaining_fraction: Schema.Number,
              reset_time: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

const poolLabel = (id: string) =>
  id.startsWith("gemini-") ? "Gemini" : id.startsWith("3p-") ? "Claude & GPT" : undefined;

/** Windows from `antigravity -p /usage --output-format json`, or undefined when it is not that. */
export function antigravityUsageWindows(
  stdout: string,
): ReadonlyArray<ServerProviderUsageWindow> | undefined {
  const output = Option.getOrUndefined(decodeUsageOutput(stdout));
  // A usage read that ran a turn spent quota; never trust it as a quota report.
  if (output === undefined || output.num_turns !== 0) return undefined;
  return output.command.data.groups.flatMap((group) =>
    group.buckets.flatMap((bucket): ReadonlyArray<ServerProviderUsageWindow> => {
      const window = WINDOWS[bucket.window as keyof typeof WINDOWS];
      const pool = poolLabel(bucket.id);
      if (!window || !pool || !Number.isFinite(bucket.remaining_fraction)) return [];
      const reset = Option.getOrUndefined(DateTime.make(bucket.reset_time ?? ""));
      // An unused pool reports the Unix epoch instead of a reset time.
      const resetsAt =
        reset && DateTime.toEpochMillis(reset) > 0 ? DateTime.formatIso(reset) : undefined;
      return [
        {
          id: bucket.id,
          label: `${pool} · ${window.label}`,
          kind: window.kind,
          usedPercent: (1 - Math.max(0, Math.min(1, bucket.remaining_fraction))) * 100,
          windowDurationMins: window.windowDurationMins,
          ...(resetsAt ? { resetsAt } : {}),
        },
      ];
    }),
  );
}

/** Reads limits through the CLI's supported `/usage` command, which runs no model turn. */
export const readAntigravityUsageLimits = Effect.fn("readAntigravityUsageLimits")(function* (
  command: ChildProcess.Command,
): Effect.fn.Return<
  ServerProviderUsageLimits | typeof SIGNED_OUT,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const read = Effect.gen(function* () {
    const child = yield* spawner.spawn(command);
    const sawSignInPrompt = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((text) => text.includes(SIGN_IN_PROMPT)),
      Stream.runHead,
      Effect.map(Option.isSome),
      Effect.forkScoped,
    );
    const output = Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
        child.exitCode,
        Fiber.join(sawSignInPrompt),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(([stdout, _exitCode, signedOut]) =>
        signedOut ? SIGN_IN_PROMPT : stdout.truncated ? undefined : stdout.text,
      ),
    );
    // Signed out, the CLI may wait for a browser sign-in until killed.
    const waitingForSignIn = Fiber.join(sawSignInPrompt).pipe(
      Effect.flatMap((signedOut) => (signedOut ? Effect.succeed(SIGN_IN_PROMPT) : Effect.never)),
    );
    return yield* Effect.raceFirst(output, waitingForSignIn);
  }).pipe(Effect.scoped, Effect.timeoutOption("30 seconds"), Effect.option);
  const stdout = Option.getOrUndefined(Option.flatten(yield* read));
  if (stdout === SIGN_IN_PROMPT) return SIGNED_OUT;
  const windows = stdout === undefined ? undefined : antigravityUsageWindows(stdout);
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return windows === undefined || windows.length === 0
    ? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })
    : makeUsageLimits({ checkedAt, windows });
});
