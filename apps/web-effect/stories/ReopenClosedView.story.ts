import { isMacPlatform } from "@t3tools/shared/keybindings";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread, WORKSPACE_FILES } from "../testkit/FakeServer.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";

const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
const reopen = { ...mod(), shift: true };
const readme = HtmlLocator.role("tab", { name: /README\.md/ });

const reopenApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-1",
    primary: {
      shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })] },
      workspace: { files: WORKSPACE_FILES },
    },
  }),
  TestGlobalEvents.layer,
);

it.effect(
  "Reopen Closed Tab brings a closed tab back on its own thread from another page, once",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "README.md" }));
      yield* play.expect(readme).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close README.md" }));
      yield* play.expect(readme).toBeAbsent();

      // On another page, the closed tab's thread opens with the tab back in front.
      yield* router.push(AppRoute.PullRequests());
      yield* play.press("t", reopen);
      yield* play.expect(readme).toExist();
      assert.strictEqual(router.location().url, "/local/thread-1");

      // Reopened, it left the list: pressing again opens nothing more.
      yield* play.press("t", reopen);
      yield* play.expect(readme).toHaveCount(1);
    }).pipe(Effect.provide(reopenApp)),
);
