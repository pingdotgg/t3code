import * as NodeModule from "node:module";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  eligibleForRecall,
  measureRecallCandidates,
  RECALL_MESSAGE_CHARS,
  type RecallFactText,
  type TermStats,
} from "./recallRelevance.ts";

export const RECALL_PLAN_MAX_CANDIDATES = 1_000;
const fraction = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const decodeInput = Schema.decodeUnknownEffect(
  Schema.Struct({
    operation: Schema.Literal("recall"),
    candidates: Schema.Array(
      Schema.Struct({
        queryCoverage: fraction,
        factCoverage: fraction,
        matches: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: RECALL_MESSAGE_CHARS })),
        longCjkMatch: Schema.Boolean,
        restated: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(RECALL_PLAN_MAX_CANDIDATES)),
  }),
);
const decodeDecisions = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ index: Schema.Int, eligible: Schema.Boolean })),
);

class RecallPlanError extends Schema.TaggedError<RecallPlanError>()("RecallPlanError", {
  reason: Schema.Literals(["unavailable", "invalid-output"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

// Node caches CommonJS containers. Reinitializing one requires the identical share scope.
const noShares = Object.freeze({});
const callable = Schema.declare((value): value is (input: unknown) => unknown =>
  Predicate.isFunction(value),
);
const decodeContainer = Schema.decodeUnknownSync(Schema.Struct({ init: callable, get: callable }));
const decodePlanner = Schema.decodeUnknownSync(Schema.Struct({ planMemory: callable }));

export const selectedRecallPlan = Effect.gen(function* () {
  const entry = (yield* HostProcess.Environment).T3CODE_PROJECT_MEMORY_PLAN;
  if (entry === undefined) return undefined;
  const path = yield* Path.Path;
  const load = yield* Effect.cachedWithTTL(
    Effect.tryPromise({
      try: async (signal) => {
        if (!path.isAbsolute(entry) || path.extname(entry) !== ".cjs")
          throw new Error("Expected an absolute Node container path.");
        const require = NodeModule.createRequire(import.meta.url);
        const container = decodeContainer(require(entry));
        await container.init(noShares);
        signal.throwIfAborted();
        const factory = await container.get("./t3/project-memory-plan/v1");
        signal.throwIfAborted();
        if (!Predicate.isFunction(factory)) throw new Error("Missing memory plan factory.");
        return decodePlanner(factory()).planMemory;
      },
      catch: (cause) => new RecallPlanError({ reason: "unavailable", cause }),
    }),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  );

  return Effect.fn("ProjectKnowledge.planRecall")(function* <Fact extends RecallFactText>(
    query: string,
    facts: ReadonlyArray<Fact>,
    stats: TermStats,
  ) {
    const planMemory = yield* load;
    const measured = measureRecallCandidates(query, facts, stats);
    const input = yield* decodeInput({
      operation: "recall",
      // Summing the same weights in fact and query order can round a full match above one.
      candidates: measured.map((row) => ({ ...row, factCoverage: Math.min(1, row.factCoverage) })),
    });
    const result = yield* Effect.tryPromise({
      try: async () => planMemory(input),
      catch: (cause) => new RecallPlanError({ reason: "unavailable", cause }),
    });
    if (!Array.isArray(result) || result.length !== facts.length)
      return yield* new RecallPlanError({ reason: "invalid-output" });
    const decisions = yield* decodeDecisions(result);
    const seen = new Set<number>();
    for (const { index, eligible } of decisions) {
      const row = measured[index];
      if (!row || seen.has(index) || (eligible && !eligibleForRecall(row)))
        return yield* new RecallPlanError({ reason: "invalid-output" });
      seen.add(index);
    }
    return decisions.map(({ index, eligible }) => ({ fact: facts[index]!, passes: eligible }));
  });
});
