import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  NodeId,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
  ThreadIssueLink,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { Tooltip } from "../../ui/index.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import * as SourceControlFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { FitDetailsDensity } from "./details/detailsDensity.ts";
import { resolveThreadDetailsVisibility, setThreadDetailsItem } from "./details/items.ts";
import { deriveThreadRelations } from "../../domain/thread/detailsData.ts";
import { hiddenThreadIds } from "../../domain/thread/subagentsOverview.ts";
import * as Projection from "../../services/ThreadProjection.test-fixtures.ts";
import {
  ThreadDetailsCard,
  ThreadDetailsCardEvents,
  ThreadDetailsCardMessage,
  LoadBranchChanges,
  UpdateItemSettings,
} from "./ThreadDetailsCard.ts";
import { StoredLastInvokedScripts } from "./lastInvokedScripts.ts";
import {
  ThreadDetailsIssuesExpanded,
  ThreadDetailsPullRequestsExpanded,
  threadDetailsExpandedKey,
} from "./threadDetailsExpanded.ts";

const { at } = Projection;

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: memoryEnvironmentId,
  cwd: "/repo",
  environmentLabel: "Local",
  scripts: [],
  belowFind: false,
  branch: "t3/feature",
  worktreePath: null,
};

const grips = (root: Locator.Node) =>
  HtmlLocator.queryAllByRole(root, "button", { name: /^Move /, hidden: true }).map((grip) =>
    HtmlLocator.nameOf(root, grip).slice("Move ".length),
  );

const REST = [
  "git",
  "repositories",
  "servers",
  "automations",
  "relationships",
  "tasks",
  "usage",
  "context",
  "machineLoad",
];

it.effect("draws blocks in the saved order and saves a dropped or arrow-key move", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("relations")
      .keepPending("facts")
      .loaded("settings", {
        ...DEFAULT_CLIENT_SETTINGS,
        threadDetailsOrder: ["scripts", "environment", "openIn", "branch", ...REST],
      })
      .expectMount(FitDetailsDensity({ density: "full" }));
    assert.deepStrictEqual(grips(s.current.root).slice(0, 5), [
      "Project scripts",
      "Environment",
      "Local checkout or worktree",
      "Open in editor",
      "Branch and pull request",
    ]);

    // Dropping Project scripts on Open in editor restores the default, which saves as [].
    s.drop(HtmlLocator.role("button", { name: "Move Open in editor" }), {
      data: { "application/x-t3-thread-details-block": "scripts" },
    })
      .expectExact(UpdateItemSettings.make({ patch: { threadDetailsOrder: [] } }))
      .resolve(UpdateItemSettings, Component.noop);

    s.keydown(HtmlLocator.role("button", { name: "Move Environment" }), "ArrowDown")
      .expectExact(
        UpdateItemSettings.make({
          patch: {
            threadDetailsOrder: [
              "scripts",
              "workspace",
              "environment",
              "openIn",
              "branch",
              ...REST,
            ],
          },
        }),
      )
      .resolve(UpdateItemSettings, Component.noop);
  }),
);

it.effect(
  "offers Initialize Git for a plain folder only while its project tracks no repositories",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsCard, {
        ...props,
        threadId: null,
        projectId: ProjectId.make("project-1"),
      });
      s.shared(StoredLastInvokedScripts, {})
        .shared(ThreadDetailsPullRequestsExpanded, false)
        .shared(ThreadDetailsIssuesExpanded, false)
        .expectMount(FitDetailsDensity({ density: "full" }));
      s.shared(I18n, { locale: "en" })
        .keepPending("access")
        .keepPending("config")
        .keepPending("remoteOpen")
        .keepPending("remoteEditors")
        // Git actions, which holds Initialize Git, starts hidden.
        .loaded("settings", {
          ...DEFAULT_CLIENT_SETTINGS,
          threadDetailsItems: { gitActions: true },
        })
        .loaded("vcs", {
          isRepo: false,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: null,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        })
        .loaded("tracksFolders", true)
        .expect(HtmlLocator.role("button", { name: "Initialize Git" }))
        .toBeAbsent();
      s.loaded("tracksFolders", false)
        .expect(HtmlLocator.role("button", { name: "Initialize Git" }))
        .toExist();
    }),
);

