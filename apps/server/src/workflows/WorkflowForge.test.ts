import { assert, it } from "@effect/vitest";
import {
  type IssueDetail,
  type IssueRef,
  IssueOperationError,
  IssueTrackerKind,
  type Project,
  ProjectId,
  type PullRequestDetail,
  SourceControlProviderKind,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { issueReference, StepReferences } from "./runReferences.ts";
import { text } from "./workflow.ts";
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

const makeIssueServiceLayer = (overrides: Partial<IssueService.IssueService["Service"]> = {}) =>
  Layer.succeed(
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
      comment: unexpected("IssueService.comment"),
      update: unexpected("IssueService.update"),
      setState: unexpected("IssueService.setState"),
      react: unexpected("IssueService.react"),
      projectScope: unexpected("IssueService.projectScope"),
      projectsForScope: unexpected("IssueService.projectsForScope"),
      resolveUrl: unexpected("IssueService.resolveUrl"),
      ...overrides,
    }),
  );

const makeProjectServiceLayer = (
  overrides: Partial<ProjectService.ProjectService["Service"]> = {},
) =>
  Layer.succeed(
    ProjectService.ProjectService,
    ProjectService.ProjectService.of({
      create: unexpected("ProjectService.create"),
      bootstrap: unexpected("ProjectService.bootstrap"),
      update: unexpected("ProjectService.update"),
      finishClone: unexpected("ProjectService.finishClone"),
      delete: unexpected("ProjectService.delete"),
      getById: unexpected("ProjectService.getById"),
      getByWorkspaceRoot: unexpected("ProjectService.getByWorkspaceRoot"),
      workspaceScanDirectory: unexpected("ProjectService.workspaceScanDirectory"),
      inspectFolders: unexpected("ProjectService.inspectFolders"),
      importFolders: unexpected("ProjectService.importFolders"),
      snapshot: Effect.die(new Error("Unexpected call to ProjectService.snapshot")),
      listPage: unexpected("ProjectService.listPage"),
      getShell: unexpected("ProjectService.getShell"),
      listShells: unexpected("ProjectService.listShells"),
      topologyRevision: Effect.die(new Error("Unexpected call to ProjectService.topologyRevision")),
      ...overrides,
    }),
  );

const forge = WorkflowForge.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      makeIssueServiceLayer({ comment: () => Effect.void }),
      pullRequestServiceTestLayer({
        runAction: () => Effect.undefined,
        detail: () => Effect.succeed(pullRequestDetail),
      }),
      makeProjectServiceLayer({ getByWorkspaceRoot: () => Effect.succeedSome(project) }),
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

it.effect("keeps Linear writes and their history in the same workspace after rebinding", () =>
  Effect.gen(function* () {
    const issue = {
      projectId,
      tracker: IssueTrackerKind.make("linear"),
      host: "linear.app",
      scope: "ENG",
      key: "ENG-42",
    };
    const acmeUrl = "https://linear.app/acme/issue/ENG-42";
    const globexUrl = "https://linear.app/globex/issue/ENG-42";
    const written: string[] = [];
    const noted: ReferenceInput[] = [];
    let boundUrl = acmeUrl;
    const write = (ref: IssueRef) =>
      Effect.sync(() => {
        const url = ref.url ?? boundUrl;
        written.push(url);
        boundUrl = globexUrl;
        return { key: issue.key, title: "Touched issue", url };
      });
    const rebound = WorkflowForge.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          makeIssueServiceLayer({
            comment: write,
            setState: write,
            detail: () =>
              Effect.succeed({
                ...issue,
                title: "Touched issue",
                url: acmeUrl,
                state: { category: "open", name: "Todo" },
              } as IssueDetail),
          }),
          pullRequestServiceTestLayer({}),
          makeProjectServiceLayer({}),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const { issues } = yield* WorkflowForge.WorkflowForge;
      yield* issues.read({ ...issue, key: "eng-42" });
      yield* issues.comment({ ...issue, key: "eng-42" }, "Comments stay with the issue.");
      boundUrl = acmeUrl;
      yield* issues.setState(issue, "Done");
      yield* issues.comment({ ...issue, url: acmeUrl }, "Still Acme.");
    }).pipe(
      Effect.provide(rebound),
      Effect.provideService(StepReferences, {
        note: (reference) => Effect.sync(() => void noted.push(reference)),
      }),
    );

    assert.deepStrictEqual(written, [acmeUrl, acmeUrl, acmeUrl]);
    assert.strictEqual(new Set(noted.map(({ key }) => key)).size, 1);
    assert.deepStrictEqual(
      noted.map(({ title, url, address }) => ({ title, url, address })),
      [
        { title: "Touched issue", url: acmeUrl, address: { ...issue, url: acmeUrl } },
        { title: "Touched issue", url: acmeUrl, address: { ...issue, url: acmeUrl } },
        { title: "Touched issue", url: acmeUrl, address: { ...issue, url: acmeUrl } },
        { title: "Touched issue", url: acmeUrl, address: { ...issue, url: acmeUrl } },
      ],
    );
  }),
);

