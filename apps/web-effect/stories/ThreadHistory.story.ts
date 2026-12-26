import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";
import { showWholeLists } from "../testkit/Viewport.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const prompt = HtmlLocator.label("Message Timeline thread");

const userPrompt = (
  ordinal: number,
  id: string,
  text: string,
  by: { createdBy: "user" | "agent"; creationSource: "web" | "mcp" } = {
    createdBy: "user",
    creationSource: "web",
  },
) =>
  Turns.item(ordinal, {
    id,
    type: "user_message",
    messageId: `msg-${id}`,
    inputIntent: "turn_start",
    text,
    attachments: [],
    ...by,
  });

/** The draft the composer holds for thread-1, as it saves it. */
const draftText = Effect.gen(function* () {
  const draft = yield* (yield* ComposerApi.ComposerApi).loadDraft(
    threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(THREAD) }),
  );
  return Option.match(draft, { onNone: () => "", onSome: (saved) => saved.text });
});

it.effect(
  "ArrowUp recalls the user's own prompts, loading older history once and stopping at the start [#47465]",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(prompt).toExist();
      const recall = (key: "ArrowUp" | "ArrowDown") =>
        play
          .keydown(prompt, key)
          .pipe(Effect.andThen(play.expect(prompt).toExist()), Effect.andThen(draftText));

      assert.strictEqual(yield* recall("ArrowUp"), "Ship it");
      // Past the loaded page, the older history loads; another agent's prompt and the context
      // appended to the user's are not what the user typed.
      assert.strictEqual(yield* recall("ArrowUp"), "Why does this fail?");
      assert.strictEqual(yield* recall("ArrowUp"), "Add a clamp helper");
      assert.strictEqual(yield* recall("ArrowUp"), "Add a clamp helper");
      assert.strictEqual(yield* recall("ArrowDown"), "Why does this fail?");
      assert.strictEqual(yield* recall("ArrowDown"), "Ship it");
      assert.strictEqual(yield* recall("ArrowDown"), "");
      assert.strictEqual(server.threads.historyReads.length, 1);
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...clampTurn,
                    runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                    visibleTurnItems: [userPrompt(5, "user-ship", "Ship it")],
                  },
                  earlier: [
                    {
                      items: [
                        userPrompt(0, "user-1", "Add a clamp helper"),
                        userPrompt(
                          1,
                          "user-typed",
                          "Ultrathink:\nWhy does this fail?\n\n<terminal_context>\n- shell line 4:\n  boom\n</terminal_context>",
                        ),
                        userPrompt(3, "user-agent", "From another agent", {
                          createdBy: "agent",
                          creationSource: "mcp",
                        }),
                        Turns.item(4, {
                          id: "answer-1",
                          type: "assistant_message",
                          messageId: "msg-answer",
                          text: "Added clamp to src/math.ts.",
                          streaming: false,
                        }),
                      ],
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    ),
);

const command = (ordinal: number, id: string, input: string, runId = "run-1") =>
  Turns.item(ordinal, { id, type: "command_execution", input, output: "", exitCode: 0, runId });

