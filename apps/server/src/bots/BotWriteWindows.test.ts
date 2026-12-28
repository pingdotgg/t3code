import { assert, describe, it } from "@effect/vitest";
import { BotId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as BotWriteWindows from "./BotWriteWindows.ts";

const botId = BotId.make("bot-1");
const threadId = ThreadId.make("thread-1");
const bryant = { channel: "team-relay", id: "bryant", displayName: "Bryant" };
const casey = { channel: "team-relay", id: "casey", displayName: "Casey" };
const key = BotWriteWindows.writeWindowAskerKey;

const withWindows = <A, E>(
  body: (
    windows: BotWriteWindows.BotWriteWindows["Service"],
    audited: Ref.Ref<ReadonlyArray<string>>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const windows = yield* BotWriteWindows.make;
    const audited = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* windows.setAuditor(({ grant, toolName, toolUseId }) =>
      Ref.update(audited, (all) => [
        ...all,
        `${toolName}:${toolUseId} by window ${grant.id} for ${grant.displayName}`,
      ]),
    );
    return yield* body(windows, audited);
  });

const call = (askerKey: string, toolUseId: string) => ({
  botId,
  threadId,
  askerKey,
  toolName: "Bash",
  toolUseId,
});

describe("BotWriteWindows", () => {
  it("offers windows up to the owner's cap, and 4 hours when the owner set none", () => {
    assert.deepStrictEqual(BotWriteWindows.offeredWriteWindows(undefined), [
      "once",
      "15m",
      "1h",
      "4h",
    ]);
    assert.deepStrictEqual(BotWriteWindows.offeredWriteWindows("once"), ["once"]);
    assert.deepStrictEqual(BotWriteWindows.offeredWriteWindows("end-of-day"), [
      "once",
      "15m",
      "1h",
      "4h",
      "end-of-day",
    ]);
  });

  it.effect("after 1 hour is chosen, the operator's writes run unasked, each one audited", () =>
    withWindows((windows, audited) =>
      Effect.gen(function* () {
        assert.isFalse(yield* windows.coversCall(call(key(bryant), "tool-0")));
        const grant = yield* windows.open({
          botId,
          asker: bryant,
          choice: "1h",
          threadId,
          requestId: "request-1",
        });
        assert.isDefined(grant);
        assert.isTrue(yield* windows.coversCall(call(key(bryant), "tool-1")));
        assert.isTrue(yield* windows.coversCall(call(key(bryant), "tool-2")));
        assert.deepStrictEqual(yield* Ref.get(audited), [
          `Bash:tool-1 by window ${grant!.id} for Bryant`,
          `Bash:tool-2 by window ${grant!.id} for Bryant`,
        ]);
      }),
    ),
  );

  it.effect("asking comes back when the window runs out", () =>
    withWindows((windows) =>
      Effect.gen(function* () {
        yield* windows.open({ botId, asker: bryant, choice: "1h", threadId, requestId: "r-1" });
        yield* TestClock.adjust("59 minutes");
        assert.isTrue(yield* windows.coversCall(call(key(bryant), "tool-1")));
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* windows.coversCall(call(key(bryant), "tool-2")));
        assert.lengthOf(yield* windows.list(botId), 0);
      }),
    ),
  );

  it.effect("one operator's window never covers another operator", () =>
    withWindows((windows) =>
      Effect.gen(function* () {
        yield* windows.open({ botId, asker: bryant, choice: "4h", threadId, requestId: "r-1" });
        assert.isFalse(yield* windows.coversCall(call(key(casey), "tool-1")));
        assert.isFalse(
          yield* windows.coversCall({ ...call(key(bryant), "tool-2"), botId: BotId.make("bot-2") }),
        );
      }),
    ),
  );

  it.effect("Allow once and a repeated answer open nothing; End now ends it at once", () =>
    withWindows((windows) =>
      Effect.gen(function* () {
        assert.isUndefined(
          yield* windows.open({ botId, asker: bryant, choice: "once", threadId, requestId: "r-0" }),
        );
        const grant = yield* windows.open({
          botId,
          asker: bryant,
          choice: "15m",
          threadId,
          requestId: "r-1",
        });
        yield* TestClock.adjust("10 minutes");
        assert.isUndefined(
          yield* windows.open({ botId, asker: bryant, choice: "4h", threadId, requestId: "r-1" }),
        );
        assert.strictEqual((yield* windows.list(botId))[0]?.id, grant!.id);
        const ended = yield* windows.end(botId, (open) => open.id === grant!.id);
        assert.deepStrictEqual(
          ended.map((open) => open.id),
          [grant!.id],
        );
        assert.isFalse(yield* windows.coversCall(call(key(bryant), "tool-1")));
      }),
    ),
  );

  it.effect("covers nothing while no auditor records its writes", () =>
    Effect.gen(function* () {
      const windows = yield* BotWriteWindows.make;
      yield* windows.open({ botId, asker: bryant, choice: "1h", threadId, requestId: "r-1" });
      assert.isFalse(yield* windows.coversCall(call(key(bryant), "tool-1")));
      yield* windows.setAuditor(() => Effect.die("disk full"));
      assert.isFalse(yield* windows.coversCall(call(key(bryant), "tool-2")));
    }),
  );
});
