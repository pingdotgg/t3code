import { Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  missingWorkspaceMessage,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type ThreadWorkspaceDestination,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { AppNoDeps } from "./components/App.ts";
import { projectThreadSnapshot } from "./domain/thread/timeline.ts";
import type { ShellState, ThreadItem } from "./model.ts";
import { AppRoute } from "./routes.ts";
import * as Environments from "./services/Environments.ts";
import * as SidebarApi from "./services/SidebarApi.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import * as SidebarApiFixtures from "./services/SidebarApi.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as EnvironmentsFixtures from "./services/Environments.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const threadId = ThreadId.make("thread-1");

const thread = (id: string, title: string): ThreadItem => ({
  id: ThreadId.make(id),
  environmentId: memoryEnvironmentId,
  projectId: ProjectId.make("proj-1"),
  title,
  status: "idle",
  provider: ProviderInstanceId.make("devReplay"),
  model: "showcase",
  interactionMode: "default",
  runtimeMode: "full-access",
  branch: "main",
  updatedAt: "2026-11-26T03:00:00.000Z",
  latestMessagePreview: null,
  hasPendingApproval: false,
  lastError: null,
});

const project = (id: string, title: string, workspaceRoot: string) => ({
  id: ProjectId.make(id),
  environmentId: memoryEnvironmentId,
  title,
  workspaceRoot,
  defaultProvider: ProviderInstanceId.make("devReplay"),
  defaultModel: "showcase",
});

const shell: ShellState = {
  projects: [project("proj-1", "codething-mvp", "/repo"), project("proj-2", "docs-site", "/docs")],
  threads: [thread("thread-1", "Try Effect UI"), thread("thread-2", "Port the sidebar")],
};

type Move = { readonly threadId: ThreadId; readonly target: ThreadWorkspaceDestination };

/** The memory SidebarApi, with the server's `threadWorkspaceMoves` and moves recorded. */
const sidebarApi = (options: { readonly capable: boolean; readonly moves?: Array<Move> }) =>
  Layer.effect(
    SidebarApi.SidebarApi,
    Effect.map(Effect.service(SidebarApi.SidebarApi), (memory) =>
      SidebarApi.SidebarApi.of({
        ...memory,
        environmentInfo: memory.environmentInfo.pipe(
          Stream.map((info) => ({ ...info, threadWorkspaceMoves: options.capable })),
        ),
        moveThreadWorkspace: (input) => Effect.sync(() => void options.moves?.push(input)),
      }),
    ),
  ).pipe(Layer.provide(SidebarApiFixtures.layerMemory));

/** A session that may read threads but not change them. */
const readOnlySession = Layer.effect(
  Environments.Environments,
  Effect.map(Effect.service(Environments.Environments), (environments) =>
    Environments.Environments.of({
      ...environments,
      sessionGrants: () => Effect.succeed({ authenticated: true, scopes: [] }),
    }),
  ),
).pipe(Layer.provide(EnvironmentsFixtures.makeMemory([LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT])));

const FakeHtmlHost = Layer.succeed(Html.Host, {
  focus: () => undefined,
  blur: () => undefined,
  scrollIntoView: () => undefined,
  measure: () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }),
  select: () => undefined,
  requestSubmit: () => false,
  showPicker: () => false,
});

/** `override` replaces one of the app's memory services, such as the session or the timeline. */
const appLayer = <Override = never>(
  sidebar: Layer.Layer<SidebarApi.SidebarApi>,
  override?: Layer.Layer<Override>,
) =>
  Layer.mergeAll(
    LayersFixtures.makeMemory([LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT], {}, sidebar).pipe(
      Layer.provideMerge(T3ServerFixtures.makeMemory({ shell })),
    ),
    Router.memory({ routes: AppRoute, url: "/threads/thread-1" }),
    TestGlobalEvents.layer,
    FakeHtmlHost,
    override ?? Layer.empty,
  ).pipe(Layer.provideMerge(TestHost.layer()));

const row = (title: string) => HtmlLocator.role("button", { name: new RegExp(`^${title}`) });
const pointer = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };
const moveItem = HtmlLocator.role("menuitem", { name: "Move to project…" });

const openThreadMenu = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
  yield* play.expect(HtmlLocator.role("menuitem", { name: "Rename thread" })).toExist();
  return play;
});

