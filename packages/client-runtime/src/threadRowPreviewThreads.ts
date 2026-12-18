import { presentThreadShell, type EnvironmentProject } from "./state/models.ts";
import type { EnvironmentThreadShell } from "./state/shell.ts";
import {
  type EnvironmentId,
  IssueTrackerKind,
  MessageId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type M } from "gt-i18n";

/** The states a sample thread can be in; each maps to the status the sidebar row derives. */
export type PreviewStatus =
  | "working"
  | "waiting"
  | "input"
  | "approval"
  | "failed"
  | "done"
  | "woke"
  | "idle";

interface PreviewSpec {
  readonly title: number;
  readonly status: PreviewStatus;
  readonly project: 0 | 1;
  readonly branch: string | null;
  readonly pullRequest: {
    readonly number: number;
    readonly state: "open" | "merged" | "closed";
    readonly draft: boolean;
  } | null;
  readonly issues: number;
  readonly deliveryStatus?: {
    readonly merged: boolean;
    readonly deployed: boolean;
    readonly inReview: boolean;
    readonly awaitingCommit: boolean;
    readonly awaitingPush: boolean;
    readonly awaitingMerge: boolean;
  } | null;
  readonly minutesAgo: number;
  /** Which machine the sample runs on, when the preview shows several. */
  readonly remote: boolean;
  /** Running subagents; a thread waiting on them reads as Waiting, as in the sidebar. */
  readonly subagents: number;
  readonly pinned?: boolean;
}

export interface PreviewThread {
  readonly thread: EnvironmentThreadShell;
  readonly pinned: boolean;
  readonly project: EnvironmentProject;
  readonly wokeAt: string | null;
  readonly remote: boolean;
}

const TITLES = [
  msg("Add dynamic workflows to mobile"),
  msg("Quick question about the sidebar"),
  msg({ context: "sample thread title" })`Fix the flaky deploy check`,
  msg({ context: "sample thread title" })`Rename the settings sections`,
  msg({ context: "sample thread title" })`Speed up the build cache`,
  msg({ context: "sample thread title" })`Review the onboarding copy`,
  msg({ context: "sample thread title" })`Upgrade the editor to the new API`,
  msg({
    context: "sample thread title, deliberately long",
  })`Find out why the sidebar jumps when the window is resized in split view`,
] as const;

const BRANCHES = [
  "t3/mobile-workflows",
  "fix/deploy-check",
  "feature/settings-rename",
  "perf/build-cache",
  "fix/sidebar-jumps-when-the-window-is-resized-in-split-view",
] as const;

/** A fixed set covering every status, so the first look at the preview shows each one. */
const EXAMPLES: ReadonlyArray<PreviewSpec> = [
  {
    title: 0,
    status: "working",
    project: 0,
    branch: BRANCHES[0],
    pullRequest: { number: 18642, state: "open", draft: false },
    issues: 2,
    minutesAgo: 4,
    remote: false,
    subagents: 0,
    pinned: true,
  },
  {
    title: 3,
    status: "input",
    project: 1,
    branch: BRANCHES[2],
    pullRequest: null,
    issues: 0,
    minutesAgo: 12,
    remote: true,
    subagents: 0,
  },
  {
    title: 2,
    status: "done",
    project: 0,
    branch: BRANCHES[1],
    pullRequest: { number: 18630, state: "merged", draft: false },
    issues: 1,
    deliveryStatus: {
      merged: true,
      deployed: true,
      inReview: false,
      awaitingCommit: false,
      awaitingPush: false,
      awaitingMerge: false,
    },
    minutesAgo: 35,
    remote: false,
    subagents: 0,
  },
  {
    title: 6,
    status: "approval",
    project: 1,
    branch: BRANCHES[3],
    pullRequest: { number: 18660, state: "open", draft: true },
    issues: 0,
    minutesAgo: 50,
    remote: true,
    subagents: 0,
  },
  {
    title: 5,
    status: "woke",
    project: 1,
    branch: null,
    pullRequest: null,
    issues: 0,
    minutesAgo: 180,
    remote: false,
    subagents: 0,
  },
  {
    title: 4,
    status: "waiting",
    project: 0,
    branch: BRANCHES[3],
    pullRequest: null,
    issues: 3,
    minutesAgo: 9,
    remote: true,
    subagents: 2,
  },
  {
    title: 7,
    status: "failed",
    project: 0,
    branch: BRANCHES[4],
    pullRequest: { number: 18501, state: "closed", draft: false },
    issues: 0,
    minutesAgo: 300,
    remote: false,
    subagents: 0,
  },
  {
    title: 1,
    status: "idle",
    project: 0,
    branch: null,
    pullRequest: null,
    issues: 0,
    minutesAgo: 2880,
    remote: false,
    subagents: 0,
  },
];

