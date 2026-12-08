import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { EnvironmentId, IssueTrackerKind, ProjectId, type IssueDetail } from "@t3tools/contracts";
import { buildIssueDependencyGraph } from "@t3tools/shared/issuePlanning";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { IssueBoardView, boardEntryId } from "./IssueBoardView";
import { IssueGraphView } from "./IssueGraphView";
import { IssuePlanningSection, IssueWorkflowControls } from "./IssuePlanningSection";

const envId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const github = IssueTrackerKind.make("github");

const mockCommands = vi.hoisted(() => ({
  update: vi.fn(async (_input: unknown) => AsyncResult.success(undefined)),
  create: vi.fn(async (_input: unknown) =>
    AsyncResult.success({
      key: "99",
      displayKey: "#99",
      url: "https://github.com/acme/app/issues/99",
    }),
  ),
  setState: vi.fn(async (_input: unknown) => AsyncResult.success(undefined)),
}));

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: ((command: { readonly label?: string }, options: unknown) => {
      if (command.label === issueEnvironment.update.label) return mockCommands.update;
      if (command.label === issueEnvironment.create.label) return mockCommands.create;
      if (command.label === issueEnvironment.setState.label) return mockCommands.setState;
      return actual.useAtomCommand(command as never, options as never);
    }) as typeof actual.useAtomCommand,
  };
});

function makeEntry(
  key: string,
  title: string,
  opts?: {
    labels?: ReadonlyArray<string>;
    closed?: boolean;
    openQuestionsTotal?: number;
    openQuestionsResolved?: number;
    tasksTotal?: number;
    tasksDone?: number;
    blockedBy?: ReadonlyArray<string>;
  },
): EnvironmentIssueEntry {
  const hasPlan =
    (opts?.openQuestionsTotal ?? 0) > 0 ||
    (opts?.tasksTotal ?? 0) > 0 ||
    (opts?.blockedBy?.length ?? 0) > 0;
  return {
    environmentId: envId,
    projectId,
    projectTitle: "App",
    tracker: github,
    host: "github.com",
    scope: "acme/app",
    key,
    displayKey: `#${key}`,
    title,
    url: `https://github.com/acme/app/issues/${key}`,
    author: { login: "alice", name: "Alice", avatarUrl: null },
    state: opts?.closed
      ? { category: "closed", name: "Completed", closeReason: "completed" }
      : { category: "open", name: "Open" },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
    closedAt: opts?.closed ? "2026-12-07T00:00:00Z" : null,
    assignees: [],
    labels: (opts?.labels ?? []).map((name) => ({ name, color: "0075ca" })),
    commentCount: 0,
    ...(hasPlan
      ? {
          plan: {
            openQuestionsTotal: opts?.openQuestionsTotal ?? 0,
            openQuestionsResolved: opts?.openQuestionsResolved ?? 0,
            tasksTotal: opts?.tasksTotal ?? 0,
            tasksDone: opts?.tasksDone ?? 0,
            blockedBy: opts?.blockedBy ?? [],
          },
        }
      : {}),
  };
}

describe("IssueBoardView", () => {
  it("groups cards by workflow stage, highlights open questions and blockers, and supports selection", async () => {
    const entries = [
      makeEntry("1", "Capture voice notes", {
        labels: ["status::discussing"],
        openQuestionsTotal: 2,
        openQuestionsResolved: 0,
      }),
      makeEntry("2", "Ship board drag-and-drop", {
        labels: ["status::ready"],
        tasksTotal: 3,
        tasksDone: 1,
        blockedBy: ["#1"],
      }),
      makeEntry("3", "Done item", { closed: true }),
    ];
    const graph = buildIssueDependencyGraph(
      entries.map((entry) => ({
        id: boardEntryId(entry),
        scope: entry.scope,
        key: entry.key,
        displayKey: entry.displayKey,
        state: entry.state,
        labels: entry.labels,
        plan: entry.plan,
      })),
    );
    const onSelect = vi.fn();
    const onMoveStage = vi.fn();

    await using screen = await render(
      <IssueBoardView
        entries={entries}
        graph={graph}
        optimisticStages={new Map()}
        selectedId={null}
        statusFilter="all"
        showScope={false}
        canCreate
        onSelect={onSelect}
        onMoveStage={onMoveStage}
      />,
      { router: false },
    );

    const discussingCol = screen.container.querySelector('[data-board-stage="discussing"]');
    const readyCol = screen.container.querySelector('[data-board-stage="ready"]');
    const doneCol = screen.container.querySelector('[data-board-stage="done"]');

    expect(discussingCol?.textContent).toContain("Capture voice notes");
    expect(discussingCol?.textContent).toContain("2 open questions");
    expect(readyCol?.textContent).toContain("Ship board drag-and-drop");
    expect(readyCol?.textContent).toContain("1/3");
    expect(readyCol?.textContent).toContain("Blocked by #1");
    expect(doneCol?.textContent).toContain("Done item");

    await userEvent.click(screen.getByText("Capture voice notes"));
    expect(onSelect).toHaveBeenCalledWith(entries[0]);
  });
});

