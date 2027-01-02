import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import * as Component from "effect/ui/Component";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the editor menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { Tooltip } from "../../ui/index.ts";
import { serverConfig } from "../../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { FitDetailsDensity } from "./details/detailsDensity.ts";
import { resolveThreadDetailsVisibility, setThreadDetailsItem } from "./details/items.ts";
import {
  deriveThreadRelations,
  lineageWithTitles,
  untitledLineage,
} from "../../domain/thread/detailsData.ts";
import { hiddenThreadIds } from "../../domain/thread/subagentsOverview.ts";
import * as Projection from "../../../testkit/fixtures/Timeline.ts";
import {
  ThreadDetailsCard,
  ThreadDetailsCardMessage,
  LoadBranchChanges,
  UpdateItemSettings,
} from "./ThreadDetailsCard.ts";
import { FailedCommits } from "./failedCommits.ts";
import { StoredLastInvokedScripts } from "./lastInvokedScripts.ts";
import {
  ThreadDetailsIssuesExpanded,
  ThreadDetailsPullRequestsExpanded,
} from "./threadDetailsExpanded.ts";

const { at } = Projection;

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: LOCAL_ENVIRONMENT_ID,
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
      .shared(FailedCommits, null)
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
        .shared(FailedCommits, null)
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

it.effect("hides Repositories on its own toggle, not Git actions', as apps/web (#50033)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, { ...props, threadId: null });
    const repositoriesBlock = HtmlLocator.role("button", { name: "Move Repositories" });
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
      .shared(FailedCommits, null)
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
            .shared(FailedCommits, null)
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

it.effect(
  "Space in a clicked Related threads list scrolls it instead of typing, as apps/web (#69793)",
  () =>
    Effect.gen(function* () {
      const relations = deriveThreadRelations(
        Projection.projection("thread-1", { subagents: [remoteTask] }),
      );
      const s = yield* HtmlScene.make(ThreadDetailsCard, props);
      s.shared(I18n, { locale: "en" })
        .shared(StoredLastInvokedScripts, {})
        .shared(ThreadDetailsPullRequestsExpanded, false)
        .shared(ThreadDetailsIssuesExpanded, false)
        .shared(FailedCommits, null)
        .keepPending("vcs")
        .keepPending("access")
        .keepPending("config")
        .keepPending("remoteOpen")
        .keepPending("remoteEditors")
        .keepPending("facts")
        .loaded("settings", DEFAULT_CLIENT_SETTINGS)
        .loaded("relations", relations)
        .loaded("subagents", { available: false, tab: null, key: null, activeKey: null })
        .keepPending("tracksFolders")
        .keepPending("linkedOpens")
        .expectMount(FitDetailsDensity({ density: "full" }))
        .click(HtmlLocator.role("button", { name: /^Previous agents/ }))
        // Type-to-focus leaves a key to the focused element that names it.
        .expect(
          Locator.and(
            HtmlLocator.label("Related threads"),
            Locator.attr("aria-keyshortcuts", "Space Shift+Space"),
          ),
        )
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

it("a finished subagent whose thread was deleted leaves Lineage, as apps/web (#64832)", () => {
  const child = {
    ...remoteTask,
    id: NodeId.make("node-local"),
    remoteChild: undefined,
    childThreadId: ThreadId.make("child-1"),
  };
  const parent = Projection.projection("thread-1", { subagents: [child] });
  // The parent's own shell stands for a loaded list; the child's is missing from it.
  const shells = [
    decodeShell({
      ...encodeShell(remoteThreadAtWork),
      id: "thread-1",
      lineage: { rootThreadId: "thread-1", parentThreadId: null, relationshipToParent: null },
    }),
  ];
  const rows = (complete: boolean, titles: ReadonlyMap<string, string>, pending = false) => {
    const excluded = complete ? new Set([ThreadId.make("child-1")]) : null;
    const relations = deriveThreadRelations(parent, shells, new Map(), null, excluded);
    return {
      lookedUp: untitledLineage(relations),
      titles: lineageWithTitles(relations, titles, pending).lineage.map((row) => row.title),
    };
  };
  // Until the family read settles the missing shell proves nothing.
  assert.deepStrictEqual(rows(false, new Map([["child-1", ""]])), {
    lookedUp: [],
    titles: ["Run the suite"],
  });
  // Then the title lookup decides: shown while it runs, gone once it answers without the thread.
  assert.deepStrictEqual(rows(true, new Map(), true).titles, ["Run the suite"]);
  assert.deepStrictEqual(rows(true, new Map([["child-1", ""]])), {
    lookedUp: [ThreadId.make("child-1")],
    titles: [],
  });
  assert.deepStrictEqual(rows(true, new Map([["child-1", "Archived suite"]])).titles, [
    "Run the suite",
  ]);
});

it.effect("breaks the Changes row down by kind of file, lock files as generated (#51495)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    const breakdown = Locator.attr("data-change-breakdown");
    s.shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
      .shared(FailedCommits, null)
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
      .expect(Locator.text("Loading totals", { exact: false }))
      .toExist()
      .expect(Locator.text("+0", { exact: false }))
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
      .expectMount(Tooltip.PassWheelThrough({}))
      .expect(Locator.inside(breakdown, Locator.text("Generated", { exact: false })))
      .toExist()
      .expect(Locator.inside(breakdown, Locator.text("Tests", { exact: false })))
      .toExist()
      .expect(Locator.inside(breakdown, Locator.text("Mocks", { exact: false })))
      .toBeAbsent()
      .expect(Locator.inside(breakdown, Locator.text("+48", { exact: false })))
      .toExist();
  }),
);

it.effect(
  "the Changes row keeps the comparison branch visible and four-digit totals exact, as apps/web (#69651)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsCard, props);
      s.shared(StoredLastInvokedScripts, {})
        .shared(ThreadDetailsPullRequestsExpanded, false)
        .shared(ThreadDetailsIssuesExpanded, false)
        .shared(FailedCommits, null)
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
          hasPrimaryRemote: true,
          hasOnlyOriginRemote: true,
          isDefaultRef: false,
          refName: "t3/feature",
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        })
        .resolve(
          LoadBranchChanges,
          ThreadDetailsCardMessage.LoadedBranchChanges({
            changes: {
              insertions: 9_999,
              deletions: 10_000,
              baseRef: "origin/main",
              breakdown: null,
            },
          }),
        )
        // With only origin, its name takes room from the branch; the tooltip keeps the full ref.
        .expect(Locator.text("vs main", { exact: true }))
        .toHaveAttribute("title", "vs origin/main")
        .expect(Locator.text("+9,999", { exact: true }))
        .toExist()
        .expect(Locator.text("-10k", { exact: true }))
        .toExist();
    }),
);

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
  assert.deepStrictEqual(titles(hiddenThreadIds(LOCAL_ENVIRONMENT_ID, shells, ["private"])), [
    "fork-open",
  ]);
});