const STATUSES: ReadonlyArray<PreviewStatus> = [
  "working",
  "waiting",
  "input",
  "approval",
  "failed",
  "done",
  "woke",
  "idle",
  "idle",
];

// Mulberry32: one seed gives one mix, so a re-render keeps the threads it drew.
export function seededPreviewRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A new mix of sample threads, for checking a layout against threads it was not tuned for. */
function randomSpecs(random: () => number): ReadonlyArray<PreviewSpec> {
  const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(random() * values.length)]!;
  // Each title once, in a random order. A random sort comparator favors the original order.
  const titles = TITLES.map((_, index) => index);
  for (let index = titles.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [titles[index], titles[swap]] = [titles[swap]!, titles[index]!];
  }
  return titles.map((title) => {
    const status = pick(STATUSES);
    const running =
      status === "working" || status === "waiting" || status === "input" || status === "approval";
    return {
      title,
      status,
      project: random() < 0.6 ? 0 : 1,
      branch: random() < 0.7 ? pick(BRANCHES) : null,
      pullRequest:
        random() < 0.5
          ? {
              number: 18000 + Math.floor(random() * 900),
              state: pick(["open", "open", "merged", "closed"] as const),
              draft: random() < 0.2,
            }
          : null,
      issues: random() < 0.4 ? 1 + Math.floor(random() * 3) : 0,
      deliveryStatus:
        random() < 0.35
          ? {
              merged: true,
              deployed: random() < 0.5,
              inReview: false,
              awaitingCommit: false,
              awaitingPush: false,
              awaitingMerge: false,
            }
          : null,
      // A run in progress started minutes ago; anything else may be days old.
      minutesAgo: running ? 1 + Math.floor(random() * 45) : Math.floor(2 + random() * 4000),
      remote: random() < 0.4,
      subagents: status === "waiting" ? 1 + Math.floor(random() * 3) : 0,
      pinned: random() < 0.15,
    };
  });
}

const iso = (now: number, minutesAgo: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(now - minutesAgo * 60_000));

function previewProjects(
  environmentId: EnvironmentId,
): readonly [EnvironmentProject, EnvironmentProject] {
  const project = (id: string, title: string, text: string, color: "blue" | "emerald") =>
    ({
      environmentId,
      id: ProjectId.make(id),
      title,
      workspaceRoot: `/preview/${id}`,
      defaultModelSelection: null,
      // A monogram keeps the favicon from being looked up for a folder that doesn't exist.
      projectIcon: { kind: "monogram", text, color },
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }) satisfies EnvironmentProject;
  return [
    project("preview-project-app", "t3code", "T3", "blue"),
    project("preview-project-site", "website", "WS", "emerald"),
  ];
}

