import type {
  WorkflowDefinitionFiles,
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowStep,
} from "@t3tools/contracts/workflow";

// A nightly triage run that finished and a release run waiting on a question, as a server lists
// them, shared by the fake server and the memory WorkflowsApi.

export const memoryRun = (run: Partial<WorkflowRun> & Pick<WorkflowRun, "runId" | "title">) =>
  ({
    workflow: "nightly-review",
    version: 1,
    status: "completed",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:04:00.000Z",
    endedAt: "2026-11-26T00:04:00.000Z",
    ...run,
  }) satisfies WorkflowRun;

export const memoryStep = (step: Partial<WorkflowStep> & Pick<WorkflowStep, "name" | "kind">) =>
  ({
    status: "completed",
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    result: null,
    said: null,
    startedAt: "2026-11-26T00:00:00.000Z",
    endedAt: "2026-11-26T00:01:00.000Z",
    ...step,
  }) satisfies WorkflowStep;

/** A server's workflow runs, what each did, and the files that define them. */
export interface WorkflowsState {
  readonly snapshot: WorkflowRunsSnapshot;
  readonly details: Readonly<Record<string, WorkflowRunDetail>>;
  readonly definitions: WorkflowDefinitionFiles;
}

const triageRun = memoryRun({
  runId: "wf-1",
  title: "Nightly PR triage",
  detail: "Reviewed 4 open PRs",
});
const releaseRun = memoryRun({
  runId: "wf-2",
  workflow: "release-gate",
  title: "Release 2.0.1",
  status: "waiting",
  detail: "ask ship",
  startedAt: "2026-11-26T01:00:00.000Z",
  updatedAt: "2026-11-26T01:02:00.000Z",
  endedAt: null,
});
const releaseQuestion: WorkflowQuestion = {
  runId: "wf-2",
  name: "ship",
  request: {
    title: "Ship release 2.0.1?",
    choices: ["Ship", "Hold"],
    choiceDetails: [{ value: "Hold", requireReason: true }],
  },
  askedAt: "2026-11-26T01:02:00.000Z",
  thread: null,
};

export const defaultWorkflowsState: WorkflowsState = {
  snapshot: {
    workflows: [
      { name: "nightly-review", version: 1, triggers: ["daily at 00:00"] },
      { name: "release-gate", version: 1, triggers: [] },
    ],
    runs: [releaseRun, triageRun],
    questions: [releaseQuestion],
    definition: { revision: 1, problem: null },
  },
  details: {
    "wf-1": {
      run: triageRun,
      steps: [
        memoryStep({ name: "fetch-prs", kind: "step", result: "Found 4 open PRs" }),
        memoryStep({
          name: "review-agent",
          kind: "agent",
          said: "Posted review summaries on all 4 PRs.",
          threadId: "thread-1",
          startedAt: "2026-11-26T00:01:00.000Z",
          endedAt: "2026-11-26T00:04:00.000Z",
        }),
      ],
      references: [
        {
          kind: "pullRequest",
          key: "github:pingdotgg/t3code#142",
          address: { provider: "github", repository: "pingdotgg/t3code", number: 142 },
          title: "feat(web-effect): port T3 Code web app to @effect/ui",
          url: "https://github.com/pingdotgg/t3code/pull/142",
          state: "open",
          steps: ["review-agent"],
          origin: "step",
        },
      ],
    },
    "wf-2": {
      run: releaseRun,
      steps: [
        memoryStep({
          name: "build",
          kind: "step",
          startedAt: "2026-11-26T01:00:00.000Z",
          endedAt: "2026-11-26T01:02:00.000Z",
        }),
        memoryStep({
          name: "ship",
          kind: "ask",
          status: "running",
          startedAt: "2026-11-26T01:02:00.000Z",
          endedAt: null,
        }),
      ],
      references: [],
    },
  },
  definitions: {
    directory: "/repo/.t3/workflows",
    single: false,
    files: [
      {
        name: "nightly-review.ts",
        source: 'export default workflow("nightly-review", async () => {});\n',
        workflows: ["nightly-review@1"],
        problems: [],
      },
    ],
    problems: [],
    revision: 1,
    problem: null,
  },
};