it.effect("offers Move to project… only when the server moves workspaces", () =>
  Effect.gen(function* () {
    const play = yield* openThreadMenu;
    yield* play.expect(moveItem).toBeAbsent();
  }).pipe(Effect.provide(appLayer(sidebarApi({ capable: false })))),
);

it.effect("offers Move to project… only when the session may change threads", () =>
  Effect.gen(function* () {
    const play = yield* openThreadMenu;
    yield* play.expect(moveItem).toBeAbsent();
  }).pipe(Effect.provide(appLayer(sidebarApi({ capable: true }), readOnlySession))),
);

it.effect("moves a thread to another project from the sidebar's dialog", () => {
  const moves: Array<Move> = [];
  return Effect.gen(function* () {
    const play = yield* openThreadMenu;
    const router = yield* Router.Router;
    yield* play.click(moveItem);
    yield* play.expect(Locator.text("Move thread to project")).toExist();
    yield* play.click(HtmlLocator.role("radio", { name: "docs-site" }));
    yield* play.click(HtmlLocator.role("button", { name: "Move thread" }));
    yield* play.expect(Locator.text("Thread workspace updated")).toExist();
    yield* play.expect(Locator.text("Move thread to project")).toBeAbsent();
    assert.deepStrictEqual(moves, [
      {
        threadId: ThreadId.make("thread-2"),
        target: { type: "project", projectId: ProjectId.make("proj-2") },
      },
    ]);

    // The dialog belongs to the thread on screen: leaving that thread's route closes it.
    yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
    yield* play.fire(row("Try Effect UI"), "contextmenu", pointer);
    yield* play.click(moveItem);
    yield* play.expect(Locator.text("Move thread to project")).toExist();
    yield* router.push(AppRoute.Thread({ params: { threadId: ThreadId.make("thread-2") } }));
    yield* play.expect(Locator.text("Move thread to project")).toBeAbsent();
  }).pipe(Effect.provide(appLayer(sidebarApi({ capable: true, moves }))));
});

const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 12, 0, seconds));

// A turn that failed because the project's folder is gone; only the fields the projection reads.
const missingFolder = {
  thread: {
    id: threadId,
    projectId: "proj-1",
    title: "Try Effect UI",
    providerInstanceId: "devReplay",
    modelSelection: { instanceId: "devReplay", model: "showcase" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    archivedAt: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  },
  runs: [
    {
      id: "run-1",
      threadId,
      ordinal: 1,
      providerInstanceId: "devReplay",
      modelSelection: { instanceId: "devReplay", model: "showcase" },
      providerThreadId: null,
      userMessageId: "msg-user",
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      queuePosition: null,
      requestedAt: at(0),
      startedAt: at(0),
      completedAt: at(1),
      checkpointId: null,
      contextHandoffId: null,
    },
  ],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [
    {
      providerInstanceId: "devReplay",
      driver: "devReplay",
      capabilities: { turns: {} },
      lastError: missingWorkspaceMessage("/repo"),
    },
  ],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: at(1),
} as unknown as OrchestrationV2ThreadProjection;

it.effect("pauses sending on a missing workspace folder and picks a new one in the palette", () => {
  const moves: Array<Move> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Workspace folder missing")).toExist();
    yield* play.expect(Locator.text("/repo")).toExist();
    yield* play
      .expect(HtmlLocator.role("button", { name: "Workspace folder missing" }))
      .toBeDisabled();
    yield* play.expect(HtmlLocator.role("button", { name: "Continue without project" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Check again" })).toExist();

    // A project's own folder: the pick changes the project's folder.
    yield* play.click(HtmlLocator.role("button", { name: "Change project folder" }));
    const search = HtmlLocator.label("Command palette search");
    yield* play.expect(search).toHaveAttribute("placeholder", "Choose a workspace folder");
    yield* play.type(search, "/repo-restored");
    yield* play.keydown(search, "Enter");
    yield* play.expect(Locator.text("Project folder updated")).toExist();
    assert.deepStrictEqual(moves, [
      { threadId, target: { type: "project-directory", path: "/repo-restored" } },
    ]);
  }).pipe(
    Effect.provide(
      appLayer(
        sidebarApi({ capable: true, moves }),
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(missingFolder) },
        }),
      ),
    ),
  );
});
