import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread, WORKSPACE_FILES } from "../testkit/FakeServer.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import { makePlayApp, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { initialMemoryPullRequests } from "../testkit/fixtures/SourceControl.ts";
import { defaultWorkflowsState } from "../testkit/fixtures/Workflows.ts";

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

const APPS_WEB_CLOSED_VIEWS = `{"state":{"entries":[{"id":"closed-readme","kind":"panel-tab","threadRef":{"environmentId":"local","threadId":"thread-1"},"surface":{"id":"file:README.md","kind":"file","relativePath":"README.md","revealLine":null,"revealRequestId":1}}]},"version":3}`;

it.effect(
  "Reopen Closed Tab brings back a tab closed in apps/web, and takes it off the shared list",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* router.push(AppRoute.Usage());
      yield* play.press("t", reopen);
      yield* play.expect(readme).toExist();
      assert.strictEqual(router.location().url, "/local/thread-1");
      // The list is apps/web's too, so it no longer offers the reopened tab there.
      const { local = {} } = yield* storedLocally;
      assert.strictEqual(local["t3code:closed-views:v2"], `{"state":{"entries":[]},"version":3}`);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/",
            storage: { local: { "t3code:closed-views:v2": APPS_WEB_CLOSED_VIEWS } },
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
              },
              workspace: { files: WORKSPACE_FILES },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("Reopen Closed Tab brings back the pull request the page had open", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const tab = HtmlLocator.role("tab", { name: /#142/ });
    yield* router.push(AppRoute.PullRequests());
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    yield* play.expect(tab).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /^Close #142/ }));
    yield* play.expect(tab).toBeAbsent();

    yield* router.push(
      AppRoute.EnvironmentThread({
        params: { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") },
      }),
    );
    yield* play.press("t", reopen);
    yield* play.expect(tab).toExist();
    assert.strictEqual(router.location().route._tag, "PullRequests");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
            pullRequests: { hosted: initialMemoryPullRequests() },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("a reopen an unsaved workflow file stops leaves nothing waiting, and Leave reopens", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const leaving = Locator.text("Leave without saving? Your changes to this file are lost.", {
      exact: false,
    });
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
    yield* play.click(HtmlLocator.role("treeitem", { name: "README.md" }));
    yield* play.expect(readme).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close README.md" }));

    yield* router.push(AppRoute.Workflows());
    yield* play.click(HtmlLocator.role("button", { name: "Definitions" }));
    yield* play.click(HtmlLocator.role("button", { name: "New file" }));
    yield* play.type(HtmlLocator.label("File name"), "draft.ts");
    yield* play.click(HtmlLocator.role("button", { name: "Create" }));
    const editing = router.location().url;

    // The reopen's navigation is stopped; Cancel keeps the page and nothing waits on it.
    yield* play.press("t", reopen);
    yield* play.expect(leaving).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    yield* play.expect(leaving).toBeAbsent();
    assert.strictEqual(router.location().url, editing);

    // The tab went back into its thread's panel all the same.
    yield* router.push(
      AppRoute.EnvironmentThread({
        params: { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") },
      }),
    );
    yield* play.expect(leaving).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Leave" }));
    yield* play.expect(readme).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
            workspace: { files: WORKSPACE_FILES },
            workflows: { state: defaultWorkflowsState },
            serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, workflowsEnabled: true } },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);
