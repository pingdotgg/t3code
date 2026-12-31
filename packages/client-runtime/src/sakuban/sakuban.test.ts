import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadSpecOrigin } from "@t3tools/contracts/sakuban";
import { buildWorkspace, compileContext, hashText } from "@t3tools/shared/sakuban";

import type { EnvironmentProject, EnvironmentThreadShell } from "../state/models.ts";
import type { ProjectGroupingSettings } from "../state/projectGrouping.ts";
import {
  buildProjectOverviewModel,
  canApplyRedoEntry,
  canApplyUndoEntry,
  commitSpecRedo,
  commitSpecUndo,
  declinedProposalId,
  EMPTY_UNDO_STACK,
  indexThreadsBySection,
  isSpecThreadDrifted,
  isSpecThreadSteered,
  isThreadMessagesSteered,
  MAX_SPEC_UNDO_ENTRIES,
  peekSpecRedo,
  peekSpecUndo,
  pushSpecUndo,
  rankSearchSections,
  resolveProjectCheckouts,
  splitProposals,
  type SpecUndoEntry,
} from "./index.ts";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJECT_A = ProjectId.make("proj-a");
const PROJECT_B = ProjectId.make("proj-b");

const DEFAULT_GROUPING: ProjectGroupingSettings = {
  sidebarProjectGroupingMode: "repository",
  sidebarProjectGroupingOverrides: {},
};

function makeProject(overrides: Partial<EnvironmentProject> = {}): EnvironmentProject {
  return {
    id: PROJECT_A,
    environmentId: ENV_LOCAL,
    title: "t3code",
    hasCustomTitle: false,
    workspaceRoot: "/Users/dev/t3code",
    repositoryIdentity: {
      canonicalKey: "github.com/t3tools/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/t3tools/t3code",
      },
      displayName: "t3tools/t3code",
      provider: "github",
      owner: "t3tools",
      name: "t3code",
      rootPath: "/Users/dev/t3code",
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    pinnedAt: null,
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  } as EnvironmentProject;
}

