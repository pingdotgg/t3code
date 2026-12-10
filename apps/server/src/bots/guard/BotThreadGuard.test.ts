import { BotId, IsoDateTime, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import { makeMemory } from "./BotThreadGuard.ts";

it.effect("S21 a Bot Run can stop its active worker but cannot settle it", () =>
  Effect.gen(function* () {
    const botId = BotId.make("fixture-bot");
    const run = ThreadId.make("fixture-run");
    const worker = ThreadId.make("fixture-worker");
    const at = IsoDateTime.make("2026-12-09T00:00:00.000Z");
    const guard = yield* makeMemory({
      bots: [],
      links: [
        { botId, threadId: run, relation: "run", at },
        { botId, threadId: worker, relation: "launched", at },
      ],
    });
    expect(yield* guard.actingBot(run)).toBe(botId);
    expect(yield* guard.actingBot(worker)).toBeNull();
    yield* guard.check(botId, worker, "stop");
    expect(yield* Effect.flip(guard.check(botId, worker, "end"))).toMatchObject({
      _tag: "BotThreadRunningError",
      threadId: worker,
    });
  }).pipe(Effect.provide(McpToolAccessTestkit.liveThreadsLayer)),
);
