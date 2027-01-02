import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as TestMediaQueries from "effect/ui/html/testing/TestMediaQueries";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";

import { AppNoDeps } from "../src/components/App.ts";
import { AppMessage } from "../src/components/app/appSchema.ts";
import { withRightPanelOpen } from "../src/components/app/appState.ts";
import { rightPanelStoreAtom } from "../src/components/panel/rightPanelStore.ts";
import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import type { PromptEditorEvent } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { AppRoute } from "../src/routes.ts";
import { project, thread, WORKSPACE_FILES } from "../testkit/FakeServer.ts";
import { nextEditReport } from "../testkit/ComposerHost.ts";
import { makePlayApp, PlayServers, type PlayAppOptions } from "../testkit/PlayApp.ts";

const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
const button = (name: string) => HtmlLocator.role("button", { name });
const localThread = HtmlLocator.role("button", { name: /^Try Effect UI/ });
const remoteThread = HtmlLocator.role("button", { name: /^Remote work/ });
const findBox = HtmlLocator.role("searchbox", { name: "Find in thread" });
const REMOTE = EnvironmentId.make("remote-env");

const app = (options: PlayAppOptions = {}) =>
  Layer.mergeAll(makePlayApp(options), TestGlobalEvents.layer);

// Both machines have a thread-1 in a proj-1; only the route tells them apart.
const twoMachines = (url: string): PlayAppOptions => ({
  url,
  primary: { serverConfig: { threadFind: true }, workspace: { files: WORKSPACE_FILES } },
  saved: [
    {
      environmentId: REMOTE,
      label: "Build box",
      serverConfig: { threadFind: true },
      shell: {
        projects: [
          project({ id: "proj-1", title: "build-box-app", workspaceRoot: "/srv/build-box-app" }),
        ],
        threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Remote work" })],
      },
    },
  ],
});

const edited = (value: string): PromptEditorEvent => ({
  _tag: "Edited",
  seq: nextEditReport(),
  value,
  cursor: value.length,
  textChanged: true,
});

it.effect("closing Settings steps back to the page it opened over, adding no Back stop", () => {
  const history = Router.memoryHistory("/");
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.click(localThread);
    assert.strictEqual(router.location().url, "/local/thread-1");

    yield* play.click(button("Settings"));
    yield* play.click(button("Archive"));
    // Picking a section replaces Settings' entry, as apps/web's settings nav.
    assert.deepStrictEqual(history.entries().slice(1), ["/local/thread-1", "/settings/archived"]);
    yield* play.click(button("Close settings"));
    // The test host runs no mounts, so the dialog never reports its exit: App hears it here.
    play.root.send(AppMessage.RequestedCloseAppModal());
    yield* play.expect(button("Close settings")).toBeAbsent();
    assert.strictEqual(router.location().url, "/local/thread-1");
    assert.deepStrictEqual(history.entries().slice(1), ["/local/thread-1"]);
  }).pipe(Effect.provide(app({ history })));
});

it.effect(
  "keys pressed as Settings opens over a thread stay out of its draft, as apps/web (#69879)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const prompt = Locator.attr("data-composer-prompt", "true");
      const inertPrompt = Locator.inside(Locator.attr("inert"), prompt);
      yield* play.expect(prompt).toExist();
      yield* play.expect(inertPrompt).toBeAbsent();
      // Safari types at the text cursor, not at the focus, so the prompt itself goes inert.
      yield* router.push(AppRoute.SettingsSection({ params: { section: "general" } }));
      yield* play.expect(inertPrompt).toExist();
      yield* play.click(button("Close settings"));
      play.root.send(AppMessage.RequestedCloseAppModal());
      yield* play.expect(button("Close settings")).toBeAbsent();
      yield* play.expect(inertPrompt).toBeAbsent();
    }).pipe(Effect.provide(app({ url: "/local/thread-1" }))),
);

it.effect(
  "closing Settings on the document's first entry leaves it a Forward stop that stays closed",
  () => {
    const history = Router.memoryHistory("/local/thread-1");
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(localThread).toExist();
      yield* router.push(AppRoute.SettingsSection({ params: { section: "general" } }));
      yield* play.click(button("Close settings"));
      play.root.send(AppMessage.RequestedCloseAppModal());
      yield* play.expect(button("Close settings")).toBeAbsent();
      // Back to the thread's own entry; stepping before it would leave this document.
      assert.strictEqual(router.location().url, "/local/thread-1");
      assert.strictEqual(history.index(), 0);
      yield* router.forward;
      assert.strictEqual(router.location().url, "/local/thread-1");
      yield* play.expect(button("Close settings")).toBeAbsent();
    }).pipe(Effect.provide(app({ url: "/local/thread-1", history })));
  },
);