it.effect("a step can name its project by a Windows folder", () =>
  Effect.gen(function* () {
    const { pullRequests } = yield* WorkflowForge.WorkflowForge;
    const noted: Array<ReferenceInput> = [];
    const inStep = Context.make(StepReferences, {
      note: (reference) => Effect.sync(() => void noted.push(reference)),
    });
    for (const project of ["C:\\Users\\me\\app", "C:/Users/me/app"]) {
      yield* Effect.provideContext(
        pullRequests.act({ project, url: "https://github.com/Me/App/pull/7" }, "merge"),
        inStep,
      );
    }
    const address = { projectId, host: "github.com", repository: "me/app", number: 7 };
    assert.deepStrictEqual(
      noted.map((reference) => reference.address),
      [address, address],
    );
  }).pipe(Effect.provide(forge)),
);

it("a step's pull requests are the ones its thread was linked to while it ran", () => {
  const link = (number: number, linkedAt: string, source = "agent") => ({
    host: "github.com",
    repository: "me/app",
    number,
    url: `https://github.com/me/app/pull/${number}`,
    source,
    linkedAt,
    snapshot: null,
  });
  const references = WorkflowForge.linkedPullRequestReferences(
    {
      projectId,
      pullRequests: [
        link(1, "2026-01-01T00:00:00.000Z"),
        link(2, "2026-01-01T00:10:00.000Z"),
        link(3, "2026-01-01T00:10:00.000Z", "stack-dismissed"),
      ] as never,
    },
    Date.parse("2026-01-01T00:05:00.000Z"),
  );
  assert.deepStrictEqual(
    references.map((reference) => [reference.key, reference.url]),
    [['["github.com","me/app",2]', "https://github.com/me/app/pull/2"]],
  );
});

it("keeps standalone tracker references distinct across workspaces while unifying git repository issues", () => {
  const linearRef = (project: string) => ({
    projectId: ProjectId.make(project),
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "ENG",
    key: "ENG-1",
  });
  const acme = issueReference(linearRef("project-acme"), {
    title: "Acme",
    url: "https://linear.app/acme/issue/ENG-1/acme",
    state: { category: "open", name: "Todo" },
  });
  const acmeOtherProject = issueReference(linearRef("project-acme-2"), {
    title: "Acme",
    url: "https://linear.app/acme/issue/ENG-1/acme",
    state: { category: "open", name: "Todo" },
  });
  const globex = issueReference(linearRef("project-globex"), {
    title: "Globex",
    url: "https://linear.app/globex/issue/ENG-1/globex",
    state: { category: "open", name: "Todo" },
  });
  assert.strictEqual(acme.key, acmeOtherProject.key);
  assert.notStrictEqual(acme.key, globex.key);

  const githubA = issueReference({
    projectId: ProjectId.make("project-1"),
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "acme/app",
    key: "1",
  });
  const githubB = issueReference({
    projectId: ProjectId.make("project-2"),
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "Acme/App",
    key: "1",
  });
  assert.strictEqual(githubA.key, githubB.key);
});

it.effect("a forge failure keeps what went wrong as its cause, out of its message", () =>
  Effect.gen(function* () {
    const tracker = new IssueOperationError({
      operation: "detail",
      detail: TrimmedNonEmptyString.make("tracker 503"),
    });
    const problem = {
      projectId,
      projectTitle: TrimmedNonEmptyString.make("App"),
      message: TrimmedNonEmptyString.make("tracker rate limited"),
    };
    const { issues } = yield* Effect.provide(
      WorkflowForge.WorkflowForge,
      WorkflowForge.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            makeProjectServiceLayer({}),
            pullRequestServiceTestLayer({}),
            makeIssueServiceLayer({
              detail: () => Effect.fail(tracker),
              list: () =>
                Effect.succeed({
                  viewers: {},
                  trackers: [],
                  entries: [],
                  errors: [problem],
                  nextCursors: {},
                }),
            }),
          ),
        ),
      ),
    );

    const read = yield* Effect.flip(
      issues.read({
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "me/app",
        key: "3",
      }),
    );
    assert.strictEqual(read.message, "Could not read the issue");
    assert.strictEqual(read.cause, tracker);
    assert.strictEqual(text(read), `Could not read the issue: ${tracker.message}`);

    // A listing that read nothing fails with the problem it reported.
    const list = yield* Effect.flip(issues.list({ project: projectId }));
    assert.strictEqual(list.cause, problem);
    assert.strictEqual(text(list), "Could not list issues: tracker rate limited");
  }),
);