it.effect(
  "splits the environment from the worktree, and a plain folder shows no workspace block, as apps/web",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsCard, props);
      const workspaceBlock = HtmlLocator.role("button", {
        name: "Move Local checkout or worktree",
      });
      s.shared(I18n, { locale: "en" })
        .shared(StoredLastInvokedScripts, {})
        .shared(ThreadDetailsPullRequestsExpanded, false)
        .shared(ThreadDetailsIssuesExpanded, false)
        .keepPending("access")
        .keepPending("config")
        .keepPending("remoteOpen")
        .keepPending("remoteEditors")
        .keepPending("relations")
        .keepPending("facts")
        .keepPending("vcs")
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .expectMount(FitDetailsDensity({ density: "full" }))
        .expect(workspaceBlock)
        .toExist()
        .expect(HtmlLocator.label("Local"))
        .toExist();
      // Hidden, the worktree's mode moves onto the machine row's icon.
      s.loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, threadDetailsItems: { workspace: false } })
        .expect(workspaceBlock)
        .toBeAbsent()
        .expect(HtmlLocator.label("Run context: Local, Local checkout"))
        .toExist();
      s.loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .loaded("vcs", {
          isRepo: false,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: null,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        })
        .expect(workspaceBlock)
        .toBeAbsent();
    }),
);

it.effect("draws the agent tasks block only when it is turned on and the agent has a list", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    const tasksBlock = HtmlLocator.role("button", { name: "Move Agent tasks" });
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("relations")
      .keepPending("facts")
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .expectMount(FitDetailsDensity({ density: "full" }))
      .expect(tasksBlock)
      .toBeAbsent();

    s.loaded("settings", { ...DEFAULT_CLIENT_SETTINGS, threadDetailsItems: { tasks: true } })
      .loaded("taskList", null)
      .expect(tasksBlock)
      .toBeAbsent()
      .loaded("taskList", {
        steps: [{ id: "1", text: "Write the fix", status: "running" }],
      })
      .expect(tasksBlock)
      .toExist();
  }),
);

it.effect("hides Repositories on its own toggle, not Git actions', as apps/web (#50033)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, { ...props, threadId: null });
    const repositoriesBlock = HtmlLocator.role("button", { name: "Move Repositories" });
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .loaded("settings", {
        ...DEFAULT_CLIENT_SETTINGS,
        threadDetailsItems: { gitActions: false, repositories: true },
      })
      .expectMount(FitDetailsDensity({ density: "full" }))
      .expect(repositoriesBlock)
      .toExist();
    s.loaded("settings", {
      ...DEFAULT_CLIENT_SETTINGS,
      threadDetailsItems: { gitActions: true, repositories: false },
    })
      .expect(repositoriesBlock)
      .toBeAbsent();
    // Git actions starts hidden; turning it on keeps Repositories as it was shown.
    const defaults = {
      threadDetailsItems: {},
      threadDetailsOrder: [],
      threadDetailsUsageEnabled: false,
    };
    const visibility = resolveThreadDetailsVisibility(defaults);
    assert.deepInclude(visibility, { gitActions: false, branch: true, repositories: true });
    assert.deepStrictEqual(setThreadDetailsItem(defaults, "gitActions", true), {
      threadDetailsItems: { gitActions: true, repositories: true },
    });
  }),
);

const decodeIssue = Schema.decodeSync(ThreadIssueLink);
const issue = (key: string) =>
  decodeIssue({
    tracker: "github",
    host: "github.com",
    scope: "acme/api",
    key,
    projectId: "project-1",
    url: `https://github.com/acme/api/issues/${key}`,
    source: "agent",
    linkedAt: "2026-12-03T00:00:00.000Z",
    displayKey: `#${key}`,
    title: `Issue ${key}`,
  });

it.effect("keeps a thread's expanded issue list open across mounts, per thread", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, true)
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("facts")
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .loaded("relations", {
        projectId: ProjectId.make("project-1"),
        current: null,
        others: [],
        lineage: [],
        runningCount: 0,
        issues: [issue("1"), issue("2")],
      })
      .keepPending("tracksFolders")
      .expectMount(FitDetailsDensity({ density: "full" }))
      .expect(HtmlLocator.role("button", { name: "Issue #2: Issue 2" }))
      .toExist();

    const collapse = ThreadDetailsIssuesExpanded.set(
      threadDetailsExpandedKey(
        { environmentId: memoryEnvironmentId, threadId: props.threadId },
        "issues",
      ),
      false,
    );
    s.click(HtmlLocator.role("button", { name: "Show less" }))
      .expectExact(collapse)
      .resolve(collapse, Component.noop);
  }),
);