it.effect(
  "a draft for a new worktree leaves out the checkout's changes, as apps/web (#64014)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadDetailsCard, {
        ...props,
        threadId: null,
        draftPicksBranch: true,
        awaitsNewWorktree: true,
      });
      s.shared(StoredLastInvokedScripts, {})
        .shared(ThreadDetailsPullRequestsExpanded, false)
        .shared(ThreadDetailsIssuesExpanded, false)
        .shared(FailedCommits, null)
        .expectMount(FitDetailsDensity({ density: "full" }));
      s.shared(I18n, { locale: "en" })
        .keepPending("access")
        .keepPending("config")
        .keepPending("remoteOpen")
        .keepPending("remoteEditors")
        .keepPending("settings")
        .loaded("vcs", {
          isRepo: true,
          hasPrimaryRemote: false,
          isDefaultRef: true,
          refName: "main",
          hasWorkingTreeChanges: true,
          workingTree: {
            files: [{ path: "src/app.ts", insertions: 5, deletions: 1 }],
            insertions: 5,
            deletions: 1,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        })
        .expect(HtmlLocator.role("button", { name: /^Changes/ }))
        .toBeAbsent()
        .expect(Locator.text("+5", { exact: false }))
        .toBeAbsent();
    }),
);

it.effect("names Cursor as Grok Build until Shift is held over the open editor picker", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadDetailsCard, props);
    const item = (name: string) => HtmlLocator.role("menuitem", { name });
    s.shared(I18n, { locale: "en" })
      .shared(StoredLastInvokedScripts, {})
      .shared(ThreadDetailsPullRequestsExpanded, false)
      .shared(ThreadDetailsIssuesExpanded, false)
      .shared(FailedCommits, null)
      .keepPending("vcs")
      .keepPending("access")
      .keepPending("relations")
      .keepPending("facts")
      .loaded("config", serverConfig({ availableEditors: ["cursor", "vscode"] }))
      .loaded("remoteOpen", { state: { mode: "local-exec" }, label: null })
      .loaded("remoteEditors", [])
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .expectMount(FitDetailsDensity({ density: "full" }))
      .childEmit(
        Menu,
        "editor",
        MenuEvents.RequestedOpen({ triggerId: null, reason: "trigger-press" }),
      )
      .expect(item("Grok Build"))
      .toExist()
      .fireDocument("keydown", { key: "Shift", shift: true })
      .expect(item("Cursor"))
      .toExist()
      .expect(item("Grok Build"))
      .toBeAbsent()
      .fireDocument("keyup", { key: "Shift", shift: false })
      .expect(item("Grok Build"))
      .toExist();
  }),
);
