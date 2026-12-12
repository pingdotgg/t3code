import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadFamily,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  relatedShells: [] as unknown[],
  remoteShells: new Map<string, { title: string; source?: OrchestrationV2ThreadShell }>(),
  connectedEnvironment: null as EnvironmentId | null,
  family: null as OrchestrationV2ThreadFamily | null,
  familyQuery: {},
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  threadTitles: {} as Record<string, string>,
  archivedThreads: [] as unknown[],
  pair: null as {
    pair: { seats: ReadonlyArray<{ threadId: string | null }> };
    role: string;
  } | null,
}));

vi.mock(import("./pair/pairState"), () => ({
  usePairForThread: (() => state.pair) as never,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false }
      : {
          data: atom === state.familyQuery ? state.family : state.threadTitles,
          isSuccess: true,
          isPending: false,
        }) as never,
}));

vi.mock(import("../../state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadFamily: () => state.familyQuery as never,
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useReopenedRemoteTasks: () => new Set(),
  useQuietThreadShell: ((ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    ref ? (state.remoteShells.get(`${ref.environmentId}/${ref.threadId}`) ?? null) : null) as never,
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() =>
    state.projection === null
      ? []
      : [(state.projection as { thread: unknown }).thread, ...state.relatedShells]) as never,
  useProjects: (() => []) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
  useAnyEnvironmentHiding: (() => false) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  // The click rule reads the client setting, whose module asks for these.
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironment: ((id: EnvironmentId | null) =>
    id !== null && id === state.connectedEnvironment
      ? { label: "Linked machine", connection: { phase: "connected" } }
      : null) as never,
  useEnvironmentProviders: () => state.providers,
}));
vi.mock(import("../../state/peerLinks"), () => ({
  peerLinkEnvironment: { readThread: {} } as never,
  useLinkedEnvironments: (() => new Map()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archivedThreads } }],
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () =>
    state.commandSucceeds
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(new Error("Connection lost")))) as never,
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ToastProvider } from "../ui/toast";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.commandSucceeds = false;
  state.relatedShells = [];
  state.remoteShells.clear();
  state.connectedEnvironment = null;
  state.family = null;
  state.providers = new Map();
  state.threadTitles = { source: "Source" };
  state.archivedThreads = [];
  state.pair = null;
  state.projection = {
    thread: {
      id: threadId,
      title: "Fork",
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [{ id: "session", status: "ready" }],
  };
}

it.each([["merge", "Could not merge back"]])(
  "clears the previous %s error after a successful retry",
  async (action, title) => {
    setup();
    await using screen = await render(
      <ToastProvider timeout={0}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={threadId}
          showLineage
          showSideChats
        />
      </ToastProvider>,
      { router: "/environment/fork" },
    );

    const runAction = async () => {
      if (action === "merge") {
        await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
      } else {
        await screen.getByRole("button", { name: "More thread actions" }).click();
        await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
      }
    };

    await runAction();
    await expect.element(page.getByText(title, { exact: true })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/environment/fork");

    state.commandSucceeds = true;
    await runAction();

    await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe(
        action === "merge" ? "/environment/source" : "/environment/fork",
      );
    });
    if (action === "disconnect") {
      await expect
        .element(screen.getByRole("button", { name: "More thread actions" }))
        .toBeEnabled();
    }
  },
);

it("opens an idle child beside the thread, and in its place with the modifier", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("omitted-child");
  const environmentId = EnvironmentId.make("local");
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title: "Idle child",
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const child = screen.getByRole("button", { name: /Idle child/ });
  await expect.element(child).toBeEnabled();
  const panelRef = scopeThreadRef(environmentId, projection.thread.id);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
  await child.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "thread:omitted-child",
    surfaces: [{ kind: "thread", threadId: childId }],
  });
  expect(screen.router?.state.location.pathname).toBe("/");
  // Idle children can be omitted from the shell; the route loads the child's own detail.
  await child.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local/omitted-child"),
  );
  expect(panel().surfaces).toHaveLength(1);
});

const driverThreadId = "thread:dp-pair:driver";
const supervisorThreadId = "thread:dp-pair:supervisor";

const childOf = (id: string, title: string) => ({
  id: ThreadId.make(id),
  title,
  forkedFrom: null,
  lineage: { parentThreadId: threadId, relationshipToParent: "subagent" },
  activityRunStatus: "running",
  status: "running",
});

function setupPlanner(role: string, seats: ReadonlyArray<string | null> = [driverThreadId]) {
  setup();
  state.pair = { pair: { seats: seats.map((threadId) => ({ threadId })) }, role };
  state.projection = {
    ...(state.projection as object),
    thread: {
      id: threadId,
      title: "Planner",
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
  };
}

const renderLineage = () =>
  render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
  );

