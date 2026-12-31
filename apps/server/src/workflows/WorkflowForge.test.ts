import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  IssueTrackerApi,
  TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { StepReferences } from "./runReferences.ts";
import * as forgeApi from "./forgeApi.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

const projectId = ProjectId.make("project-1");
const TIMESTAMP = "2026-07-01T00:00:00.000Z";
const HEAD_SHA = "1".repeat(40);

const ME_APP: RepositoryIdentity = {
  canonicalKey: "github.com/me/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/Me/App.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "Me/App",
  owner: "Me",
  name: "App",
};

const makeProject = (workspaceRoot: string): OrchestrationProjectShell => ({
  id: projectId,
  title: "App",
  workspaceRoot,
  repositoryIdentity: ME_APP,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const changeRequestDetail: ProviderChangeRequestDetail = {
  number: 7,
  title: "Minutes wrap at the hour",
  url: "https://github.com/Me/App/pull/7",
  author: null,
  body: "",
  baseBranch: "main",
  headBranch: "fix/minutes",
  headSha: HEAD_SHA,
  state: "merged",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  mergedAt: TIMESTAMP,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: false, rebase: false },
  viewerPermissions: {
    actions: ["merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment"],
    requestReviewers: false,
  },
};

const issueDetail = (key: string): TrackerIssueDetail => ({
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/me/app/issues/${key}`,
  author: null,
  state: { category: "open", name: "open" },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  body: "",
  viewer: "me",
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
});

const fakeGithubTracker: IssueTrackerApi = {
  kind: IssueTrackerKind.make("github"),
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  getViewer: () => Effect.succeed("me"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getIssue: (input) => Effect.succeed(issueDetail(input.key)),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  comment: () => Effect.void,
  update: () => Effect.void,
  setState: () => Effect.void,
};

const makeForge = (
  workspaceRoot: string,
  options?: {
    readonly listIssues?: IssueService.IssueService["Service"]["list"];
    readonly onRunAction?: (input: {
      readonly action: string;
      readonly expectedHeadSha?: string | undefined;
    }) => void;
  },
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const prHarness = yield* makePullRequestServiceHarness({
        projects: [makeProject(workspaceRoot)],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () => Effect.succeed(changeRequestDetail),
            runAction: (input) => Effect.sync(() => options?.onRunAction?.(input)),
          }),
        ],
      });
      const projectServiceLayer = Layer.succeed(
        ProjectService.ProjectService,
        prHarness.projectService,
      );
      const issueServiceLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([fakeGithubTracker]),
            ),
            projectServiceLayer,
            Layer.succeed(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                resolve: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      );
      const issuesLayer =
        options?.listIssues === undefined
          ? issueServiceLayer
          : Layer.effect(
              IssueService.IssueService,
              Effect.map(IssueService.IssueService, (real) =>
                IssueService.IssueService.of({ ...real, list: options.listIssues! }),
              ),
            ).pipe(Layer.provide(issueServiceLayer));
      return WorkflowForge.layer.pipe(
        Layer.provide(Layer.mergeAll(issuesLayer, prHarness.layer, projectServiceLayer)),
      );
    }),
  );

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    yield* Effect.gen(function* () {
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
            { project: workspaceRoot, url: "https://github.com/Me/App/pull/7" },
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
          {
            kind: "issue",
            key: '["github","github.com","me/app","3"]',
            title: "",
            state: undefined,
          },
        ],
      );
      assert.deepStrictEqual(noted[1]!.address, {
        projectId,
        host: "github.com",
        repository: "me/app",
        number: 7,
      });
    }).pipe(Effect.provide(makeForge(workspaceRoot)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const issueListResult = {
  entries: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
      displayKey: "#3",
      title: "Issue 3",
      url: "https://github.com/me/app/issues/3",
      author: null,
      state: { category: "open" as const, name: "open" },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
    },
  ],
  errors: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("linear"),
      host: "linear.app",
      scope: "ENG",
      message: "Linear unavailable",
    },
  ],
  trackers: [],
  viewers: {},
  nextCursors: {},
};

it.effect("an issue listing missing a tracker scope says it is incomplete", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    let current = issueListResult;
    yield* Effect.gen(function* () {
      const { issues } = yield* WorkflowForge.WorkflowForge;
      const partial = yield* issues.listPage({ project: workspaceRoot });
      assert.isTrue(partial.incomplete);
      assert.lengthOf(partial.entries, 1);
      assert.lengthOf(yield* issues.list({ project: workspaceRoot }), 1);

      current = { ...issueListResult, errors: [] };
      assert.isFalse((yield* issues.listPage({ project: workspaceRoot })).incomplete);
    }).pipe(
      Effect.provide(makeForge(workspaceRoot, { listIssues: () => Effect.succeed(current) })),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("pullRequests.act pins merges to expectedHeadSha and refuses moved heads", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const actions: Array<{
      readonly action: string;
      readonly expectedHeadSha?: string | undefined;
    }> = [];
    const pr = { project: workspaceRoot, url: "https://github.com/Me/App/pull/7" };
    yield* Effect.gen(function* () {
      assert.throws(
        () => forgeApi.pullRequests.act(pr, "merge", { expectedHeadSha: undefined }),
        /expectedHeadSha/,
      );
      assert.lengthOf(actions, 0);

      const moved = yield* Effect.flip(
        forgeApi.pullRequests.act(pr, "merge", {
          expectedHeadSha: "0".repeat(40),
        }),
      );
      assert.equal(moved._tag, "WorkflowForgeError");
      assert.include(String(moved.cause), HEAD_SHA);
      assert.lengthOf(actions, 0);

      yield* forgeApi.pullRequests.act(pr, "merge", {
        expectedHeadSha: HEAD_SHA,
      });
      assert.deepStrictEqual(actions, [{ action: "merge", expectedHeadSha: HEAD_SHA }]);
    }).pipe(
      Effect.provide(
        makeForge(workspaceRoot, {
          onRunAction: (input) => {
            actions.push({ action: input.action, expectedHeadSha: input.expectedHeadSha });
          },
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
