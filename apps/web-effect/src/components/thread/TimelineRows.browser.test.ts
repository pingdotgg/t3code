import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import { thread } from "../../../testkit/FakeServer.ts";
import * as Turns from "../../../testkit/fixtures/Turns.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

const THREAD = "thread-1";
const { thread: _thread, ...firstTurn } = Turns.projection;
const mention = Turns.item(4, {
  id: "user-2",
  type: "user_message",
  messageId: "msg-user-2",
  inputIntent: "turn_start",
  text: "Ask model:codex/gpt-5 to review it",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
});
// The minimap shows from a thread's second message.
const twoTurns = {
  ...firstTurn,
  visibleTurnItems: [...firstTurn.visibleTurnItems, mention],
  turnItems: [...firstTurn.visibleTurnItems, mention].map((row) => row.item),
};

it.live(
  "the minimap preview reads a model the server config knows as its slug, as apps/web (#69244)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
      const strip = () =>
        container.querySelector<HTMLElement>('button[aria-label^="Jump to message: Ask"]');
      yield* Effect.promise(() => expect.poll(strip, { timeout: 30_000 }).not.toBeNull());
      strip()!.dispatchEvent(new PointerEvent("pointerenter"));
      yield* Effect.promise(() =>
        expect
          .poll(() => strip()?.getAttribute("aria-label"))
          .toBe("Jump to message: Ask gpt-5 to review it"),
      );
    }).pipe(
      Effect.provide(
        makeBrowserApp({
          url: `/local/${THREAD}`,
          primary: {
            shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Minimap" })] },
            threads: { timelines: { [THREAD]: { projection: twoTurns } } },
          },
        }).pipe(Layer.merge(appHostLayer)),
      ),
    ),
);
