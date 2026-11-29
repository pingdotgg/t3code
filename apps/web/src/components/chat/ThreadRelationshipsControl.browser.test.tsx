import "~/index.css";
import * as DateTime from "effect/DateTime";
import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  relatedShells: [] as unknown[],
  threadTitles: {} as Record<string, string>,
  archivedThreads: [] as unknown[],
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false }
      : { data: state.threadTitles, isSuccess: true, isPending: false }) as never,
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShell: (() => null) as never,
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
  useEnvironment: (() => null) as never,
  useEnvironmentProviders: (() => new Map()) as never,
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

import { act, fakeTimers, render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ScrollArea } from "../ui/scroll-area";
import { ToastProvider } from "../ui/toast";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.commandSucceeds = false;
  state.relatedShells = [];
  state.threadTitles = { source: "Source" };
  state.archivedThreads = [];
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

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("reports a rejected %s command and clears the busy state", async (action, title) => {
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
  );

  if (action === "merge") {
    await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
  } else {
    await screen.getByRole("button", { name: "More thread actions" }).click();
    await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
  }

  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByRole("button", {
        name: action === "merge" ? "Merge back to source conversation" : "More thread actions",
      }),
    )
    .toBeEnabled();
});

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("clears the previous %s error after a successful retry", async (action, title) => {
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
    await expect.element(screen.getByRole("button", { name: "More thread actions" })).toBeEnabled();
  }
});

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

