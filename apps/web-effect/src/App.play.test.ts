import {
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { Component, Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestMediaQueries } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import { AppMessage } from "./components/app/appSchema.ts";
import { loadLocale } from "./i18n/messages.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "./lib/keybindings.ts";
import { TimelineItem } from "./model.ts";
import { AppRoute } from "./routes.ts";
import { Toast } from "./ui/index.ts";
import * as DeviceApi from "./services/DeviceApi.ts";
import * as DeviceApiFixtures from "./services/DeviceApi.test-fixtures.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "./components/composer/promptEditor/PromptEditor.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as OnboardingApiFixtures from "./services/OnboardingApi.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";

// TestHost runs no mounts, so the prompt editor's reports are sent as its mount would send them.
const edited = (value: string): PromptEditorEvent => ({
  _tag: "Edited",
  value,
  cursor: value.length,
  textChanged: true,
});

const button = (name: string) => HtmlLocator.role("button", { name });

// A server that answers its config: apps/web's footer and palette offer Pull requests only then.
const answeringServerLayer = LayersFixtures.makeTestWith(
  {},
  ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig()),
);

const makeTestLayer = (server?: LayersFixtures.AppTestOptions["server"], url = "/") =>
  LayersFixtures.makeTest({ server, url });

// Find needs a server that advertises it, as apps/web's threadFindEnabled. A loaded config's
// keymap replaces the defaults, so it carries them for Mod+F.
const findEnabledLayer = (options: LayersFixtures.AppTestOptions = {}) =>
  LayersFixtures.makeTestWith(
    options,
    ServerConfigFixtures.makeMemory(
      ServerConfigFixtures.serverConfig({
        threadFind: true,
        keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      }),
    ),
  );

it.effect("renders projects, threads, routes to thread URL, and sends a prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("codething-mvp")).toExist();
    yield* play.expect(Locator.text("Try Effect UI")).toExist();

    // As in apps/web, the index starts a draft in the project with the latest activity.
    const router = yield* Router.Router;
    assert.match(router.location().url, /^\/draft\//);

    yield* play.click(Locator.text("Try Effect UI"));
    yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    assert.strictEqual(router.location().url, "/local/thread-1");

    yield* play.mounted(MountPromptEditor, edited("Build the sidebar"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));

    yield* play
      .expect(Locator.text("Echo from Effect UI memory server: Build the sidebar"))
      .toExist();

    // Reaching the index again later, such as closing settings with no history, starts a
    // draft too, as apps/web's index route does.
    yield* router.push(AppRoute.Home());
    yield* play.expect(HtmlLocator.role("textbox", { name: "Message" })).toExist();
    assert.match(router.location().url, /^\/draft\//);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("a thread without a project names No project in the tab title, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(Locator.text("Try Effect UI"));
    yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    const title = play.root.head().title ?? "";
    assert.include(title, "No project");
    assert.notInclude(title, "codething-mvp");
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {},
        ServerConfigFixtures.makeMemory(
          ServerConfigFixtures.serverConfig({ scratchWorkspaceRoot: "/workspace/codething-mvp" }),
        ),
      ),
    ),
  ),
);