function makeThread(
  overrides: Partial<EnvironmentThreadShell> & { specOrigin?: ThreadSpecOrigin } = {},
): EnvironmentThreadShell {
  const { specOrigin, ...rest } = overrides;
  return {
    environmentId: ENV_LOCAL,
    id: ThreadId.make("thread-1"),
    projectId: PROJECT_A,
    title: "Implement auth",
    providerInstanceId: "codex" as ProviderInstanceId,
    modelSelection: { instanceId: "codex" as ProviderInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingBackgroundTasks: [],
    hasActionableProposedPlan: false,
    providerInstanceHistory: [],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:05:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    deletedAt: null,
    source: {
      specOrigin,
      pendingRuntimeRequest: null,
    } as EnvironmentThreadShell["source"],
    ...rest,
  };
}

function makeSampleWorkspace(body = "Implement login flow.") {
  const content = [
    "# Auth",
    "",
    '## Login <!-- section:id="login" status="in-progress" -->',
    "",
    body,
    "",
    '## Logout <!-- section:id="logout" status="done" -->',
    "",
    "Clear session cookie.",
    "",
  ].join("\n");
  return buildWorkspace([
    {
      path: "01-auth.md",
      content,
      hash: hashText(content),
      mtimeMs: 1,
    },
  ]);
}

describe("resolveProjectCheckouts", () => {
  it("resolves a single checkout without ambiguity", () => {
    const project = makeProject();
    const resolved = resolveProjectCheckouts({
      projectKey: "github.com/t3tools/t3code",
      projects: [project],
      groupingSettings: DEFAULT_GROUPING,
      preferredEnvironmentId: ENV_LOCAL,
      environmentLabelById: new Map([[ENV_LOCAL, "MacBook"]]),
    });

    expect(resolved.active).toBe(project);
    expect(resolved.candidates).toHaveLength(1);
    expect(resolved.candidates[0]?.environmentLabel).toBe("MacBook");
    expect(resolved.isAmbiguous).toBe(false);
  });

  it("marks multi-checkout repository groups ambiguous until explicitly disambiguated", () => {
    const local = makeProject({ id: PROJECT_A, environmentId: ENV_LOCAL });
    const remote = makeProject({
      id: PROJECT_B,
      environmentId: ENV_REMOTE,
      workspaceRoot: "/srv/t3code",
      repositoryIdentity: {
        ...local.repositoryIdentity!,
        rootPath: "/srv/t3code",
      },
    });

    const ambiguous = resolveProjectCheckouts({
      projectKey: "github.com/t3tools/t3code",
      projects: [local, remote],
      groupingSettings: DEFAULT_GROUPING,
      preferredEnvironmentId: ENV_REMOTE,
      environmentLabelById: new Map([
        [ENV_LOCAL, "MacBook"],
        [ENV_REMOTE, "Linux Box"],
      ]),
    });

    expect(ambiguous.candidates).toHaveLength(2);
    expect(ambiguous.active).toBe(remote);
    expect(ambiguous.isAmbiguous).toBe(true);

    const disambiguated = resolveProjectCheckouts({
      projectKey: "github.com/t3tools/t3code",
      projects: [local, remote],
      groupingSettings: DEFAULT_GROUPING,
      preferredEnvironmentId: ENV_REMOTE,
      requestedEnvironmentId: ENV_LOCAL,
      requestedProjectId: PROJECT_A,
    });

    expect(disambiguated.active).toBe(local);
    expect(disambiguated.isAmbiguous).toBe(false);
  });

  it("falls back to direct project id / physical key lookup", () => {
    const project = makeProject({ repositoryIdentity: null });
    const resolved = resolveProjectCheckouts({
      projectKey: `${ENV_LOCAL}:${PROJECT_A}`,
      projects: [project],
      groupingSettings: DEFAULT_GROUPING,
      preferredEnvironmentId: ENV_LOCAL,
    });
    expect(resolved.active).toBe(project);
    expect(resolved.isAmbiguous).toBe(false);
  });
});

describe("drift & steering helpers", () => {
  it("detects spec drift when compiled context revision changes", () => {
    const wsBefore = makeSampleWorkspace("Original body.");
    const compiled = compileContext(wsBefore, "01-auth#login", "slice")!;
    const thread = makeThread({
      specOrigin: {
        sectionRef: "01-auth#login",
        scope: "slice",
        revision: compiled.revision,
      },
    });

    expect(isSpecThreadDrifted(thread, wsBefore)).toBe(false);
    expect(isSpecThreadDrifted(thread, null)).toBe(false);

    const wsAfter = makeSampleWorkspace("Updated body with new requirement.");
    expect(isSpecThreadDrifted(thread, wsAfter)).toBe(true);
  });

  it("detects steered threads from timestamps and user message counts", () => {
    const origin: ThreadSpecOrigin = {
      sectionRef: "01-auth#login",
      scope: "slice",
      revision: "rev-1",
    };
    const unsteered = makeThread({
      specOrigin: origin,
      createdAt: "2026-01-01T00:00:00.000Z",
      latestUserAuthoredMessageAt: "2026-01-01T00:00:01.000Z",
    });
    const steered = makeThread({
      specOrigin: origin,
      createdAt: "2026-01-01T00:00:00.000Z",
      latestUserAuthoredMessageAt: "2026-01-01T00:01:00.000Z",
    });

    expect(isSpecThreadSteered(unsteered)).toBe(false);
    expect(isSpecThreadSteered(steered)).toBe(true);
    expect(isThreadMessagesSteered(1)).toBe(false);
    expect(isThreadMessagesSteered(2)).toBe(true);
  });
});

describe("indexThreadsBySection & buildProjectOverviewModel", () => {
  it("groups threads by sectionRef and builds project overview counts", () => {
    const workspace = makeSampleWorkspace();
    const compiled = compileContext(workspace, "01-auth#login", "slice")!;

    const workingThread = makeThread({
      id: ThreadId.make("t-working"),
      specOrigin: {
        sectionRef: "01-auth#login",
        scope: "slice",
        revision: compiled.revision,
      },
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "codex" as ProviderInstanceId,
        providerName: null,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
    });

    const attentionDriftedThread = makeThread({
      id: ThreadId.make("t-attention"),
      hasPendingApprovals: true,
      specOrigin: {
        sectionRef: "01-auth#login",
        scope: "slice",
        revision: "stale-revision",
      },
    });

    const settledThread = makeThread({
      id: ThreadId.make("t-settled"),
      settledAt: "2026-01-01T00:10:00.000Z",
      specOrigin: {
        sectionRef: "01-auth#logout",
        scope: "slice",
        revision: "rev-old",
      },
    });

    const unlinkedThread = makeThread({
      id: ThreadId.make("t-unlinked"),
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    const threads = [workingThread, attentionDriftedThread, settledThread, unlinkedThread];
    const bySection = indexThreadsBySection(threads, workspace);

    const loginBucket = bySection.get("01-auth#login")!;
    expect(loginBucket.all).toHaveLength(2);
    expect(loginBucket.active).toHaveLength(2);
    expect(loginBucket.working).toEqual([workingThread]);
    expect(loginBucket.needsAttention).toEqual([attentionDriftedThread]);
    expect(loginBucket.driftedCount).toBe(1);

    const logoutBucket = bySection.get("01-auth#logout")!;
    expect(logoutBucket.settled).toEqual([settledThread]);
    expect(logoutBucket.active).toHaveLength(0);

    const overview = buildProjectOverviewModel({
      projectId: PROJECT_A,
      environmentId: ENV_LOCAL,
      threads,
      workspace,
    });

    expect(overview.needsAttention).toEqual([attentionDriftedThread]);
    expect(overview.working).toEqual([workingThread]);
    expect(overview.recentUnlinked).toEqual([unlinkedThread]);
    expect(overview.totalLinkedThreads).toBe(3);
    expect(overview.totalActiveThreads).toBe(3);
    expect(overview.specChapters).toEqual([
      {
        key: "01-auth",
        path: "01-auth.md",
        title: "Auth",
        sectionCount: 3,
        doneCount: 1,
        inProgressCount: 1,
        readyCount: 0,
        activeThreadCount: 2,
        attentionCount: 1,
        firstSectionRef: "01-auth#auth",
      },
    ]);
  });

  it("excludes settled and snoozed threads from needsAttention and working", () => {
    const workspace = makeSampleWorkspace();
    const settledWithApproval = makeThread({
      id: ThreadId.make("t-settled-approval"),
      settledAt: "2026-01-01T00:10:00.000Z",
      hasPendingApprovals: true,
      specOrigin: {
        sectionRef: "01-auth#login",
        scope: "slice",
        revision: "rev-1",
      },
    });
    const snoozedWithPlan = makeThread({
      id: ThreadId.make("t-snoozed-plan"),
      snoozedUntil: "2026-01-02T00:00:00.000Z",
      snoozedAt: "2026-01-01T00:00:00.000Z",
      hasActionableProposedPlan: true,
      specOrigin: {
        sectionRef: "01-auth#login",
        scope: "slice",
        revision: "rev-1",
      },
    });
    const snoozedWorking = makeThread({
      id: ThreadId.make("t-snoozed-working"),
      snoozedUntil: "2026-01-02T00:00:00.000Z",
      snoozedAt: "2026-01-01T00:00:00.000Z",
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "codex" as ProviderInstanceId,
        providerName: null,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
      specOrigin: {
        sectionRef: "01-auth#login",
        scope: "slice",
        revision: "rev-1",
      },
    });

    const bySection = indexThreadsBySection([settledWithApproval], workspace);
    const loginBucket = bySection.get("01-auth#login")!;
    expect(loginBucket.needsAttention).toEqual([]);
    expect(loginBucket.working).toEqual([]);

    const overview = buildProjectOverviewModel({
      projectId: PROJECT_A,
      environmentId: ENV_LOCAL,
      threads: [settledWithApproval, snoozedWithPlan, snoozedWorking],
      workspace,
      now: "2026-01-01T12:00:00.000Z",
    });
    expect(overview.needsAttention).toEqual([]);
    expect(overview.working).toEqual([]);
  });

  it("counts threads under a moved section's current chapter via marker id", () => {
    const workspace = makeSampleWorkspace();
    const movedThread = makeThread({
      id: ThreadId.make("t-moved"),
      hasPendingApprovals: true,
      specOrigin: {
        sectionRef: "00-old-chapter#login",
        scope: "slice",
        revision: "rev-1",
      },
    });

    const overview = buildProjectOverviewModel({
      projectId: PROJECT_A,
      environmentId: ENV_LOCAL,
      threads: [movedThread],
      workspace,
    });

    expect(overview.specChapters[0]?.key).toBe("01-auth");
    expect(overview.specChapters[0]?.activeThreadCount).toBe(1);
    expect(overview.specChapters[0]?.attentionCount).toBe(1);
  });
});

describe("conflict-safe spec undo stack", () => {
  function makeEntry(index: number): SpecUndoEntry {
    return {
      path: "01-auth.md",
      beforeContent: `v${index}`,
      afterContent: `v${index + 1}`,
      beforeHash: `hash-${index}`,
      afterHash: `hash-${index + 1}`,
      selectedRefBefore: "01-auth#login",
      selectedRefAfter: "01-auth#login",
      label: `Edit ${index}`,
    };
  }

  it("enforces conflict-safe hash checks for undo and redo", () => {
    const entry = makeEntry(1);
    expect(canApplyUndoEntry(entry, "hash-2")).toBe(true);
    expect(canApplyUndoEntry(entry, "external-edit-hash")).toBe(false);
    expect(canApplyUndoEntry(entry, null)).toBe(false);

    expect(canApplyRedoEntry(entry, "hash-1")).toBe(true);
    expect(canApplyRedoEntry(entry, "external-edit-hash")).toBe(false);
  });

  it("pushes, undoes, redoes, clears future on new push, and caps history at 100 entries", () => {
    let stack = EMPTY_UNDO_STACK;
    const e1 = makeEntry(1);
    const e2 = makeEntry(2);

    stack = pushSpecUndo(stack, e1);
    stack = pushSpecUndo(stack, e2);
    expect(peekSpecUndo(stack)).toBe(e2);
    expect(peekSpecRedo(stack)).toBeUndefined();

    stack = commitSpecUndo(stack);
    expect(peekSpecUndo(stack)).toBe(e1);
    expect(peekSpecRedo(stack)).toBe(e2);

    stack = commitSpecRedo(stack);
    expect(peekSpecUndo(stack)).toBe(e2);
    expect(peekSpecRedo(stack)).toBeUndefined();

    stack = commitSpecUndo(stack);
    stack = pushSpecUndo(stack, makeEntry(3));
    expect(peekSpecRedo(stack)).toBeUndefined();

    let capped = EMPTY_UNDO_STACK;
    for (let i = 0; i < MAX_SPEC_UNDO_ENTRIES + 15; i += 1) {
      capped = pushSpecUndo(capped, makeEntry(i));
    }
    expect(capped.past).toHaveLength(MAX_SPEC_UNDO_ENTRIES);
    expect(capped.past[0]?.label).toBe("Edit 15");
    expect(peekSpecUndo(capped)?.label).toBe(`Edit ${MAX_SPEC_UNDO_ENTRIES + 14}`);
  });
});

describe("rankSearchSections", () => {
  it("ranks title-prefix matches ahead of title-substring, ref/chapter, and body matches, and respects limit", () => {
    const content = [
      "# Overview",
      "",
      "## Body Hit",
      "Mentions auth in the body text.",
      "",
      "## User Authentication",
      "Title includes auth.",
      "",
      "## Auth Flow",
      "Title starts with auth.",
      "",
    ].join("\n");
    const ws = buildWorkspace([
      { path: "01-spec.md", content, hash: hashText(content), mtimeMs: 1 },
    ]);

    const ranked = rankSearchSections(ws, "auth");
    expect(ranked.map((s) => s.title)).toEqual(["Auth Flow", "User Authentication", "Body Hit"]);

    expect(rankSearchSections(ws, "auth", 2).map((s) => s.title)).toEqual([
      "Auth Flow",
      "User Authentication",
    ]);
    expect(rankSearchSections(null, "auth")).toEqual([]);
  });
});

describe("splitProposals", () => {
  it("partitions pending and declined proposals by thread + key + proposed hash", () => {
    const base = "# Intro\nOld body.\n";
    const proposed = "# Intro\nNew body.\n\n## Added\nExtra section.\n";
    const files = [
      {
        path: "01-intro.md",
        baseContent: base,
        proposedContent: proposed,
        currentContent: base,
      },
    ];
    const currentFiles = [{ path: "01-intro.md", content: base, hash: hashText(base), mtimeMs: 1 }];

    const initial = splitProposals(files, currentFiles, "thread-1", new Set());
    expect(initial.pending).toHaveLength(2);
    expect(initial.declined).toHaveLength(0);

    const declinedId = declinedProposalId("thread-1", initial.pending[0]!);
    const filtered = splitProposals(files, currentFiles, "thread-1", new Set([declinedId]));
    expect(filtered.pending).toHaveLength(1);
    expect(filtered.declined).toHaveLength(1);
    expect(filtered.declined[0]?.key).toBe(initial.pending[0]?.key);
  });
});
