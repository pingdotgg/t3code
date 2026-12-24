import { FEEDBACK_ORIGIN } from "@t3tools/contracts/feedbackFix";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { ProcessRunner } from "../processRunner.ts";

const readSignal = HttpClientResponse.schemaBodyJson(Schema.Struct({ pending: Schema.Boolean }));

// Only the fixed workflow on main can claim a job. No arguments or repository paths
// arrive from the network, and GitHub authentication stays with the operator's gh.
const dispatchPending = Effect.fn("FeedbackDispatch.dispatchPending")(function* () {
  const signal = yield* HttpClient.get(FEEDBACK_ORIGIN + "/dispatch").pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(readSignal),
    Effect.provideService(FetchHttpClient.RequestInit, { credentials: "omit", redirect: "error" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.timeout("15 seconds"),
  );
  if (!signal.pending) return;
  const runner = yield* ProcessRunner;
  const result = yield* runner.run({
    command: "gh",
    args: [
      "workflow",
      "run",
      "feedback.yml",
      "--repo",
      "github.com/colechristini/t3code",
      "--ref",
      "main",
    ],
    timeout: "25 seconds",
    env: { GH_PROMPT_DISABLED: "1" },
  });
  if (result.code !== 0)
    return yield* Effect.logWarning(
      "Could not start the S3 feedback workflow. Check GitHub CLI access.",
    );
  yield* Effect.sleep("2 minutes");
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FEEDBACK_DISPATCH").pipe(
      Config.withDefault(false),
      Effect.orElseSucceed(() => false),
    );
    if (!enabled) return;
    yield* dispatchPending().pipe(
      Effect.catch(() => Effect.logWarning("The S3 feedback dispatcher will retry.")),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.forkScoped,
    );
  }),
);