function previewThread(
  spec: PreviewSpec,
  index: number,
  context: {
    readonly environmentId: EnvironmentId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly projects: readonly [EnvironmentProject, EnvironmentProject];
    readonly resolve: M;
    readonly now: number;
  },
): PreviewThread {
  const { environmentId, providerInstanceId, now } = context;
  const project = context.projects[spec.project];
  const id = ThreadId.make(`preview-thread-${index}`);
  const title = context.resolve(TITLES[spec.title]) ?? "";
  const at = (minutesAgo: number) => DateTime.makeUnsafe(iso(now, minutesAgo));
  const ran = spec.status !== "idle" || spec.minutesAgo < 600;
  const running =
    spec.status === "working" ||
    spec.status === "waiting" ||
    spec.status === "input" ||
    spec.status === "approval";
  // Seen after the run ended, except where the status needs the run to be unseen.
  const unseen = spec.status === "done" || spec.status === "failed" || spec.status === "woke";
  const shell: OrchestrationV2ThreadShell = {
    id,
    projectId: project.id,
    title: title,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "preview" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: spec.branch,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: ran ? RunId.make(`preview-run-${index}`) : null,
    activeRunId: running ? RunId.make(`preview-run-${index}`) : null,
    // A finished run is "completed"; "idle" would read as a live session waiting for its next turn.
    status: running ? "running" : spec.status === "failed" ? "failed" : "completed",
    latestRunStartedAt: at(spec.minutesAgo),
    // Waiting counts from when the agent's own turn ended, while its subagents work on.
    latestRunCompletedAt: running && spec.status !== "waiting" ? null : at(spec.minutesAgo),
    pendingBackgroundTasks: Array.from({ length: spec.subagents }, (_, task) => ({
      taskId: `preview-task-${index}-${task}`,
      kind: "subagent" as const,
    })),
    activityRunStartedAt: running ? at(spec.minutesAgo) : undefined,
    lastError: spec.status === "failed" ? "The build cache could not be restored." : null,
    pendingRuntimeRequest:
      spec.status === "input" || spec.status === "approval"
        ? {
            id: RuntimeRequestId.make(`preview-request-${index}`),
            kind: spec.status === "input" ? "user_input" : "dynamic_tool_call",
            createdAt: at(spec.minutesAgo),
          }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: at(spec.minutesAgo),
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: at(spec.minutesAgo + 30),
    updatedAt: at(spec.minutesAgo),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: unseen ? at(spec.minutesAgo + 5) : at(Math.max(0, spec.minutesAgo - 1)),
    deliveryStatus: spec.deliveryStatus
      ? {
          merged: spec.deliveryStatus.merged,
          deployed: spec.deliveryStatus.deployed,
          inReview: spec.deliveryStatus.inReview,
          awaitingCommit: spec.deliveryStatus.awaitingCommit,
          awaitingPush: spec.deliveryStatus.awaitingPush,
          awaitingMerge: spec.deliveryStatus.awaitingMerge,
          messageId: MessageId.make(`preview-message-${index}`),
          evaluatedAt: at(spec.minutesAgo),
        }
      : null,
    deletedAt: null,
    pullRequests: spec.pullRequest
      ? [
          {
            host: "github.com",
            repository: "pingdotgg/t3code",
            number: spec.pullRequest.number,
            url: `https://github.com/pingdotgg/t3code/pull/${spec.pullRequest.number}`,
            source: "manual",
            linkedAt: iso(now, spec.minutesAgo),
            snapshot: {
              state: spec.pullRequest.state,
              title: title,
              headBranch: spec.branch ?? "main",
              baseBranch: "main",
              isDraft: spec.pullRequest.draft,
              updatedAt: iso(now, spec.minutesAgo),
              syncedAt: iso(now, spec.minutesAgo),
            },
            stack: null,
          },
        ]
      : [],
    issues: Array.from({ length: spec.issues }, (_, issue) => ({
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "pingdotgg/t3code",
      key: String(41 + issue),
      projectId: project.id,
      url: `https://github.com/pingdotgg/t3code/issues/${41 + issue}`,
      source: "manual" as const,
      linkedAt: iso(now, spec.minutesAgo),
      displayKey: `#${41 + issue}`,
      title: title,
    })),
  };
  return {
    thread: presentThreadShell(environmentId, shell),
    project,
    wokeAt: spec.status === "woke" ? iso(now, 2) : null,
    pinned: spec.pinned === true,
    remote: spec.remote,
  };
}

/** Sample threads for the layout editor: the fixed examples, or a random mix when given a seed. */
export function previewThreads(input: {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly resolve?: M;
  readonly now: number;
  readonly random: (() => number) | null;
}): ReadonlyArray<PreviewThread> {
  const context = {
    ...input,
    resolve: input.resolve ?? mSource,
    projects: previewProjects(input.environmentId),
  };
  const specs = input.random === null ? EXAMPLES : randomSpecs(input.random);
  return specs.map((spec, index) => previewThread(spec, index, context));
}