it.effect(
  "issue rows show the issue's state, tracker, assignees and comment count, as apps/web",
  () =>
    Effect.gen(function* () {
      const detail = {
        ...SourceControlFixtures.memoryIssue(),
        commentCount: 1234,
        state: { category: "closed" as const, name: "Closed", closeReason: "completed" },
        assignees: [
          { login: "ada", name: "Ada Lovelace", avatarUrl: null },
          { login: "grace", name: "", avatarUrl: null },
        ],
      };
      const link = decodeIssue({
        tracker: detail.tracker,
        host: detail.host,
        scope: detail.scope,
        key: detail.key,
        projectId: detail.projectId,
        url: detail.url,
        source: "agent",
        linkedAt: "2026-12-03T00:00:00.000Z",
        displayKey: detail.displayKey,
        title: detail.title,
      });
      const s = yield* HtmlScene.make(ThreadDetailsCard, props);
      s.shared(I18n, { locale: "en" })
        .shared(StoredLastInvokedScripts, {})
        .shared(ThreadDetailsPullRequestsExpanded, false)
        .shared(ThreadDetailsIssuesExpanded, false)
        .keepPending("vcs")
        .keepPending("access")
        .loaded(
          "config",
          ServerConfigFixtures.serverConfig({ environment: { capabilities: { issues: true } } }),
        )
        .keepPending("remoteOpen")
        .keepPending("remoteEditors")
        .keepPending("facts")
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .loaded("relations", {
          projectId: ProjectId.make("project-1"),
          current: null,
          others: [],
          lineage: [],
          runningCount: 0,
          issues: [link],
        })
        .loaded(
          "issueDetails",
          {
            reference: {
              environmentId: memoryEnvironmentId,
              projectId: detail.projectId,
              tracker: detail.tracker,
              host: detail.host ?? "",
              scope: detail.scope,
              key: detail.key,
            },
          },
          detail,
        )
        .keepPending("tracksFolders")
        .expectMount(FitDetailsDensity({ density: "full" }))
        .expect(HtmlLocator.role("img", { name: "1,234 comments" }))
        .toExist()
        .expect(HtmlLocator.role("img", { name: "Closed" }))
        .toExist()
        .expect(HtmlLocator.role("img", { name: "GitHub" }))
        .toExist()
        .expect(HtmlLocator.role("img", { name: "Assignees: Ada Lovelace and grace" }))
        .toExist();
    }),
);

const remoteTask = Schema.decodeSync(OrchestrationV2Subagent)({
  id: "node-remote",
  threadId: "thread-1",
  runId: null,
  parentNodeId: "node-root",
  origin: "app_owned",
  createdBy: "agent",
  driver: "codex",
  providerInstanceId: "codex",
  providerThreadId: null,
  childThreadId: null,
  remoteChild: { environmentId: "build-box", threadId: "remote-thread", label: "Build box" },
  nativeTaskRef: null,
  prompt: "Run the suite",
  title: "Run the suite",
  model: null,
  status: "completed",
  result: "Done",
  startedAt: at(0),
  completedAt: at(90),
  updatedAt: at(90),
});