it.each([
  ["handedOffFrom", "Handed off from"],
  ["handedOffTo", "Handed off to"],
] as const)("shows and opens a same-environment %s thread", async (field, label) => {
  setup();
  const linkedId = ThreadId.make("handoff-peer");
  const linked = {
    id: linkedId,
    title: "Current handoff title",
    lineage: { parentThreadId: null, sideChat: field === "handedOffFrom" },
    status: "completed",
  } as OrchestrationV2ThreadShell;
  state.remoteShells.set(`${environmentId}/${linkedId}`, { title: linked.title, source: linked });
  state.threadTitles[linkedId] = linked.title;
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      id: threadId,
      title: "Current thread",
      lineage: { parentThreadId: null },
      [field]: {
        environmentId,
        threadId: linkedId,
        title: "Stored handoff title",
        ...(field === "handedOffFrom" ? { file: "/handoffs/task.md" } : {}),
      },
    },
  };
  await using screen = await renderLineage();
  const row = screen.getByRole("button", { name: /Current handoff title/ });
  await expect.element(row.getByText(label, { exact: true })).toBeVisible();
  await row.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/${linkedId}`),
  );
});

it.each([
  ["handedOffFrom", "Handed off from"],
  ["handedOffTo", "Handed off to"],
] as const)("shows the stored %s title when its environment cannot load", async (field, label) => {
  setup();
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      id: threadId,
      title: "Current thread",
      lineage: { parentThreadId: null },
      [field]: {
        environmentId: EnvironmentId.make("unavailable"),
        threadId: ThreadId.make("remote-thread"),
        title: "Stored remote title",
        ...(field === "handedOffFrom" ? { file: "/handoffs/task.md" } : {}),
      },
    },
  };
  await using screen = await renderLineage();
  const row = screen.getByRole("button", { name: /Stored remote title/ });
  await expect.element(row.getByText(label, { exact: true })).toBeVisible();
  await expect.element(row).toHaveAttribute("aria-disabled", "true");
});

it("shows the stored destination title when a local handoff is omitted from the shell", async () => {
  setup();
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      id: threadId,
      title: "Current thread",
      lineage: { parentThreadId: null },
      handedOffTo: {
        environmentId,
        threadId: ThreadId.make("omitted-handoff"),
        title: "Omitted destination",
      },
    },
  };
  await using screen = await renderLineage();
  const row = screen.getByRole("button", { name: /Omitted destination/ });
  await expect.element(row.getByText("Handed off to", { exact: true })).toBeVisible();
});

it("leaves a planner's Driver and Supervisor out of Lineage and keeps its other subagents", async () => {
  setupPlanner("planner", [driverThreadId, supervisorThreadId]);
  state.relatedShells = [
    childOf(driverThreadId, "Pair driver thread"),
    childOf("reviewer", "Reviewer agent"),
    childOf(supervisorThreadId, "Pair supervisor thread"),
  ];
  await using screen = await renderLineage();
  await expect.element(screen.getByRole("button", { name: /^Reviewer agent/ })).toBeVisible();
  await expect.element(screen.getByText("Pair driver thread")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Pair supervisor thread")).not.toBeInTheDocument();
});

it("lists every child of a planner whose pair has a seat that has not launched", async () => {
  setupPlanner("planner", [null, driverThreadId]);
  state.relatedShells = [
    childOf(driverThreadId, "Pair driver thread"),
    childOf("reviewer", "Reviewer agent"),
  ];
  await using screen = await renderLineage();
  await expect.element(screen.getByRole("button", { name: /^Reviewer agent/ })).toBeVisible();
  await expect.element(screen.getByText("Pair driver thread")).not.toBeInTheDocument();
});

it("shows a planner whose only children are the pair's seats like a thread with no children", async () => {
  setupPlanner("planner", [driverThreadId, supervisorThreadId]);
  state.relatedShells = [
    childOf(driverThreadId, "Pair driver thread"),
    childOf(supervisorThreadId, "Pair supervisor thread"),
  ];
  await using withSeats = await renderLineage();
  const withSeatsHtml = document.body.innerHTML;
  await withSeats[Symbol.asyncDispose]();

  state.pair = null;
  state.relatedShells = [];
  await using bare = await renderLineage();
  expect(document.body.innerHTML).toBe(withSeatsHtml);
  await expect.element(bare.getByRole("list", { name: "Related threads" })).not.toBeInTheDocument();
});

it.each([
  ["while the pair snapshot is loading or failed", null, "planner"],
  ["on a seat's own thread", "pair", "supervisor"],
])("lists the seat threads as ordinary children %s", async (_name, pair, role) => {
  setupPlanner(role);
  state.pair = pair === null ? null : state.pair;
  state.relatedShells = [childOf(driverThreadId, "Pair driver thread")];
  await using screen = await renderLineage();
  await expect.element(screen.getByRole("button", { name: /^Pair driver thread/ })).toBeVisible();
});
