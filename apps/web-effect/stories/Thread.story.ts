import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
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
    yield* play.expect(Locator.text("I need a key to call it.")).toExist();
    yield* play.expect(Locator.text("Set up the repo")).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Load earlier turns" }));
    yield* play.expect(Locator.text("The repo is set up.")).toExist();
    assert.deepStrictEqual(server.threads.historyReads, [{ threadId: THREAD, cursor: "page-0" }]);

    yield* play.type(HtmlLocator.label("OpenAI API key"), "sk-test");
    yield* play.click(HtmlLocator.role("button", { name: "Save securely" }));
    // The server settles the request in the timeline, and the card says so.
    yield* play.expect(Locator.text("Saved securely and kept private")).toExist();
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