describe("IssueGraphView", () => {
  it("lays out dependency waves and allows removing an edge", async () => {
    const entries = [
      makeEntry("1", "Foundation contract", { labels: ["status::doing"] }),
      makeEntry("2", "Visual board UI", { labels: ["status::ready"], blockedBy: ["#1"] }),
      makeEntry("3", "Standalone brainstorm", { labels: ["status::idea"] }),
    ];
    const graph = buildIssueDependencyGraph(
      entries.map((entry) => ({
        id: boardEntryId(entry),
        scope: entry.scope,
        key: entry.key,
        displayKey: entry.displayKey,
        state: entry.state,
        labels: entry.labels,
        plan: entry.plan,
      })),
    );
    const onRemoveDependency = vi.fn();

    await using screen = await render(
      <IssueGraphView
        entries={entries}
        graph={graph}
        selectedId={null}
        showScope={false}
        busyDependency={false}
        onSelect={vi.fn()}
        onAddDependency={vi.fn()}
        onRemoveDependency={onRemoveDependency}
      />,
      { router: false },
    );

    await expect.element(screen.getByText("Wave 1")).toBeVisible();
    await expect.element(screen.getByText("Wave 2")).toBeVisible();
    await expect.element(screen.getByText("Unlinked ideas & tasks")).toBeVisible();

    const edgeGroup = screen.container.querySelector("svg g[data-graph-interactive]");
    expect(edgeGroup).not.toBeNull();
    edgeGroup?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    const removeButton = page.getByRole("button", { name: "Remove" });
    await expect.element(removeButton).toBeVisible();
    await userEvent.click(removeButton);
    expect(onRemoveDependency).toHaveBeenCalledWith(entries[0], entries[1]);
  });
});

describe("IssuePlanningSection and IssueWorkflowControls", () => {
  it("toggles open questions and launches a discussion thread", async () => {
    mockCommands.update.mockClear();
    const detail: IssueDetail = {
      tracker: github,
      host: "github.com",
      scope: "acme/app",
      key: "1",
      displayKey: "#1",
      title: "Capture voice notes",
      url: "https://github.com/acme/app/issues/1",
      author: null,
      state: { category: "open", name: "Open" },
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
      closedAt: null,
      assignees: [],
      labels: [{ name: "status::discussing", color: "fbca04" }],
      commentCount: 0,
      projectId,
      projectTitle: "App",
      writable: true,
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: true,
      },
      viewerPermissions: {
        setState: true,
        comment: true,
        edit: true,
        labels: true,
        assignees: true,
      },
      states: [
        { category: "open", name: "Open" },
        { category: "closed", name: "Completed", closeReason: "completed" },
      ],
      viewer: "alice",
      body: "## Open Questions\n- [ ] Support offline recording?\n\n## Tasks\n- [ ] Add mic button",
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    };
    const onStartThread = vi.fn();

    await using screen = await render(
      <div>
        <IssueWorkflowControls
          environmentId={envId}
          reference={{
            projectId,
            tracker: github,
            host: "github.com",
            scope: "acme/app",
            key: "1",
          }}
          detail={detail}
          canLabel
          canSetState
          onStartThread={onStartThread}
        />
        <IssuePlanningSection
          environmentId={envId}
          reference={{
            projectId,
            tracker: github,
            host: "github.com",
            scope: "acme/app",
            key: "1",
          }}
          detail={detail}
          scrollKey="test"
          canEdit
          canCreate
        />
      </div>,
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: /Discuss in thread/ }));
    expect(onStartThread).toHaveBeenCalledTimes(1);
    expect(onStartThread.mock.calls[0]?.[0]).toContain("https://github.com/acme/app/issues/1");
    expect(onStartThread.mock.calls[0]?.[0]).toContain("Support offline recording?");

    const checkbox = screen.getByRole("checkbox", { name: "Support offline recording?" });
    await userEvent.click(checkbox);
    expect(mockCommands.update).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: envId,
        input: expect.objectContaining({
          body: "## Open Questions\n- [x] Support offline recording?\n\n## Tasks\n- [ ] Add mic button",
        }),
      }),
    );
  });
});