// apps/web's useActiveThreadRefFromRoute: on a draft page, the thread the draft starts as.
it.effect(
  "scoped toasts show on a draft's thread and hide on leaving it, showing again on coming back, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(HtmlLocator.role("textbox", { name: "Message" })).toExist();
      assert.match(router.location().url, /^\/draft\//);
      const scopes = play.root
        .log()
        .flatMap((entry) =>
          (entry._tag === "Mounted" || entry._tag === "PropsChanged") &&
          entry.path.endsWith("/ScopedToasts[]")
            ? [{ instance: entry.instance, props: entry.props }]
            : [],
        );
      const last = scopes.at(-1);
      assert.isDefined(last);
      const scope =
        typeof last?.props === "object" && last.props !== null && "scope" in last.props
          ? last.props.scope
          : undefined;
      // The draft's thread on the primary machine, as its terminal drawer scopes its toasts.
      assert.isString(scope);
      assert.match(String(scope), /^local:/);
      const owner = play.root.instance(last?.instance ?? -1);
      assert.isDefined(owner);
      yield* owner!.dispatch(
        Toast.addScoped(String(scope), { id: "draft-terminal", title: "Terminal failed to start" }),
      );
      const title = Locator.attr("data-slot", "toast-title");
      yield* play.expect(title).toExist();
      assert.strictEqual(Locator.textOf(play.root.get(title)), "Terminal failed to start");
      const ending = Locator.attr("data-ending-style", "");
      yield* play.expect(ending).toBeAbsent();

      // Leaving the draft hides it, as apps/web's.
      const shown = Locator.and(Locator.attr("data-slot", "toast"), Locator.not(ending));
      yield* play.click(Locator.text("Try Effect UI"));
      yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
      yield* play.expect(shown).toBeAbsent();

      // A thread's toast hides while another page shows and shows again on coming back.
      yield* owner!.dispatch(
        Toast.addScoped("local:thread-1", { id: "thread-push", title: "Pushed to origin" }),
      );
      yield* play.expect(shown).toHaveText(/Pushed to origin/);
      yield* router.back;
      yield* play.expect(HtmlLocator.role("textbox", { name: "Message" })).toExist();
      yield* play.expect(shown).toBeAbsent();
      yield* router.forward;
      yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
      yield* play.expect(shown).toHaveText(/Pushed to origin/);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("closing Settings steps back to the page it opened over, adding no Back stop", () => {
  const history = Router.memoryHistory("/");
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
    assert.strictEqual(router.location().url, "/local/thread-1");

    yield* play.click(HtmlLocator.role("button", { name: "Settings" }));
    yield* play.click(button("Archive"));
    // Picking a section replaces Settings' entry, as apps/web's settings nav.
    assert.deepStrictEqual(history.entries().slice(1), ["/local/thread-1", "/settings/archived"]);
    yield* play.click(button("Close settings"));
    // TestHost runs no mounts, so the dialog never reports its exit: App hears what it would send.
    play.root.send(AppMessage.RequestedCloseAppModal());
    yield* play.expect(button("Close settings")).toBeAbsent();
    assert.strictEqual(router.location().url, "/local/thread-1");
    // The thread is pushed again over the entry before it, which drops the Settings entries.
    assert.strictEqual(history.index(), 1);
    assert.match(history.entries()[0] ?? "", /^\/draft\//);
    assert.deepStrictEqual(history.entries().slice(1), ["/local/thread-1"]);
  }).pipe(Effect.provide(LayersFixtures.makeTest({ history })));
});

it.effect(
  "Back after Start from the Settings importer skips Settings, as apps/web (#57692)",
  () => {
    const history = Router.memoryHistory("/");
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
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
      yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    }).pipe(Effect.provide(LayersFixtures.makeTest({ history })));
  },
);

it.effect(
  "closing Settings on the document's first entry leaves it a Forward stop that stays closed",
  () => {
    const history = Router.memoryHistory("/local/thread-1");
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();

      yield* router.push(AppRoute.SettingsSection({ params: { section: "general" } }));
      yield* play.click(button("Close settings"));
      // TestHost runs no mounts, so the dialog never reports its exit: App hears what it would send.
      play.root.send(AppMessage.RequestedCloseAppModal());
      yield* play.expect(button("Close settings")).toBeAbsent();
      // Back to the thread's own entry; stepping before it would leave this document.
      assert.strictEqual(router.location().url, "/local/thread-1");
      assert.strictEqual(history.index(), 0);

      yield* router.forward;
      assert.strictEqual(router.location().url, "/local/thread-1");
      assert.strictEqual(history.index(), 0);
      yield* play.expect(button("Close settings")).toBeAbsent();
    }).pipe(Effect.provide(LayersFixtures.makeTest({ history })));
  },
);

it.effect("an empty workspace after Welcome asks what to work on, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("What should we work on?")).toExist();
    yield* play.expect(Locator.text("Add a project to start your first thread.")).toExist();
    // Without a scratch root there is nothing to start without a project in.
    yield* play.expect(button("Start without a project")).toBeAbsent();
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/");

    yield* play.click(Locator.inside(HtmlLocator.role("main"), button("Add project")));
    yield* play.expect(HtmlLocator.role("dialog")).toExist();
  }).pipe(
    Effect.provide(
      Layer.merge(
        makeTestLayer({ shell: { projects: [], threads: [], archivedThreads: [] } }),
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          completed: true,
        }),
      ),
    ),
  ),
);

it.effect("apps/web's older /threads/:env/:thread opens the thread", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/local/thread-1");
  }).pipe(Effect.provide(makeTestLayer(undefined, "/threads/local/thread-1"))),
);