it("keeps focus on the list when Show more pages reveal the last rows", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const environmentId = EnvironmentId.make("local");
  const { updatedAt } = projection.thread;
  state.projection = {
    ...projection,
    subagents: Array.from({ length: 7 }, (_, index) => ({
      id: NodeId.make(`agent-${index}`),
      threadId: projection.thread.id,
      runId: null,
      parentNodeId: NodeId.make("parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: projection.thread.providerInstanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make(`omitted-child-${index}`),
      nativeTaskRef: null,
      prompt: `Inspect the change part ${index}`,
      title: `Agent ${index}`,
      model: null,
      status: "completed",
      result: null,
      startedAt: null,
      completedAt: updatedAt,
      updatedAt,
    })),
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
  await screen.getByRole("button", { name: "Show 1 more" }).click();
  await expect.element(screen.getByRole("list", { name: "Related threads" })).toHaveFocus();
});

it("shows a lineage thread's full title in its tooltip", async () => {
  setup();
  const longTitle = "Compare the lineage tooltip against a title that the row truncates";
  const sourceThread = {
    ...(state.projection as { thread: Record<string, unknown> }).thread,
    id: "source",
    title: longTitle,
    lineage: { parentThreadId: null, relationshipToParent: null },
  };
  state.relatedShells = [sourceThread];
  await using _screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
  );

  await userEvent.hover(page.getByText(longTitle, { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
});

it("shows a side chat's full title in its tooltip", async () => {
  setup();
  const longTitle = "Side chat question with a title that the side chat row truncates";
  state.relatedShells = [
    {
      id: "side",
      title: longTitle,
      lineage: {
        parentThreadId: threadId,
        relationshipToParent: "fork",
        rootThreadId: threadId,
        sideChat: true,
      },
    },
  ];
  await using _screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage={false}
      showSideChats
    />,
  );

  await userEvent.hover(page.getByText(longTitle, { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
});

it("shows a remote subagent's full title in its tooltip even when its environment is unavailable", async () => {
  setup();
  const longTitle = "Investigate a remote subagent issue across linked environments";
  const remoteEnvId = EnvironmentId.make("remote-env");
  const remoteThreadId = ThreadId.make("remote-thread");
  const now = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        id: NodeId.make("remote-agent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "provider",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        title: longTitle,
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
        remoteChild: {
          environmentId: remoteEnvId,
          threadId: remoteThreadId,
          label: "Remote VM with a long machine name in the office",
        },
      },
    ],
  };
  await using screen = await render(
    <div style={{ width: 320 }}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />
    </div>,
    { router: "/environment/fork" },
  );

  // A finished remote task sits with the other finished agents, not in its own list.
  await expect
    .element(screen.getByRole("button", { name: new RegExp(longTitle) }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  // A long environment label must not squeeze the title out of the row.
  expect(
    page.getByText(longTitle, { exact: true }).element().getBoundingClientRect().width,
  ).toBeGreaterThan(0);
  await userEvent.hover(row);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  // This client is not connected there, so the row reads the thread through this environment.
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    "Read the thread on Remote VM with a long machine name in the office",
  );

  await row.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("shows how long a running remote subagent has been running, as a local one does", async () => {
  setup();
  const remoteTitle = "Remote subagent running on a linked machine";
  using _timers = fakeTimers();
  vi.setSystemTime(new Date("2026-11-23T12:12:00.000Z"));
  const startedAt = DateTime.makeUnsafe("2026-11-23T12:00:00.000Z");
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        id: NodeId.make("remote-agent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "remote",
        providerInstanceId: "provider",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        title: remoteTitle,
        model: null,
        status: "running",
        result: null,
        startedAt,
        completedAt: null,
        updatedAt: startedAt,
        remoteChild: {
          environmentId: EnvironmentId.make("remote-env"),
          threadId: ThreadId.make("remote-thread"),
          label: "127x05",
        },
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  // Assert synchronously: expect.element polls on timers this test fakes.
  const row = screen.getByRole("button", { name: new RegExp(remoteTitle) });
  expect(row.element().textContent).toContain("12m");
});

it("explains why Merge back is unavailable before the fork completes a run", async () => {
  setup();
  state.projection = { ...(state.projection as Record<string, unknown>), runs: [] };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const mergeBack = screen.getByRole("button", { name: "Merge back to source conversation" });
  await userEvent.hover(mergeBack);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
      "Complete a run in this fork before merging it back",
    ),
  );

  state.commandSucceeds = true;
  await mergeBack.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("shows a non-openable workflow member's hover card on hover and keyboard focus without opening on activation", async () => {
  setup();
  const now = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
  const workflowThreadId = ThreadId.make("workflow-thread");
  const openableThreadId = ThreadId.make("workflow-member-thread");
  state.relatedShells = [
    {
      ...(state.projection as { thread: Record<string, unknown> }).thread,
      id: workflowThreadId,
      title: "Review workflow",
      lineage: {
        parentThreadId: threadId,
        rootThreadId: threadId,
        relationshipToParent: "subagent",
        sideChat: false,
      },
    },
  ];
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        id: NodeId.make("workflow-parent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: "claudeAgent",
        providerInstanceId: "provider",
        providerThreadId: null,
        childThreadId: workflowThreadId,
        nativeTaskRef: null,
        prompt: "Run review workflow",
        title: "Review workflow",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        workflow: {
          name: "Review workflow",
          phases: [{ index: 0, title: "Audit" }],
          agents: [
            {
              index: 0,
              label: "Security auditor",
              state: "completed",
              phaseIndex: 0,
              phaseTitle: "Audit",
              model: "claude-sonnet-4-6",
              result: "No security issues found in parser",
              startedAt: 1793476800000,
              completedAt: 1793476812000,
            },
            {
              index: 1,
              label: "Test runner",
              childThreadId: openableThreadId,
              state: "running",
              phaseIndex: 0,
              phaseTitle: "Audit",
              model: "claude-sonnet-4-6",
              startedAt: 1793476800000,
            },
          ],
        },
      },
    ],
  };
  await using screen = await render(
    <div style={{ width: 320 }}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />
    </div>,
    { router: "/environment/fork" },
  );

  await screen.getByRole("button", { name: "Expand Review workflow" }).click();

  const nonOpenable = screen.getByRole("button", { name: "Security auditor" });
  expect(nonOpenable.element().getAttribute("aria-disabled")).toBe("true");
  expect(nonOpenable.element().hasAttribute("disabled")).toBe(false);

  await userEvent.hover(nonOpenable);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
      "No security issues found in parser",
    ),
  );

  const phaseHeader = screen.getByRole("button", { name: /Collapse Audit phase/ });
  await userEvent.hover(phaseHeader);
  await vi.waitFor(() => expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull());

  (phaseHeader.element() as HTMLElement).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(nonOpenable.element());
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
      "No security issues found in parser",
    ),
  );

  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard(" ");
  await nonOpenable.click({ force: true });
  const parentRef = scopeThreadRef(environmentId, threadId);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, parentRef);
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
  expect(panel().surfaces).toEqual([]);

  const openable = screen.getByRole("button", { name: "Open Test runner chat" });
  expect(openable.element().getAttribute("aria-disabled")).toBeNull();
  await openable.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    surfaces: [{ kind: "thread", threadId: openableThreadId }],
  });
});

