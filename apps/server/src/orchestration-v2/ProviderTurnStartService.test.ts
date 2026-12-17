import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as GraphifyContext from "../project/GraphifyContext.ts";
import { graphifyTurnContext } from "./ProviderTurnStartService.ts";

const input = {
  projectId: ProjectId.make("project:graphify"),
  threadId: ThreadId.make("thread:graphify"),
  userText: "how does auth work",
  skip: false,
};

const graphifyReturning = (context: string | null) => {
  const queries: string[] = [];
  const service: GraphifyContext.GraphifyContext["Service"] = {
    query: () => Effect.die("unused"),
    lastInjection: () => Effect.succeed(null),
    isSlow: () => Effect.succeed(false),
    status: () => Effect.die("unused"),
    rebuild: () => Effect.die("unused"),
    turnContext: ({ query }) => {
      queries.push(query);
      return Effect.succeed(context);
    },
  };
  return { service, queries };
};

it.effect("turn start includes graph context when available", () =>
  Effect.gen(function* () {
    const { service, queries } = graphifyReturning("Graph context:\n```\nnode\n```\n");
    const context = yield* graphifyTurnContext(service, input);
    assert.include(context, "Graph context:");
    assert.deepEqual(queries, ["how does auth work"]);
  }),
);

it.effect("turn start proceeds without graph context on failure", () =>
  Effect.gen(function* () {
    const { service } = graphifyReturning(null);
    assert.strictEqual(yield* graphifyTurnContext(service, input), "");
  }),
);

it.effect("turn start skips graphify for empty prompts and skipped turns", () =>
  Effect.gen(function* () {
    const { service, queries } = graphifyReturning("Graph context:\n");
    assert.strictEqual(yield* graphifyTurnContext(service, { ...input, userText: "  " }), "");
    assert.strictEqual(yield* graphifyTurnContext(service, { ...input, skip: true }), "");
    assert.deepEqual(queries, []);
  }),
);