it.effect(
  "a copied /threads/ link with a prompt fills its thread's composer, as apps/web (#51349)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Prompt added from a link")).toExist();
      const router = yield* Router.Router;
      assert.strictEqual(router.location().url, "/local/thread-1");
    }).pipe(
      Effect.provide(
        makeTestLayer(undefined, "/threads/local/thread-1?prompt=Review%20the%20diff"),
      ),
    ),
);

it.effect("a thread's ?prompt link fills its composer and leaves the URL, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Prompt added from a link")).toExist();
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/local/thread-1");

    // A prompt of only hidden characters is refused, and says why.
    yield* router.push(
      AppRoute.EnvironmentThread({
        params: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread-1") },
        search: { prompt: "\u200b\u200b" },
      }),
    );
    yield* play.expect(Locator.text("Could not open the linked prompt")).toExist();
    assert.strictEqual(router.location().url, "/local/thread-1");
  }).pipe(Effect.provide(makeTestLayer(undefined, "/local/thread-1?prompt=Review%20the%20diff"))),
);

it.effect("/settings opens General at its own URL, and an unknown section is not found", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("Page not found")).toExist();
    yield* router.push(AppRoute.Settings());
    yield* play.expect(Locator.text("Page not found")).toBeAbsent();
    assert.strictEqual(router.location().url, "/settings/general");
  }).pipe(Effect.provide(makeTestLayer(undefined, "/settings/no-such-section"))),
);

it.effect("the phone sidebar is a modal sheet: a backdrop and Escape close it, as apps/web", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(max-width: 767px)", true);
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const thread = HtmlLocator.role("button", { name: /^Try Effect UI/ });
    const backdrop = Locator.attr("data-slot", "sheet-backdrop");
    // Phones start with the sidebar closed.
    yield* play.expect(thread).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Toggle main sidebar" }));
    yield* play.expect(thread).toExist();
    // The page behind is inert, so focus stays in the sheet.
    yield* play.expect(Locator.attr("inert", "")).toExist();
    yield* play.click(backdrop);
    yield* play.expect(thread).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Toggle main sidebar" }));
    yield* play.expect(backdrop).toExist();
    yield* play.press("Escape");
    yield* play.expect(backdrop).toBeAbsent();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/local/thread-1" }, TestMediaQueries.layer)),
  ),
);

it.effect(
  "at 980px and narrower the right panel is a modal sheet that Escape closes, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set("(max-width: 980px)", true);
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const sheet = HtmlLocator.role("dialog", { name: "Workspace panel" });
      yield* play.expect(HtmlLocator.role("button", { name: /^Try Effect UI/ })).toExist();
      if (play.root.query(sheet) === undefined) {
        yield* play.click(HtmlLocator.role("button", { name: "Toggle right panel" }));
      }
      yield* play.expect(Locator.attr("data-sheet", "")).toExist();
      // A modal: the page behind is inert and focus stays in the sheet. Escape asks it to close.
      yield* play.fire(sheet, "cancel", {});
      yield* play.expect(Locator.attr("data-sheet", "")).toBeAbsent();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith({ url: "/local/thread-1" }, TestMediaQueries.layer),
      ),
    ),
);

// main.ts mounts App over a domain Layer that is still building on App's first render, and App
// reads shared Atoms then. Without the host's registry the app failed and the page stayed blank.
it.effect("starts while its domain Layer is still building", () =>
  Effect.gen(function* () {
    const domainBuilt = yield* Deferred.make<void>();
    const domain = Layer.effectDiscard(Deferred.await(domainBuilt)).pipe(
      Layer.provideMerge(
        LayersFixtures.layerMemory.pipe(Layer.provideMerge(T3ServerFixtures.makeMemory())),
      ),
    );
    const play = yield* HtmlPlay.make(
      AppNoDeps.pipe(Component.provide(domain)),
      Router.props(AppRoute),
    );

    yield* Deferred.succeed(domainBuilt, undefined);
    yield* play.expect(Locator.text("Try Effect UI")).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Router.memory({ routes: AppRoute, url: "/" }),
        LayersFixtures.memoryPageLocation("/"),
        appHostLayer,
      ).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  ),
);

it.effect("shows pairing screen when unauthenticated and connects after pairing", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("Pair with this environment")).toExist();
    yield* play.type(HtmlLocator.label("Pairing token"), "test-token-123");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));

    yield* play.expect(Locator.text("codething-mvp")).toExist();
    yield* play.expect(Locator.text("Try Effect UI")).toExist();
  }).pipe(Effect.provide(makeTestLayer({ authenticated: false }))),
);