it("shows a delegated-from thread's full title in its tooltip even when its environment is unavailable", async () => {
  setup();
  const longTitle = "Parent task delegated from another machine that has a long description";
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      ...(state.projection as { thread: Record<string, unknown> }).thread,
      delegatedFrom: {
        environmentId: EnvironmentId.make("parent-env"),
        threadId: ThreadId.make("parent-thread"),
        title: longTitle,
      },
    },
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  await userEvent.hover(row);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    "Delegated from a linked environment. Connect to it to open the parent thread.",
  );

  await row.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("hides a deleted fork and keeps unloaded and archived forks with their current titles", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.threadTitles = { "unloaded-fork": "Unloaded fork", "archived-fork": "Archived fork" };
  state.archivedThreads = [
    {
      ...projection.thread,
      id: ThreadId.make("archived-fork"),
      title: "Old archived title",
      archivedAt: projection.thread.updatedAt,
      lineage: { parentThreadId: projection.thread.id, relationshipToParent: "fork" },
    },
  ];
  state.projection = {
    ...projection,
    contextTransfers: ["deleted-fork", "unloaded-fork", "archived-fork"].map((id) => ({
      sourceThreadId: projection.thread.id,
      targetThreadId: ThreadId.make(id),
      status: "pending",
    })),
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await expect.element(screen.getByText("Unloaded fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Archived fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("deleted-fork", { exact: true })).not.toBeInTheDocument();
});

it("shares the hover delay between adjacent lineage rows", async () => {
  setup();
  state.relatedShells = [
    { id: "source", title: "First agent", lineage: { parentThreadId: null } },
    {
      id: "child",
      title: "Second agent",
      lineage: { parentThreadId: threadId, relationshipToParent: "fork", sideChat: false },
    },
  ];
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
  );
  using _timers = fakeTimers();
  const first = screen.getByRole("button", { name: /^First agent/ });
  const second = screen.getByRole("button", { name: /^Second agent/ });
  await userEvent.hover(first);
  await act(() => vi.advanceTimersByTime(200));
  expect(first.element()).toHaveAttribute("data-popup-open");
  await userEvent.hover(second);
  await act(() => vi.advanceTimersByTime(1));
  expect(second.element()).toHaveAttribute("data-popup-open");
});

it.each([1, 18])("continues scrolling the panel past a list of %i subagents", async (count) => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.projection = projection;
  state.relatedShells = Array.from({ length: count }, (_, index) => ({
    id: ThreadId.make(`subagent-${index}`),
    title: `Subagent ${index}`,
    forkedFrom: null,
    lineage: { parentThreadId: projection.thread.id, relationshipToParent: "subagent" },
    activityRunStatus: "running",
    status: "running",
  }));
  await using screen = await render(
    <div data-testid="panel" style={{ height: 320, width: 280 }}>
      <ScrollArea>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={projection.thread.id}
          showLineage
          showSideChats
        />
        <div style={{ height: 600 }} />
      </ScrollArea>
    </div>,
  );
  if (count > 6) {
    await screen.getByRole("button", { name: "Show 12 more" }).click();
    await expect.element(screen.getByText("Subagent 17", { exact: true })).toBeInTheDocument();
  }
  const list = screen.getByRole("list", { name: "Related threads" }).element();
  const viewport = screen
    .getByTestId("panel")
    .element()
    .querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")!;
  list.scrollTop = list.scrollHeight;
  if (count > 6) expect(list.scrollTop).toBeGreaterThan(0);
  viewport.scrollTop = 0;
  await userEvent.wheel(list, { delta: { y: 300 } });
  await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
});
