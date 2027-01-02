import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { AppRoute } from "../src/routes.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
import { edited } from "../testkit/ComposerHost.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const THREAD = "thread-1";
const item = (ordinal: number, fields: Timeline.TurnItemFields) =>
  Timeline.item(THREAD, ordinal, fields);
const userItem = (ordinal: number, id: string, messageId: string, text: string) =>
  item(ordinal, {
    id,
    type: "user_message",
    messageId,
    inputIntent: "turn_start",
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  });
const answerItem = (ordinal: number, id: string, text: string) =>
  item(ordinal, {
    id,
    type: "assistant_message",
    messageId: `${id}-message`,
    text,
    streaming: false,
  });

/** A finished turn whose agent asks for a key, after an older turn the page has not loaded. */
const askingForAKey = {
  projection: {
    runs: [Timeline.run(THREAD, "run-1", 1, "completed", "msg-user")],
    messages: [Timeline.userMessage(THREAD, "msg-user", "run-1", "Call the OpenAI API")],
    visibleTurnItems: [
      userItem(10, "user-1", "msg-user", "Call the OpenAI API"),
      answerItem(11, "answer-1", "I need a key to call it."),
      item(12, {
        id: "secret-1",
        type: "secret_request",
        label: "OpenAI API key",
        reason: "Needed to call the API.",
        secretStatus: "pending",
      }),
    ],
  },
  earlier: [
    {
      items: [
        userItem(0, "user-0", "msg-older", "Set up the repo"),
        answerItem(1, "answer-0", "The repo is set up."),
      ],
      messages: [Timeline.userMessage(THREAD, "msg-older", "run-0", "Set up the repo")],
    },
  ],
};

const threadApp = Layer.merge(
  makePlayApp({
    url: `/local/${THREAD}`,
    primary: { threads: { timelines: { [THREAD]: askingForAKey } } },
  }),
  ImageLightbox.layer,
);

it.effect("answers a secret request and loads earlier history", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("I need a key to call it.", { exact: false })).toExist();
    yield* play.expect(Locator.text("Set up the repo", { exact: false })).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Load earlier turns" }));
    yield* play.expect(Locator.text("The repo is set up.", { exact: false })).toExist();
    assert.deepStrictEqual(
      server.threads.historyReads.map(({ params, url }) => [
        params.threadId,
        url.searchParams.get("cursor"),
      ]),
      [[THREAD, "page-0"]],
    );

    yield* play.type(HtmlLocator.label("OpenAI API key"), "sk-test");
    yield* play.click(HtmlLocator.role("button", { name: "Save securely" }));
    // The server settles the request in the timeline, and the card says so.
    yield* play.expect(Locator.text("Saved securely and kept private", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.label("OpenAI API key")).toBeAbsent();
    assert.deepStrictEqual(server.secrets.answered, [
      {
        threadId: ThreadId.make(THREAD),
        turnItemId: TurnItemId.make("secret-1"),
        answer: { type: "save", secret: "sk-test" },
      },
    ]);
  }).pipe(Effect.provide(threadApp)),
);

/** A thread with one answered turn. */
const answered = (threadId: string, prompt: string, answer: string) => ({
  projection: {
    runs: [Timeline.run(threadId, `${threadId}-run-1`, 1, "completed", `${threadId}-msg`)],
    messages: [Timeline.userMessage(threadId, `${threadId}-msg`, `${threadId}-run-1`, prompt)],
    visibleTurnItems: [
      Timeline.item(threadId, 10, {
        id: `${threadId}-user`,
        type: "user_message",
        runId: `${threadId}-run-1`,
        messageId: `${threadId}-msg`,
        inputIntent: "turn_start",
        text: prompt,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
      Timeline.item(threadId, 11, {
        id: `${threadId}-answer`,
        type: "assistant_message",
        runId: `${threadId}-run-1`,
        messageId: `${threadId}-reply`,
        text: answer,
        streaming: false,
      }),
    ],
  },
});

it.effect("a thread left for another keeps its own turns while the other is sent a message", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Called it.", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /^Port the sidebar/ }));
    yield* play.expect(Locator.text("Ported it.", { exact: false })).toExist();
    yield* play.mounted(MountPromptEditor, edited("And the tests?"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    // The server's echo of the send reaches thread-2's view, as its own new turn, and the
    // sidebar sees the run it started.
    yield* play.expect(Locator.text("And the tests?", { exact: false })).toExist();
    yield* play
      .expect(
        Locator.inside(
          HtmlLocator.role("button", { name: /^Port the sidebar/ }),
          Locator.text("Working", { exact: false }),
        ),
      )
      .toExist();
    assert.deepStrictEqual(
      (yield* PlayServers).primary.threads.streams.payloads.map((opened) => opened.threadId),
      [THREAD, "thread-2"],
    );
    yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
    yield* play.expect(Locator.text("Call the API", { exact: false })).toExist();
    yield* play.expect(Locator.text("Called it.", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      Layer.merge(
        makePlayApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: {
              threads: [
                thread({ id: THREAD, projectId: "proj-1" }),
                thread({ id: "thread-2", projectId: "proj-1", title: "Port the sidebar" }),
              ],
            },
            threads: {
              timelines: {
                [THREAD]: answered(THREAD, "Call the API", "Called it."),
                "thread-2": answered("thread-2", "Port it", "Ported it."),
              },
            },
          },
        }),
        ImageLightbox.layer,
      ),
    ),
  ),
);

it.effect(
  "an open thread the list removes before its own load hears of it closes, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const router = yield* Router.Router;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("I need a key to call it.", { exact: false })).toExist();

      // Archived while the list catches up after a connection was replaced: the list says so
      // before the thread's own load does.
      server.shell.removeRow(THREAD);
      yield* TestHost.settle;
      // It leaves for a new thread in its project, as a deleted one does.
      assert.match(router.location().url, /^\/draft\//);
    }).pipe(Effect.provide(threadApp)),
);