it.effect("handles interactive approvals, agent questions, and changes diff panel", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    // apps/web's pending approval card.
    yield* play.click(HtmlLocator.role("button", { name: "Approve" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Approve" })).toBeAbsent();

    // apps/web: the composer asks the agent's question, and Submit answers it.
    yield* play.expect(Locator.text("Which database should we use?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /^SQLite/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
    yield* play.expect(Locator.text("Which database should we use?")).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Toggle right panel" }));
    yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Diff scope: Changes" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Uncommitted" }));
    // Pierre draws the lines themselves outside the tree, so assert the file header it sits under.
    const file = HtmlLocator.role("region", { name: "src/math.ts" });
    yield* play.expect(file).toExist();
    yield* play
      .expect(Locator.inside(file, HtmlLocator.role("group", { name: "5 additions, 1 deletions" })))
      .toExist();
  }).pipe(
    Effect.provide(
      makeTestLayer(
        {
          threads: {
            "thread-1": {
              threadId: ThreadId.make("thread-1"),
              title: "Interactive test",
              status: "waiting",
              provider: ProviderInstanceId.make("devReplay"),
              model: "showcase",
              interactionMode: "default",
              runtimeMode: "approval-required",
              branch: "main",
              items: [
                TimelineItem.ApprovalRequest({
                  id: TurnItemId.make("appr-1"),
                  requestId: RuntimeRequestId.make("req-1"),
                  requestKind: "file_change",
                  prompt: "Write src/math.ts",
                  reason: "Add clamp helper",
                  status: "pending",
                }),
                TimelineItem.UserInputRequest({
                  id: TurnItemId.make("q-1"),
                  requestId: RuntimeRequestId.make("req-2"),
                  status: "pending",
                  questions: [
                    {
                      id: "db",
                      header: "Database",
                      question: "Which database should we use?",
                      options: [
                        { label: "SQLite", description: "Local embedded DB", value: "SQLite" },
                        { label: "Postgres", description: "Networked SQL", value: "Postgres" },
                      ],
                      multiSelect: false,
                      allowCustomAnswer: true,
                    },
                  ],
                }),
                TimelineItem.FileChange({
                  id: TurnItemId.make("fc-1"),
                  fileName: "src/math.ts",
                  additions: 1,
                  deletions: 0,
                  diffStr: "@@ -1,1 +1,2 @@\n+export const clamp = () => {};",
                  oldStr: "",
                  newStr: "",
                  status: "completed",
                }),
                TimelineItem.Checkpoint({
                  id: TurnItemId.make("cp-1"),
                  checkpointId: CheckpointId.make("checkpoint-1"),
                  scopeId: CheckpointScopeId.make("scope-1"),
                  fileCount: 1,
                }),
              ],
            },
          },
        },
        "/local/thread-1",
      ),
    ),
  ),
);