it.effect(
  "Back after Start from the Settings importer skips Settings, as apps/web (#57692)",
  () => {
    const history = Router.memoryHistory("/");
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.click(localThread);
      assert.strictEqual(router.location().url, "/local/thread-1");

      yield* router.push(AppRoute.SettingsSection({ params: { section: "about" } }));
      yield* router.navigate("/welcome#agents:local");
      // Settings' entry gives way to the page Start opens.
      const reopened = yield* router.changes.pipe(
        Stream.filter((location) => location.index === 2 && location.action === "push"),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      // The importer's Start replaces its entry, as Welcome's finish does.
      yield* router.replace(AppRoute.Home());
      yield* Fiber.join(reopened);
      assert.deepStrictEqual(history.entries().slice(1, 2), ["/local/thread-1"]);
      assert.strictEqual(history.entries().length, 3);
      yield* router.back;
      assert.strictEqual(router.location().url, "/local/thread-1");
      yield* play.expect(button("Close settings")).toBeAbsent();
      yield* play.expect(localThread).toExist();
    }).pipe(Effect.provide(app({ history })));
  },
);

it.effect("an empty workspace after Welcome asks what to work on, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("What should we work on?", { exact: false })).toExist();
    // Without a scratch root there is nothing to start without a project in.
    yield* play.expect(button("Start without a project")).toBeAbsent();
    assert.strictEqual((yield* Router.Router).location().url, "/");
    yield* play.click(Locator.inside(HtmlLocator.role("main"), button("Add project")));
    yield* play.expect(HtmlLocator.role("dialog")).toExist();
  }).pipe(
    Effect.provide(
      app({
        storage: {
          local: {
            "t3code:client-settings:v1": `{"onboardingCompletedAt":"2026-12-01T00:00:00.000Z"}`,
          },
        },
        primary: { shell: { projects: [], threads: [] } },
      }),
    ),
  ),
);

it.effect(
  "apps/web's older /threads/ link opens its thread with the copied prompt (#51349), and a prompt of hidden characters is refused",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(Locator.text("Prompt added from a link", { exact: false })).toExist();
      assert.strictEqual(router.location().url, "/local/thread-1");

      yield* router.push(
        AppRoute.EnvironmentThread({
          params: {
            environmentId: EnvironmentId.make("local"),
            threadId: ThreadId.make("thread-1"),
          },
          search: { prompt: "​​" },
        }),
      );
      yield* play
        .expect(Locator.text("Could not open the linked prompt", { exact: false }))
        .toExist();
      assert.strictEqual(router.location().url, "/local/thread-1");
    }).pipe(Effect.provide(app({ url: "/threads/local/thread-1?prompt=Review%20the%20diff" }))),
);

it.effect("/settings opens General at its own URL, and an unknown section is not found", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Page not found", { exact: false })).toExist();
    yield* router.push(AppRoute.Settings());
    yield* play.expect(Locator.text("Page not found", { exact: false })).toBeAbsent();
    assert.strictEqual(router.location().url, "/settings/general");
  }).pipe(Effect.provide(app({ url: "/settings/no-such-section" }))),
);

it.effect(
  "on a phone the sidebar and right panel are modal sheets that a backdrop or Escape closes, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set("(max-width: 767px)", true);
      yield* TestMediaQueries.set("(max-width: 980px)", true);
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const backdrop = Locator.attr("data-slot", "sheet-backdrop");
      // Phones start with the sidebar closed.
      yield* play.expect(localThread).toBeAbsent();
      yield* play.click(button("Toggle main sidebar"));
      yield* play.expect(localThread).toExist();
      // The page behind is inert, so focus stays in the sheet.
      yield* play.expect(Locator.attr("inert", "")).toExist();
      yield* play.click(backdrop);
      yield* play.expect(localThread).toBeAbsent();
      yield* play.click(button("Toggle main sidebar"));
      yield* play.press("Escape");
      yield* play.expect(backdrop).toBeAbsent();
      // A sheet left open while the window widens does not reappear when it narrows again.
      yield* play.click(button("Toggle main sidebar"));
      yield* play.expect(backdrop).toExist();
      yield* TestMediaQueries.set("(max-width: 767px)", false);
      yield* play.expect(backdrop).toBeAbsent();
      yield* TestMediaQueries.set("(max-width: 767px)", true);
      yield* play.expect(localThread).toBeAbsent();

      const sheet = HtmlLocator.role("dialog", { name: "Workspace panel" });
      if (play.root.query(sheet) === undefined) yield* play.click(button("Toggle right panel"));
      yield* play.expect(Locator.attr("data-sheet", "")).toExist();
      yield* play.fire(sheet, "cancel", {});
      yield* play.expect(Locator.attr("data-sheet", "")).toBeAbsent();
    }).pipe(Effect.provide(Layer.merge(app({ url: "/local/thread-1" }), TestMediaQueries.layer))),
);

