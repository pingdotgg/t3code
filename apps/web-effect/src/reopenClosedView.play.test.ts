import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";

import { AppNoDeps } from "./components/App.ts";
import { AppMessage } from "./components/app/appSchema.ts";
import { writeClosedViews } from "./components/panel/closedViews.ts";
import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

it.effect(
  "Reopen Closed Tab brings a tab back on its own thread from another page, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const readme = HtmlLocator.role("tab", { name: /README\.md/ });

      yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
      play.root.send(AppMessage.RequestedOpenFile({ path: "README.md", line: 1 }));
      yield* play.expect(readme).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close README.md" }));
      yield* play.expect(readme).toBeAbsent();

      // On another page, the closed tab's thread opens with the tab back in front.
      yield* router.push(AppRoute.Usage());
      yield* play.press("t", { meta: true, shift: true });
      yield* play.expect(readme).toExist();
      assert.strictEqual(router.location().url, "/local/thread-1");

      // Reopened, it left the list: pressing again opens nothing more.
      yield* play.press("t", { meta: true, shift: true });
      yield* play.expect(readme).toHaveCount(1);
    }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect("Reopen Closed Tab brings back the pull request the page had open, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const tab = HtmlLocator.role("tab", { name: /#142/ });

    yield* router.push(AppRoute.PullRequests());
    yield* play.click(
      HtmlLocator.role("button", {
        name: "#142 feat(web-effect): port T3 Code web app to @effect/ui",
      }),
    );
    yield* play.expect(tab).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /^Close #142/ }));
    yield* play.expect(tab).toBeAbsent();

    yield* router.push(AppRoute.Usage());
    yield* play.press("t", { meta: true, shift: true });
    yield* play.expect(tab).toExist();
    assert.strictEqual(router.location().route._tag, "PullRequests");
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect("a reopen an unsaved workflow file stops leaves nothing waiting, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const readme = HtmlLocator.role("tab", { name: /README\.md/ });
    const leaving = Locator.text("Leave without saving? Your changes to this file are lost.");

    yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
    play.root.send(AppMessage.RequestedOpenFile({ path: "README.md", line: 1 }));
    yield* play.expect(readme).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close README.md" }));

    yield* router.push(AppRoute.Workflows());
    yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
    yield* play.click(HtmlLocator.role("button", { name: "New file" }));
    yield* play.type(HtmlLocator.label("File name"), "draft.ts");
    yield* play.click(HtmlLocator.role("button", { name: "Create" }));
    const editing = router.location().url;

    // The reopen's navigation is stopped; Stay keeps the page and nothing waits on it.
    yield* play.press("t", { meta: true, shift: true });
    yield* play.expect(leaving).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    yield* play.expect(leaving).toBeAbsent();
    assert.strictEqual(router.location().url, editing);

    // The tab went back into its thread's panel, as apps/web's store holds it.
    yield* router.push(
      AppRoute.EnvironmentThread({
        params: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread-1") },
      }),
    );
    yield* play.expect(leaving).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Leave" }));
    yield* play.expect(readme).toExist();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect("a reopen whose thread could not be read toasts, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const registry = yield* AtomRegistry.AtomRegistry;
    yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
    // A tab of a thread the list leaves out: its family is read first, and the read fails here.
    writeClosedViews(registry, () => [
      {
        _tag: "PanelTab",
        id: "unlisted-readme",
        owner: {
          _tag: "Thread",
          environmentId: EnvironmentId.make("local"),
          threadId: ThreadId.make("thread-unlisted"),
        },
        surface: { id: "file:README.md", kind: "file", path: "README.md", revealLine: 1 },
      },
    ]);

    yield* play.press("t", { meta: true, shift: true });
    yield* play.expect(HtmlLocator.role("dialog", { name: "Could not reopen view" })).toExist();
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);