// Its thread on the linked environment, at work again after a follow-up.
const remoteThreadAtWork = Schema.decodeSync(OrchestrationV2ThreadShell)({
  id: "remote-thread",
  projectId: "proj-box",
  title: "Run the suite",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: "remote-thread", parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "agent",
  creationSource: "server",
  latestRunId: "run-again",
  activeRunId: "run-again",
  status: "running",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: at(0),
  updatedAt: at(100),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

it.effect("lists a task delegated to a linked environment, on it with its timer, as apps/web", () =>
  Effect.gen(function* () {
    const parent = Projection.projection("thread-1", { subagents: [remoteTask] });
    const finished = deriveThreadRelations(parent);
    assert.deepStrictEqual(
      finished.lineage.map((row) => [row.title, row.group, row.status, row.remote?.label]),
      [["Run the suite", "previous", "completed", "Build box"]],
    );
    // A follow-up has the task at work again: it runs, timed afresh.
    const reopened = deriveThreadRelations(
      parent,
      [],
      new Map([["build-box", { live: true, threads: [remoteThreadAtWork] }]]),
    );
    assert.deepStrictEqual(
      reopened.lineage.map((row) => [row.group, row.status, row.agent?.startedAt]),
      [["active", "running", null]],
    );
    assert.strictEqual(reopened.runningCount, 1);
    // Its environment's shell lacks the thread: the title that environment gave is shown.
    const lookedUp = deriveThreadRelations(
      parent,
      [],
      new Map([
        [
          "build-box",
          { live: true, threads: [], titles: new Map([["remote-thread", "Fix the flaky suite"]]) },
        ],
      ]),
    );
    assert.deepStrictEqual(
      lookedUp.lineage.map((row) => row.title),
      ["Fix the flaky suite"],
    );

    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("facts")
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .loaded("relations", reopened)
      .keepPending("tracksFolders")
      .keepPending("linkedOpens")
      .expectMount(FitDetailsDensity({ density: "full" }))
      .expect(Locator.text("on Build box"))
      .toExist()
      .click(HtmlLocator.role("button", { name: /Run the suite/ }))
      .emitted(
        ThreadDetailsCardEvents.RequestedOpenLinkedThread({
          target: {
            viaEnvironmentId: memoryEnvironmentId,
            environmentId: EnvironmentId.make("build-box"),
            threadId: ThreadId.make("remote-thread"),
            label: "Build box",
            title: "Run the suite",
          },
        }),
      );
  }),
);

it.effect(
  "offers Open subagents for finished children only while the Subagents tab has them, as apps/web (#59734)",
  () =>
    Effect.gen(function* () {
      const finished = deriveThreadRelations(
        Projection.projection("thread-1", { subagents: [remoteTask] }),
      );
      const scene = (available: boolean) =>
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(ThreadDetailsCard, props);
          s.shared(I18n, { locale: "en" })
            .shared(StoredLastInvokedScripts, {})
            .shared(ThreadDetailsPullRequestsExpanded, false)
            .shared(ThreadDetailsIssuesExpanded, false)
            .keepPending("vcs")
            .keepPending("access")
            .keepPending("config")
            .keepPending("remoteOpen")
            .keepPending("remoteEditors")
            .keepPending("facts")
            .loaded("settings", DEFAULT_CLIENT_SETTINGS)
            .loaded("relations", finished)
            .loaded("subagents", { available, tab: null, key: null, activeKey: null })
            .keepPending("tracksFolders")
            .keepPending("linkedOpens")
            .expectMount(FitDetailsDensity({ density: "full" }));
          return s;
        });
      // An archived child stays a Previous agents row, but the Subagents tab leaves it out.
      (yield* scene(false))
        .expect(HtmlLocator.role("button", { name: "Open subagents in panel" }))
        .toBeAbsent();
      (yield* scene(true))
        .expect(HtmlLocator.role("button", { name: "Open subagents in panel" }))
        .toExist();
    }),
);

it("shows follow-ups queued to one linked-environment thread in that thread's one row (#58724)", () => {
  const task = (id: string, status: "completed" | "running" | "pending", from: number) => ({
    ...remoteTask,
    id: NodeId.make(id),
    status,
    startedAt: at(from),
    completedAt: status === "completed" ? at(from + 60) : null,
    updatedAt: at(from),
  });
  const relations = deriveThreadRelations(
    Projection.projection("thread-1", {
      subagents: [
        task("node-delegate", "completed", 0),
        task("node-follow-up-1", "running", 100),
        task("node-follow-up-2", "pending", 200),
      ],
    }),
  );
  assert.deepStrictEqual(
    relations.lineage.map((row) => [row.group, row.status]),
    [["active", "running"]],
  );
  assert.strictEqual(relations.runningCount, 1);
});

