import { assert, it } from "@effect/vitest";
import {
  IssueTrackerKind,
  type Project,
  ProjectId,
  type PullRequestDetail,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

const projectId = ProjectId.make("project-1");
const TIMESTAMP = "2026-07-01T00:00:00.000Z";

const unexpected = (name: string) => () => Effect.die(new Error(`Unexpected call to ${name}`));

const project: Project = {
  id: projectId,
  title: "App",
  workspaceRoot: "/home/me/app",
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  deletedAt: null,
};

const pullRequestDetail: PullRequestDetail = {
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: ["merge"],
    mergeMethods: ["merge"],
    search: true,
    review: { inlineComment: true, reply: true, resolve: true, verdicts: ["comment"] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: ["merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment"],
    requestReviewers: false,
  },
  projectId,
  projectTitle: "App",
  workspaceRoot: "/home/me/app",
  repository: "Me/App",
  number: 7,
  title: "Minutes wrap at the hour",
  body: "",
  url: "https://github.com/Me/App/pull/7",
  author: null,
  state: "merged",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  headBranch: "fix/minutes",
  baseBranch: "main",
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  mergedAt: TIMESTAMP,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: false, rebase: false },
};

const issueServiceLayer = Layer.succeed(
  IssueService.IssueService,
  IssueService.IssueService.of({
    list: unexpected("IssueService.list"),
    summaries: unexpected("IssueService.summaries"),
    detail: unexpected("IssueService.detail"),
    linkMetadata: unexpected("IssueService.linkMetadata"),
    comments: unexpected("IssueService.comments"),
    templates: unexpected("IssueService.templates"),
    candidates: unexpected("IssueService.candidates"),
    create: unexpected("IssueService.create"),
    comment: () => Effect.void,
    update: unexpected("IssueService.update"),
    setState: unexpected("IssueService.setState"),
    react: unexpected("IssueService.react"),
    projectScope: unexpected("IssueService.projectScope"),
    resolveUrl: unexpected("IssueService.resolveUrl"),
  }),
);

const projectServiceLayer = Layer.succeed(
  ProjectService.ProjectService,
  ProjectService.ProjectService.of({
    create: unexpected("ProjectService.create"),
    bootstrap: unexpected("ProjectService.bootstrap"),
    update: unexpected("ProjectService.update"),
    finishClone: unexpected("ProjectService.finishClone"),
    delete: unexpected("ProjectService.delete"),
    getById: unexpected("ProjectService.getById"),
    getByWorkspaceRoot: () => Effect.succeedSome(project),
    workspaceScanDirectory: unexpected("ProjectService.workspaceScanDirectory"),
    snapshot: Effect.die(new Error("Unexpected call to ProjectService.snapshot")),
    listPage: unexpected("ProjectService.listPage"),
    getShell: unexpected("ProjectService.getShell"),
    listShells: unexpected("ProjectService.listShells"),
    topologyRevision: Effect.die(new Error("Unexpected call to ProjectService.topologyRevision")),
  }),
);

const forge = WorkflowForge.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      issueServiceLayer,
      pullRequestServiceTestLayer({
        runAction: () => Effect.undefined,
        detail: () => Effect.succeed(pullRequestDetail),
      }),
      projectServiceLayer,
    ),
  ),
);

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
    const { issues, pullRequests } = yield* WorkflowForge.WorkflowForge;
    const noted: Array<ReferenceInput> = [];
    const inStep = Context.make(StepReferences, {
      note: (reference) => Effect.sync(() => void noted.push(reference)),
    });
    const issue = {
      projectId,
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
    };
    yield* Effect.provideContext(
      Effect.all([
        // By its address, then as a listing names it: the same pull request either way.
        pullRequests.act(
          { project: "/home/me/app", url: "https://github.com/Me/App/pull/7" },
          "merge",
        ),
        pullRequests.read({ projectId, host: "github.com", repository: "me/app", number: 7 }),
        issues.comment(issue, "Looking at it."),
      ]),
      inStep,
    );
    // Outside a step nothing is kept.
    yield* issues.comment(issue, "Again.");
    assert.deepStrictEqual(
      noted.map(({ kind, key, title, state }) => ({ kind, key, title, state })),
      [
        { kind: "pullRequest", key: noted[1]!.key, title: "", state: undefined },
        {
          kind: "pullRequest",
          key: '["github.com","me/app",7]',
          title: "Minutes wrap at the hour",
          state: "merged",
        },
        { kind: "issue", key: '["github","github.com","me/app","3"]', title: "", state: undefined },
      ],
    );
    assert.deepStrictEqual(noted[1]!.address, {
      projectId,
      host: "github.com",
      repository: "me/app",
      number: 7,
    });
  }).pipe(Effect.provide(forge)),
);