it.effect("switching the language translates the sidebar and command palette", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("button", { name: "Settings" })).toExist();

    // The catalog is a lazy chunk; load it here so the switch does not race the import.
    yield* loadLocale("de");
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({ language: "de" });

    yield* play.expect(HtmlLocator.role("button", { name: "Einstellungen" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Settings" })).toBeAbsent();
    yield* play.press("k", { meta: true });
    yield* play.expect(Locator.text("Einstellungen öffnen")).toExist();

    yield* settings.updateClientSettings({ language: "en" });
    yield* play.expect(Locator.text("Open settings")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("Usage percentages follow the app language", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(HtmlLocator.role("button", { name: "Pull requests" })).toExist();
    yield* router.push(AppRoute.Usage());
    yield* play.click(HtmlLocator.role("button", { name: "Cost" }));
    yield* play.expect(Locator.text("$4.82")).toExist();
    yield* play.expect(Locator.text("64.7%")).toExist();

    yield* loadLocale("de");
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({ language: "de" });
    yield* play.expect(Locator.text("64,7\u00a0%")).toExist();
    yield* play.expect(Locator.text("64.7%")).toBeAbsent();
  }).pipe(Effect.provide(answeringServerLayer)),
);

it.effect("lists installed themes in Change theme and picks a one-appearance theme's half", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateThemeState({
      customThemes: [{ id: "paper-mint", label: "Paper Mint", appearance: "light", colors: {} }],
    });

    yield* play.press("k", { meta: true });
    const search = HtmlLocator.label("Command palette search");
    // Typing past the submenu's name lists its rows inline, as apps/web does.
    yield* play.type(search, "Change theme Paper");
    yield* play.click(Locator.attr("id", "palette-item-suggestion:palette:paper-mint"));

    const state = yield* Stream.runHead(settings.themeState);
    assert.strictEqual(Option.getOrThrow(state).halves.light, "paper-mint");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("navigates to Settings via Command Palette and toggles theme", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.press("k", { meta: true });
    const search = HtmlLocator.label("Command palette search");
    yield* play.expect(search).toExist();
    yield* play.type(search, "Settings");
    yield* play.keydown(search, "Enter");

    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/settings/general");
    yield* play.expect(Locator.text("Thread notifications")).toExist();
    yield* play.click(button("Appearance"));
    assert.strictEqual(router.location().url, "/settings/appearance");
    yield* play.click(button("Scheduled tasks"));
    assert.strictEqual(router.location().url, "/settings/scheduled-tasks");
    yield* play.click(button("Providers"));
    assert.strictEqual(router.location().url, "/settings/providers");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "navigates across Pull Requests, Issues, Workflows, Usage, New Thread, and Terminal",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;

      // Pull Requests route (master-detail: checks + comments + diff stats + launch review thread).
      // The footer offers it once a server's config has loaded, as apps/web.
      yield* play.expect(HtmlLocator.role("button", { name: "Pull requests" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Pull requests" }));
      assert.strictEqual(router.location().url, "/pull-requests");
      yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
      yield* play.expect(Locator.attr("aria-label", "Checks: All checks passed")).toExist();
      yield* play.expect(Locator.text("Looks super clean!")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "More pull request actions" }));
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Review in thread" })).toExist();
      yield* play.press("Escape");

      // Issues route (master-detail: body + comments + launch issue thread)
      yield* router.push(AppRoute.Issues());
      assert.strictEqual(router.location().url, "/issues");
      yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
      yield* play.expect(Locator.text("Wired up with `pierre-dark` and `pierre-light`!")).toExist();

      // Workflows route (master-detail: steps + click-through to thread). The palette offers
      // "Open workflows" only where an environment turned workflows on, as apps/web.
      yield* router.push(AppRoute.Workflows());
      assert.strictEqual(router.location().url, "/workflows");
      yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();

      // Usage route (floating modal: metric toggle + close)
      yield* router.push(AppRoute.Usage());
      assert.strictEqual(router.location().url, "/usage");
      // Usage opens on Limits until a tab is picked, as in apps/web.
      yield* play.click(HtmlLocator.role("button", { name: "Cost" }));
      yield* play.expect(Locator.text("$4.82")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Tokens" }));
      yield* play.click(HtmlLocator.role("button", { name: "Close" }));

      // Sidebar project filter popover
      yield* play.click(HtmlLocator.role("button", { name: "Projects" }));
      yield* play.expect(Locator.text("All projects")).toExist();
      // The scope picker is a popover, so its options are hidden from role queries in the test host.
      yield* play.click(HtmlLocator.role("option", { name: "All projects" }));

      // New thread opens the palette's project picker, as apps/web does
      yield* play.click(HtmlLocator.role("button", { name: "New thread" }));
      assert.notStrictEqual(router.location().url, "/new");

      // Back to thread + open Terminal drawer + Branch diff tab
      yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
      assert.strictEqual(router.location().url, "/local/thread-1");
      yield* play.click(HtmlLocator.role("button", { name: "Toggle terminal drawer" }));
      yield* play.expect(HtmlLocator.role("group", { name: "Terminal 1 output" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Toggle right panel" }));
      yield* play.click(HtmlLocator.role("button", { name: /^Diff/ }));
      yield* play.expect(HtmlLocator.role("tab", { name: "Diff" })).toExist();

      // Slash command popover + pin thread from its row menu
      yield* play.mounted(MountPromptEditor, edited("/mo"));
      yield* play.expect(Locator.text("Switch response model for this thread")).toExist();
      yield* play.click(HtmlLocator.role("option", { name: /\/model/ }));
      yield* play.fire(HtmlLocator.role("button", { name: /^Try Effect UI/ }), "contextmenu", {
        x: 10,
        y: 10,
      });
      yield* play.click(HtmlLocator.role("menuitem", { name: "Pin" }));
      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role("button", { name: /^Try Effect UI/ }),
            HtmlLocator.role("button", { name: "Unpin thread" }),
          ),
        )
        .toExist();

      // Collapse sidebar -> the floating toggle brings it back
      const toggleSidebar = HtmlLocator.role("button", { name: "Toggle main sidebar" });
      yield* play.click(toggleSidebar);
      yield* play.expect(Locator.attr("data-sidebar-state", "collapsed")).toExist();
      yield* play.click(toggleSidebar);
      yield* play.expect(Locator.attr("data-sidebar-state", "expanded")).toExist();

      // Terminal multi-tab
      yield* play.click(HtmlLocator.role("button", { name: /^New Terminal( \(.*\))?$/ }));
      yield* play.expect(HtmlLocator.role("tab", { name: "Terminal 2" })).toExist();
    }).pipe(Effect.provide(answeringServerLayer)),
);

it.effect("supports thread snooze/unsnooze, creating issues, settings, and PR review", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    // Snooze & unsnooze thread
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("button", { name: /^Try Effect UI/ }),
        HtmlLocator.role("button", { name: "Snooze thread" }),
      ),
    );
    yield* play.click(HtmlLocator.role("menuitem", { name: "In 1 hour" }));
    yield* play.expect(Locator.text("Snoozed")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /Snoozed/ }));
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("button", { name: /^Try Effect UI/ }),
        HtmlLocator.role("button", { name: "Wake thread now" }),
      ),
    );
    yield* play.expect(HtmlLocator.role("button", { name: /^Try Effect UI/ })).toExist();

    // Settle & unsettle thread
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("button", { name: /^Try Effect UI/ }),
        HtmlLocator.role("button", { name: "Settle thread" }),
      ),
    );
    yield* play.expect(HtmlLocator.role("button", { name: /^Try Effect UI/ })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: /Settled/ }));
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("button", { name: /^Try Effect UI/ }),
        HtmlLocator.role("button", { name: "Un-settle thread" }),
      ),
    );
    yield* play.expect(HtmlLocator.role("button", { name: /^Try Effect UI/ })).toExist();

    // Settings -> Archive section
    yield* play.click(HtmlLocator.role("button", { name: "Settings" }));
    yield* play.click(button("Archive"));
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/settings/archived");
    yield* play.click(button("Close settings"));

    // Pull Requests -> Approve & Merge
    yield* play.expect(HtmlLocator.role("button", { name: "Pull requests" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Pull requests" }));
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    // The composer is a popover; its content sits in a dialog the test host never opens.
    yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));
    yield* play.click(
      Locator.inside(Locator.attr("aria-label", "Composer mode"), Locator.text("Review")),
    );
    yield* play.change(Locator.attr("aria-label", "Review verdict"), "approve");
    yield* play.click(Locator.text("Submit review"));
    yield* play.expect(Locator.text("Review submitted")).toExist();
    // The pull request is a stack's bottom layer, so the stack owns its merge, as in apps/web.
    yield* play.click(HtmlLocator.role("button", { name: "Merge stack" }));
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-popup"), Locator.text("Merge stack")),
    );
    yield* play.expect(Locator.text("Stack merge request completed")).toExist();
  }).pipe(Effect.provide(answeringServerLayer)),
);