it.effect(
  "reads the Changes totals again when the agent may have changed the workspace, as apps/web",
  () =>
    Effect.gen(function* () {
      const revisioned = { ...props, workspaceRevision: "turn-1" };
      const load = { environmentId: props.environmentId, cwd: props.cwd, threadId: props.threadId };
      const s = yield* HtmlScene.make(ThreadDetailsCard, revisioned);
      s.shared(StoredLastInvokedScripts, {})
        .shared(ThreadDetailsPullRequestsExpanded, false)
        .shared(ThreadDetailsIssuesExpanded, false)
        .expectMount(FitDetailsDensity({ density: "full" }));
      s.shared(I18n, { locale: "en" })
        .keepPending("access")
        .keepPending("config")
        .keepPending("remoteOpen")
        .keepPending("remoteEditors")
        .keepPending("settings")
        .keepPending("relations")
        .keepPending("facts")
        .loaded("vcs", {
          isRepo: true,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: "t3/feature",
          hasWorkingTreeChanges: true,
          workingTree: { files: [], insertions: 3, deletions: 1 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        })
        .expectExact(LoadBranchChanges.make(load))
        .resolve(
          LoadBranchChanges,
          ThreadDetailsCardMessage.LoadedBranchChanges({ changes: null }),
        );
      s.props({ ...revisioned, workspaceRevision: "turn-2" })
        .subscription(
          'workspace-revision:"turn-2"',
          ThreadDetailsCardMessage.ChangedWorkspaceRevision({ revision: "turn-2" }),
        )
        .expectExact(LoadBranchChanges.make({ ...load, fresh: true }))
        .resolve(
          LoadBranchChanges,
          ThreadDetailsCardMessage.LoadedBranchChanges({ changes: null }),
        );
    }),
);

it.effect("breaks the Changes row down by kind of file, lock files as generated (#51495)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    const breakdown = Locator.attr("data-change-breakdown");
    s.shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
      .expectMount(FitDetailsDensity({ density: "full" }));
    s.shared(I18n, { locale: "en" })
      .keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("settings")
      .keepPending("relations")
      .keepPending("facts")
      .keepPending("vcs")
      // While git status loads, placeholders stand in for the totals, never +0 -0.
      .expect(Locator.text("Loading totals"))
      .toExist()
      .expect(Locator.text("+0"))
      .toBeAbsent()
      .loaded("vcs", {
        isRepo: true,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: "t3/feature",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [
            { path: "src/app.ts", insertions: 5, deletions: 1 },
            { path: "src/app.test.ts", insertions: 3, deletions: 0 },
            { path: "pdm.lock", insertions: 40, deletions: 2 },
          ],
          insertions: 48,
          deletions: 3,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      })
      .resolve(LoadBranchChanges, ThreadDetailsCardMessage.LoadedBranchChanges({ changes: null }))
      .givenChild(Tooltip.Self, "changes", { open: true, opened: true })
      .expect(Locator.inside(breakdown, Locator.text("Generated")))
      .toExist()
      .expect(Locator.inside(breakdown, Locator.text("Tests")))
      .toExist()
      .expect(Locator.inside(breakdown, Locator.text("Mocks")))
      .toBeAbsent()
      .expect(Locator.inside(breakdown, Locator.text("+48")))
      .toExist();
  }),
);

const decodeSubagent = Schema.decodeSync(OrchestrationV2Subagent);

it("cuts an untitled workflow's prompt without splitting a flag or joined emoji, as apps/web", () => {
  const untitledWorkflow = (prompt: string) =>
    decodeSubagent({
      ...remoteTask,
      remoteChild: undefined,
      childThreadId: "thread-workflow",
      prompt,
      title: null,
      status: "running",
      completedAt: null,
      result: null,
      workflow: { phases: [], agents: [] },
    });
  const labels = [`${"x".repeat(75)}🇺🇸 and more`, `${"x".repeat(72)}👨‍👩‍👧 and more`].map(
    (prompt) =>
      deriveThreadRelations(
        Projection.projection("thread-1", { subagents: [untitledWorkflow(prompt)] }),
      ).lineage[0]?.workflow?.label,
  );
  assert.deepStrictEqual(labels, [`${"x".repeat(75)}...`, `${"x".repeat(72)}...`]);
});

const decodeShell = Schema.decodeSync(OrchestrationV2ThreadShell);
const encodeShell = Schema.encodeSync(OrchestrationV2ThreadShell);

it("leaves out forks the tag filter hides, as apps/web (#29053)", () => {
  const fork = (id: string, tags: ReadonlyArray<string>) =>
    decodeShell({
      ...encodeShell(remoteThreadAtWork),
      id,
      title: id,
      lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
      forkedFrom: { type: "run", threadId: "thread-1", runId: "run-1" },
      tags,
    });
  const shells = [fork("fork-open", []), fork("fork-secret", ["private"])];
  const parent = Projection.projection("thread-1");
  const titles = (hidden: ReadonlySet<string> | null) =>
    deriveThreadRelations(parent, shells, new Map(), hidden).lineage.map((row) => row.title);
  assert.deepStrictEqual(titles(null), ["fork-open", "fork-secret"]);
  assert.deepStrictEqual(titles(hiddenThreadIds(memoryEnvironmentId, shells, ["private"])), [
    "fork-open",
  ]);
});