it.effect("find loads the rows a long turn skipped, then jumps straight to an old match", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Load skipped items" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Load skipped items" })).toBeAbsent();
    yield* showWholeLists;
    // The turn's work now holds the commands the gap skipped.
    yield* play.click(HtmlLocator.role("button", { name: /^Worked for/ }));
    yield* play.expect(Locator.text("Ran 3 commands", { exact: false })).toExist();

    yield* play.press("f", { meta: true });
    yield* play.type(HtmlLocator.role("searchbox", { name: "Find in thread" }), "ancient");
    // Find searches once typing pauses.
    yield* TestClock.adjust("300 millis");
    yield* play.expect(Locator.text("2/2", { exact: false })).toExist();
    yield* play.expect(Locator.text("An ancient question", { exact: false })).toExist();
    assert.deepStrictEqual(
      server.threads.historyReads.map(({ url }) => url.searchParams.get("cursor")),
      ["gap", "page-0", "page-1", "page-2"],
    );
  }).pipe(
    Effect.provide(
      threadApp({
        url: `/local/${THREAD}`,
        primary: {
          // As apps/web, only a server that searches threads offers find.
          serverConfig: { threadFind: true },
          shell: {
            threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
          },
          threads: {
            timelines: {
              [THREAD]: {
                projection: {
                  ...clampTurn,
                  runs: [
                    Turns.run("run-0", 1, "completed", "msg-ancient"),
                    Turns.run("run-1", 2, "completed", "msg-user"),
                  ],
                  // The turn is too long to load whole: its prompt, then its latest rows.
                  visibleTurnItems: [
                    userPrompt(4, "user-1", "Add a clamp helper"),
                    command(7, "cmd-2", "cat src/math.ts"),
                    Turns.item(8, {
                      id: "answer-1",
                      type: "assistant_message",
                      messageId: "msg-answer",
                      text: "Added clamp to src/math.ts.",
                      streaming: false,
                    }),
                  ],
                },
                gap: { items: [command(5, "cmd-1", "ls src"), command(6, "cmd-test", "npm test")] },
                earlier: [
                  {
                    items: [
                      Turns.item(2, {
                        id: "answer-older",
                        type: "assistant_message",
                        messageId: "msg-older",
                        text: "An older answer",
                        streaming: false,
                        runId: "run-0",
                      }),
                    ],
                  },
                  {
                    items: [
                      Turns.item(1, {
                        id: "answer-middle",
                        type: "assistant_message",
                        messageId: "msg-middle",
                        text: "A middle answer",
                        streaming: false,
                        runId: "run-0",
                      }),
                    ],
                  },
                  {
                    items: [
                      Turns.item(0, {
                        id: "user-ancient",
                        type: "user_message",
                        messageId: "msg-ancient",
                        inputIntent: "turn_start",
                        text: "An ancient question",
                        attachments: [],
                        createdBy: "user",
                        creationSource: "web",
                        runId: "run-0",
                      }),
                    ],
                  },
                ],
              },
            },
          },
          answers: {
            // The server finds the second match in history the page hasn't loaded.
            [ORCHESTRATION_V2_WS_METHODS.searchThread]: () => ({
              snapshotSequence: 1,
              totalMatches: 2,
              activeIndex: 1,
              match: { entryId: "msg-ancient", runId: RunId.make("run-0"), occurrence: 0 },
            }),
          },
        },
      }),
    ),
  ),
);

it.effect(
  "a finished run the loaded history starts inside counts its time from when it began [#64903]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Ship it", { exact: false })).toExist();
      // Run-1 began at 0s; only its last rows, from 40s on, are loaded.
      yield* play.expect(HtmlLocator.role("button", { name: /^Worked for 45s/ })).toExist();
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: {
                    ...clampTurn,
                    runs: [
                      Turns.run("run-1", 1, "completed", "msg-user", {
                        completedAt: Turns.at(45),
                      }),
                      Turns.run("run-2", 2, "completed", "msg-ship", {
                        startedAt: Turns.at(50),
                        completedAt: Turns.at(52),
                      }),
                    ],
                    visibleTurnItems: [
                      command(40, "cmd-late", "npm test"),
                      Turns.item(45, {
                        id: "answer-1",
                        type: "assistant_message",
                        messageId: "msg-answer",
                        text: "Added clamp to src/math.ts.",
                        streaming: false,
                      }),
                      Turns.item(50, {
                        id: "user-ship",
                        type: "user_message",
                        messageId: "msg-ship",
                        inputIntent: "turn_start",
                        text: "Ship it",
                        attachments: [],
                        createdBy: "user",
                        creationSource: "web",
                        runId: "run-2",
                      }),
                      Turns.item(51, {
                        id: "answer-2",
                        type: "assistant_message",
                        messageId: "msg-shipped",
                        text: "Shipped.",
                        streaming: false,
                        runId: "run-2",
                      }),
                    ],
                  },
                  earlier: [{ items: [userPrompt(0, "user-1", "Add a clamp helper")] }],
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a listed thread the server cannot read says why instead of loading forever (#65749)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      // The sync line is held back a moment, so a quick load never flashes it.
      yield* TestClock.adjust("2 seconds");
      yield* play.expect(Locator.text("Could not load conversation", { exact: false })).toExist();
      yield* play
        .expect(Locator.text(`Failed to read thread ${THREAD}`, { exact: false }))
        .toExist();
    }).pipe(
      Effect.provide(
        threadApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { unreadable: [THREAD] },
          },
        }),
      ),
    ),
);

it.effect("a finished turn keeps the whole-second time its timer showed (#65142)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^Worked for 3s/ })).toExist();
  }).pipe(
    Effect.provide(
      threadApp({
        url: `/local/${THREAD}`,
        primary: {
          shell: {
            threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
          },
          threads: {
            timelines: {
              [THREAD]: {
                projection: {
                  ...clampTurn,
                  runs: [
                    Turns.run("run-1", 1, "completed", "msg-user", {
                      // The timer read 3s when the turn finished, 3.7s in.
                      completedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 12, 0, 3, 700)),
                    }),
                  ],
                },
              },
            },
          },
        },
      }),
    ),
  ),
);