/** The primary environment's "Try Effect UI" and a second environment's "Remote work", at `url`. */
const twoEnvironmentOptions = (url: string): LayersFixtures.AppTestOptions => ({
  url,
  environments: [
    LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
    {
      environmentId: EnvironmentId.make("remote-env"),
      label: "Build box",
      primary: false,
      phase: "connected",
      error: null,
      address: "https://build-box.example",
    },
  ],
  seeds: {
    "remote-env": {
      shell: {
        projects: [
          {
            id: ProjectId.make("proj-1"),
            environmentId: EnvironmentId.make("remote-env"),
            title: "build-box-app",
            workspaceRoot: "/srv/build-box-app",
            defaultProvider: ProviderInstanceId.make("devReplay"),
            defaultModel: "showcase",
          },
        ],
        threads: [
          {
            id: ThreadId.make("thread-1"),
            environmentId: EnvironmentId.make("remote-env"),
            projectId: ProjectId.make("proj-1"),
            title: "Remote work",
            status: "idle",
            provider: ProviderInstanceId.make("devReplay"),
            model: "showcase",
            interactionMode: "default",
            runtimeMode: "full-access",
            branch: "main",
            updatedAt: "2026-11-25T21:00:00.000Z",
            latestMessagePreview: null,
            hasPendingApproval: false,
            lastError: null,
          },
        ],
      },
      threads: {
        "thread-1": {
          threadId: ThreadId.make("thread-1"),
          title: "Remote work",
          status: "idle",
          provider: ProviderInstanceId.make("devReplay"),
          model: "showcase",
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: "main",
          items: [
            TimelineItem.UserMessage({
              id: TurnItemId.make("r-1"),
              text: "Hello from the build box",
              createdAt: "2026-11-25T21:00:00.000Z",
            }),
          ],
        },
      },
    },
  },
});