it.effect(
  "on a phone the sidebar closes when the right panel opens, from any entry, as apps/web (#67172)",
  () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set("(max-width: 767px)", true);
      yield* TestMediaQueries.set("(max-width: 980px)", true);
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const registry = yield* AtomRegistry.AtomRegistry;
      const setPanelOpen = (open: boolean) =>
        Effect.sync(() =>
          registry.set(
            rightPanelStoreAtom,
            withRightPanelOpen(registry.get(rightPanelStoreAtom), "local:thread-1", open),
          ),
        );
      yield* setPanelOpen(false);
      yield* play.click(button("Toggle main sidebar"));
      yield* play.expect(localThread).toExist();
      // An agent opens the panel through its store, as a shortcut or menu does.
      yield* setPanelOpen(true);
      yield* play.expect(Locator.attr("data-sheet", "")).toExist();
      yield* play.expect(Locator.attr("data-slot", "sheet-backdrop")).toBeAbsent();
    }).pipe(Effect.provide(Layer.merge(app({ url: "/local/thread-1" }), TestMediaQueries.layer))),
);

it.effect(
  "keeps two machines' threads apart though their ids match, and a draft moves to the machine whose project it picks",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.click(remoteThread);
      assert.strictEqual(router.location().url, "/remote-env/thread-1");
      yield* play.click(localThread);
      assert.strictEqual(router.location().url, "/local/thread-1");

      yield* router.push(AppRoute.NewThread());
      // As apps/web, the draft's project picker lists every machine's projects.
      yield* play.click(button("codething-mvp"));
      yield* play.click(HtmlLocator.role("option", { name: "build-box-app" }));
      yield* play.expect(button("build-box-app")).toExist();
      const message = HtmlLocator.role("textbox", { name: "Message" });
      yield* play.mounted(message, MountPromptEditor, edited("Ship it remotely"));
      yield* play.keydown(message, "Enter", { code: "Enter" });
      yield* play.mounted(message, MountPromptEditor, {
        _tag: "SubmitRequested",
        seq: 1,
        value: "Ship it remotely",
        cursor: 16,
      });
      yield* play.expect(Locator.text("Ship it remotely", { exact: false })).toExist();
      // The thread starts on the build box, not this computer.
      const servers = yield* PlayServers;
      assert.lengthOf(servers.get(REMOTE).shell.current().threads, 2);
      assert.lengthOf(servers.primary.shell.current().threads, 1);
    }).pipe(Effect.provide(app(twoMachines("/")))),
);

it.effect("a thread shown again keeps its state and does not repeat a handled ask", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(localThread);
    yield* play.press("f", mod());
    yield* play.expect(findBox).toExist();
    // The thread stays bound while another shows, so its find bar is still open on return.
    yield* play.click(remoteThread);
    yield* play.expect(findBox).toBeAbsent();
    yield* play.click(localThread);
    yield* play.expect(findBox).toExist();
    // Closed, it stays closed through another round trip: the find ask was handled once.
    yield* play.click(button("Close find"));
    yield* play.click(remoteThread);
    yield* play.click(localThread);
    yield* play.expect(localThread).toExist();
    yield* play.expect(findBox).toBeAbsent();
  }).pipe(Effect.provide(app(twoMachines("/")))),
);

it.effect("Mod+Shift+O and the thread header's project button start a draft in the project", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    // The only project is taken without asking which.
    yield* play.expect(localThread).toExist();
    yield* play.press("o", { ...mod(), shift: true });
    yield* play.expect(Locator.text("What should we build in", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.label("Command palette search")).toBeAbsent();

    yield* play.click(localThread);
    yield* play.click(button("New thread in codething-mvp"));
    yield* play.expect(Locator.text("What should we build in", { exact: false })).toExist();
    assert.notStrictEqual(router.location().url, "/local/thread-1");
  }).pipe(Effect.provide(app())),
);
