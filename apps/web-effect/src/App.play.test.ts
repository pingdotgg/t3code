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
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import { AppMessage } from "./components/app/appSchema.ts";
import { notificationKindOf } from "./components/app/ThreadNotifications.ts";
import { loadLocale } from "./i18n/messages.ts";
import { TimelineItem } from "./model.ts";
import { AppRoute } from "./routes.ts";
import * as SettingsCoreApi from "./services/SettingsCoreApi.ts";
import { memoryShell } from "./services/T3Server.test-fixtures.ts";
import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "./components/composer/promptEditor/PromptEditor.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

// TestHost runs no mounts, so the prompt editor's reports are sent as its mount would send them.
const edited = (value: string): PromptEditorEvent => ({
  _tag: "Edited",
  value,
  cursor: value.length,
  textChanged: true,
});

// Kit dialogs open with showModal, which TestHost does not model, so their content reads as hidden.
const settingsButton = (name: string) => HtmlLocator.role("button", { name, hidden: true });

const makeTestLayer = (
  options?: Parameters<typeof T3ServerFixtures.makeMemory>[0] & { readonly url?: string },
) =>
  Layer.mergeAll(
    LayersFixtures.layerMemory.pipe(Layer.provideMerge(T3ServerFixtures.makeMemory(options))),
    Router.memory({ routes: AppRoute, url: options?.url ?? "/" }),
  ).pipe(Layer.provideMerge(TestHost.layer()));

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
  }).pipe(Effect.provide(makeTestLayer())),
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
      Layer.mergeAll(Router.memory({ routes: AppRoute, url: "/" }), appHostLayer).pipe(
        Layer.provideMerge(TestHost.layer()),
      ),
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

    yield* play.expect(Locator.text("File change approval")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Approve" }));
    yield* play.expect(Locator.text("accept")).toExist();

    yield* play.expect(Locator.text("Which database should we use?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "SQLite" }));
    yield* play.click(HtmlLocator.role("button", { name: "Submit answer" }));
    yield* play.expect(Locator.text("completed")).toExist();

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
      makeTestLayer({
        url: "/local/thread-1",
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
      }),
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
    yield* play.click(settingsButton("Appearance"));
    assert.strictEqual(router.location().url, "/settings/appearance");
    yield* play.click(settingsButton("Scheduled tasks"));
    assert.strictEqual(router.location().url, "/settings/scheduled-tasks");
    yield* play.click(settingsButton("Providers"));
    assert.strictEqual(router.location().url, "/settings/providers");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "navigates across Pull Requests, Issues, Workflows, Usage, New Thread, and Terminal",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;

      // Pull Requests route (master-detail: checks + comments + diff stats + launch review thread)
      yield* play.click(HtmlLocator.role("button", { name: "Pull requests" }));
      assert.strictEqual(router.location().url, "/pull-requests");
      yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
      yield* play.expect(Locator.attr("aria-label", "Checks: All checks passed")).toExist();
      yield* play.expect(Locator.text("Looks super clean!")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "More pull request actions" }));
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Review in thread" })).toExist();
      yield* play.press("Escape");

      // Issues route (master-detail: body + comments + launch issue thread)
      yield* play.click(HtmlLocator.role("button", { name: "Issues" }));
      assert.strictEqual(router.location().url, "/issues");
      yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
      yield* play.expect(Locator.text("Wired up with `pierre-dark` and `pierre-light`!")).toExist();

      // Workflows route (master-detail: steps + click-through to thread)
      yield* play.press("k", { meta: true });
      const search = HtmlLocator.label("Command palette search");
      yield* play.type(search, "Open workflows");
      yield* play.keydown(search, "Enter");
      assert.strictEqual(router.location().url, "/workflows");
      yield* play.expect(Locator.text("Ship release 2.0.1?")).toExist();

      // Usage route (floating modal: metric toggle + close)
      yield* play.click(HtmlLocator.role("button", { name: "Usage" }));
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
      yield* play.click(HtmlLocator.role("option", { name: "All projects", hidden: true }));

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
      yield* play.click(HtmlLocator.role("menuitem", { name: "Pin thread" }));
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
    }).pipe(Effect.provide(makeTestLayer())),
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
    yield* play.click(settingsButton("Archive"));
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, "/settings/archived");
    yield* play.click(settingsButton("Close settings"));

    // Pull Requests -> Approve & Merge
    yield* play.click(HtmlLocator.role("button", { name: "Pull requests" }));
    yield* play.click(HtmlLocator.role("button", { name: /^#142 / }));
    // The composer is a popover; its content sits in a dialog the test host never opens.
    yield* play.click(HtmlLocator.role("button", { name: "Comment on pull request" }));
    yield* play.click(
      Locator.inside(Locator.attr("aria-label", "Composer mode"), Locator.text("Review")),
    );
    yield* play.change(Locator.attr("aria-label", "Review verdict"), "approve");
    yield* play.click(Locator.text("Submit review"));
    yield* play.expect(Locator.text("Pull request approved")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Squash and merge" }));
    yield* play.click(HtmlLocator.role("button", { name: "Confirm merge?" }));
    yield* play.expect(Locator.text("Merge requested")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

/** The primary environment's "Try Effect UI" and a second environment's "Remote work", at `url`. */
const twoEnvironmentLayer = (url: string) =>
  Layer.mergeAll(
    LayersFixtures.makeMemory(
      [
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
      {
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
    ).pipe(Layer.provideMerge(T3ServerFixtures.makeMemory())),
    Router.memory({ routes: AppRoute, url }),
  ).pipe(Layer.provideMerge(TestHost.layer()));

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
      yield* play.click(HtmlLocator.role("button", { name: "Environment: Local" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Build box" }));
      yield* play.expect(Locator.text("build-box-app")).toExist();
      yield* play.mounted(MountPromptEditor, edited("Ship it remotely"));
      yield* play.keydown(HtmlLocator.label("Prompt"), "Enter");
      assert.match(router.location().url, /^\/remote-env\//);
    }).pipe(Effect.provide(twoEnvironmentLayer("/remote-env/thread-1"))),
);

it("toasts a newly completed run on another thread, not a thread marked unread", () => {
  const base = memoryShell.threads[0]!;
  const done = {
    ...base,
    id: ThreadId.make("thread-2"),
    latestRunCompletedAt: "2026-11-25T22:05:00.000Z",
  };
  const seenBefore = { approval: false, completedAt: null };
  assert.strictEqual(notificationKindOf(done, seenBefore), "completion");
  // Marking the thread unread moves nothing the toast is about.
  const unread = { ...done, lastVisitedAt: "2026-11-25T22:00:00.000Z" };
  assert.strictEqual(
    notificationKindOf(unread, { approval: false, completedAt: done.latestRunCompletedAt }),
    null,
  );
});

it.effect("Mod+Shift+O starts a thread in the only project without asking which", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("button", { name: /Try Effect UI/ })).toExist();
    yield* play.press("o", { meta: true, shift: true });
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
    }).pipe(Effect.provide(makeTestLayer())),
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
  }).pipe(Effect.provide(twoEnvironmentLayer("/"))),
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