const twoEnvironmentLayer = (url: string) => LayersFixtures.makeTest(twoEnvironmentOptions(url));

it.effect(
  "keeps two environments' threads apart, even with equal ids, and starts threads in either",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;

      // Both environments have a thread-1 and a proj-1; the route names the other environment's.
      yield* play.expect(Locator.text("Hello from the build box")).toExist();
      // The sidebar lists both environments' threads, the other one labelled.
      yield* play.expect(Locator.text("Try Effect UI")).toExist();
      yield* play.expect(Locator.text("Remote work")).toExist();
      yield* play.expect(Locator.text("Build box")).toExist();

      yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
      assert.strictEqual(router.location().url, "/local/thread-1");
      yield* play.click(HtmlLocator.role("button", { name: /^Remote work/ }));
      assert.strictEqual(router.location().url, "/remote-env/thread-1");

      yield* router.push(AppRoute.NewThread());
      yield* play.expect(Locator.text("codething-mvp")).toExist();
      // As apps/web, the draft's project picker lists every machine's projects; picking another
      // machine's moves the draft there.
      yield* play.click(HtmlLocator.role("button", { name: "codething-mvp" }));
      yield* play.click(HtmlLocator.role("option", { name: "build-box-app" }));
      yield* play.expect(HtmlLocator.role("button", { name: "build-box-app" })).toExist();
      // The recent threads' composers stay mounted, hidden: this is the new thread's.
      yield* play.mounted(
        HtmlLocator.role("textbox", { name: "Message" }),
        MountPromptEditor,
        edited("Ship it remotely"),
      );
      yield* play.keydown(HtmlLocator.role("textbox", { name: "Message" }), "Enter", {
        code: "Enter",
      });
      yield* play.mounted(HtmlLocator.role("textbox", { name: "Message" }), MountPromptEditor, {
        _tag: "SubmitRequested",
        seq: 1,
        value: "Ship it remotely",
        cursor: 16,
      });
      assert.match(router.location().url, /^\/remote-env\//);
    }).pipe(Effect.provide(twoEnvironmentLayer("/remote-env/thread-1"))),
);

it.effect("Mod+Shift+O starts a thread in the only project without asking which", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("button", { name: /Try Effect UI/ })).toExist();
    yield* play.press("o", { meta: true, shift: true });
    yield* play.expect(Locator.text("What should we build in")).toExist();
    yield* play.expect(HtmlLocator.label("Command palette search")).toBeAbsent();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("the thread header's project button opens a draft in that project", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: /Try Effect UI/ }));
    yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    yield* play.click(button("New thread in codething-mvp"));
    yield* play.expect(Locator.text("What should we build in")).toExist();
    yield* play.expect(HtmlLocator.label("Command palette search")).toBeAbsent();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "a find or Go to file asked for with no thread open does not fire in the next thread",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const thread = HtmlLocator.role("button", { name: /Try Effect UI/ });
      const findBox = HtmlLocator.role("searchbox", { name: "Find in thread" });
      const panelOpen = () =>
        play.root.query(HtmlLocator.role("complementary", { name: "Workspace panel" })) !==
        undefined;
      yield* play.expect(thread).toExist();

      // The command palette's "Find in thread" and "Go to file", picked off a thread.
      play.root.send(AppMessage.RequestedFindInThread());
      play.root.send(AppMessage.RequestedOpenFile({ path: "README.md", line: 1 }));
      yield* play.click(thread);
      yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
      yield* play.expect(findBox).toBeAbsent();
      assert.isFalse(panelOpen());

      // On the thread both act, and the app forgets each once the view reports it handled.
      yield* play.press("f", { meta: true });
      yield* play.expect(findBox).toExist();
      play.root.send(AppMessage.RequestedOpenFile({ path: "README.md", line: 1 }));
      yield* play.expect(findBox).toExist();
      assert.isTrue(panelOpen());
      assert.isNull(play.root.model()?.request);
    }).pipe(Effect.provide(findEnabledLayer())),
);

