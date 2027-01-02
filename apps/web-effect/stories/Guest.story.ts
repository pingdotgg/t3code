import { GuestMessageId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { PlayServers } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
// A key the agent asked the owner for, still unanswered.
const secretRequest = Turns.item(20, {
  id: "secret-stripe",
  type: "secret_request",
  label: "Stripe test key",
  reason: "",
  secretStatus: "pending",
});
const guestTurn = {
  ...clampTurn,
  visibleTurnItems: [...clampTurn.visibleTurnItems, secretRequest],
  turnItems: [...clampTurn.turnItems, secretRequest.item],
};

it.effect(
  "a guest joins from their invite and reads the thread, with their waiting message, acting on none of it",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      // The page's content sits in a main landmark, as in apps/web.
      yield* play
        .expect(Locator.inside(HtmlLocator.role("main"), HtmlLocator.label("Your name")))
        .toExist();
      yield* play.type(HtmlLocator.label("Your name"), "Ada");
      yield* play.click(HtmlLocator.role("button", { name: "Join" }));

      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role("main"),
            Locator.text("Added clamp to src/math.ts.", { exact: false }),
          ),
        )
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Load earlier turns" })).toExist();
      yield* play.expect(Locator.text("Can you add tests too?", { exact: false })).toExist();
      yield* play.expect(Locator.text("Waiting for approval", { exact: false })).toExist();
      assert.strictEqual(server.threads.projection(THREAD)?.thread.guestShare?.guestName, "Ada");
      // A guest cannot act on the thread, so no control offers to.
      yield* play
        .expect(HtmlLocator.role("button", { name: "Fork from this response" }))
        .toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Edit from here" })).toBeAbsent();
      // The owner answers a key request in the thread itself; the guest gets no form for it.
      yield* play
        .expect(Locator.text("Waiting for an answer in the original thread", { exact: false }))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Save securely" })).toBeAbsent();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Reply to this response" }))
        .toBeAbsent();
    }).pipe(
      Effect.provide(
        threadApp({
          url: "/guest#share-1.signature",
          primary: {
            shell: {
              threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: {
              timelines: {
                [THREAD]: {
                  projection: guestTurn,
                  record: {
                    guestShare: {
                      id: GuestShareId.make("share-1"),
                      host: "guest.example.test",
                      createdAt: "2026-01-01T00:00:00.000Z",
                      expiresAt: "2099-01-01T00:00:00.000Z",
                      guestName: null,
                      messages: [
                        {
                          id: GuestMessageId.make("guest-msg-1"),
                          text: "Can you add tests too?",
                          status: "pending",
                          submittedAt: "2026-01-01T00:01:00.000Z",
                          attachments: [],
                        },
                      ],
                    },
                  },
                  earlier: [
                    {
                      items: [
                        Turns.item(0, {
                          id: "user-0",
                          type: "user_message",
                          messageId: "msg-0",
                          inputIntent: "turn_start",
                          text: "Start",
                          attachments: [],
                          createdBy: "user",
                          creationSource: "web",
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