it.effect("a thread shown again keeps its state and does not repeat a handled ask", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const local = HtmlLocator.role("button", { name: /^Try Effect UI/ });
    const remote = HtmlLocator.role("button", { name: /^Remote work/ });
    const findBox = HtmlLocator.role("searchbox", { name: "Find in thread" });

    yield* play.click(local);
    yield* play.press("f", { meta: true });
    yield* play.expect(findBox).toExist();
    assert.isNull(play.root.model()?.request);

    // The thread stays bound while another shows, so its find bar is still open on return.
    yield* play.click(remote);
    yield* play.expect(Locator.text("Hello from the build box")).toExist();
    yield* play.expect(findBox).toBeAbsent();
    yield* play.click(local);
    yield* play.expect(findBox).toExist();

    // Closed, it stays closed through another round trip: the find ask was handled once.
    yield* play.click(HtmlLocator.role("button", { name: "Close find" }));
    yield* play.click(remote);
    yield* play.click(local);
    yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    yield* play.expect(findBox).toBeAbsent();
  }).pipe(Effect.provide(findEnabledLayer(twoEnvironmentOptions("/")))),
);

it.effect("a right panel opened again does not reopen a file tab its ask opened before", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const readme = HtmlLocator.role("tab", { name: /README\.md/ });
    const togglePanel = HtmlLocator.role("button", { name: "Toggle right panel" });

    yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
    play.root.send(AppMessage.RequestedOpenFile({ path: "README.md", line: 1 }));
    yield* play.expect(readme).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close README.md" }));
    yield* play.expect(readme).toBeAbsent();

    // Closing and reopening the panel mounts it anew; the handled ask is not run again.
    const panelOpen = () =>
      play.root.query(HtmlLocator.role("complementary", { name: "Workspace panel" })) !== undefined;
    if (panelOpen()) yield* play.click(togglePanel);
    assert.isFalse(panelOpen());
    yield* play.click(togglePanel);
    yield* play.expect(HtmlLocator.role("complementary", { name: "Workspace panel" })).toExist();
    yield* play.expect(readme).toBeAbsent();
  }).pipe(Effect.provide(makeTestLayer())),
);

// apps/web's applyDeviceSnapshot with Auto-show floating preview off: the agent's device opens
// its thread's panel on a tab of its own.
it.effect("a device the agent opens gets its own tab in its thread's panel, as apps/web", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({ browserAutoShowFloatingPreview: false });
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    yield* play.expect(HtmlLocator.role("tab", { name: "iPhone 17 Pro" })).toBeAbsent();

    const devices = yield* DeviceApi.DeviceApi;
    yield* devices.open({
      threadId: ThreadId.make("thread-1"),
      hostId: "local",
      deviceId: "ios-17-pro",
      platform: "ios",
    });
    yield* play.expect(HtmlLocator.role("tab", { name: "iPhone 17 Pro" })).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith({ url: "/local/thread-1" }, DeviceApiFixtures.makeMemory()),
    ),
  ),
);

// apps/web's applyDeviceSnapshot with Auto-show floating preview on (the default): the agent's
// device floats over its chat until the user moves it into the panel or its session ends.
it.effect("a device the agent opens floats over its thread's chat, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("How does Effect UI feel?")).toExist();
    const floating = HtmlLocator.role("region", { name: "Floating device preview" });
    const tab = HtmlLocator.role("tab", { name: "iPhone 17 Pro" });
    const devices = yield* DeviceApi.DeviceApi;
    const session = {
      threadId: ThreadId.make("thread-1"),
      hostId: "local",
      deviceId: "ios-17-pro",
    } as const;
    yield* devices.open({ ...session, platform: "ios" });
    yield* play.expect(floating).toExist();
    yield* play.expect(tab).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Open preview in right panel" }));
    yield* play.expect(floating).toBeAbsent();
    yield* play.expect(tab).toExist();

    // A float whose session ends closes.
    yield* devices.close({ ...session, shutdown: false });
    yield* devices.open({ ...session, platform: "ios" });
    yield* play.expect(floating).toExist();
    yield* devices.close({ ...session, shutdown: false });
    yield* play.expect(floating).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith({ url: "/local/thread-1" }, DeviceApiFixtures.makeMemory()),
    ),
  ),
);
