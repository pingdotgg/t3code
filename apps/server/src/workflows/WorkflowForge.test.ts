import { assert, it } from "@effect/vitest";
import { IssueTrackerKind, ProjectId, PullRequestUnavailableError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IssueService from "../issue/IssueService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

const projectId = ProjectId.make("project-1");
const forge = WorkflowForge.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(IssueService.IssueService)({ comment: () => Effect.void }),
      Layer.mock(PullRequestService.PullRequestService)({
        runAction: () => Effect.void as never,
        detail: () =>
          Effect.succeed({
            projectId,
            repository: "Me/App",
            number: 7,
            title: "Minutes wrap at the hour",
            url: "https://github.com/Me/App/pull/7",
            state: "merged",
          } as never),
      }),
      Layer.mock(ProjectService.ProjectService)({
        getByWorkspaceRoot: () => Effect.succeedSome({ id: projectId } as never),
      }),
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

// regression: the address lost its web port, so a step merged the twin on the default port
it.effect.each([
  { answering: ":8443", acted: ["git.example.test"] },
  { answering: "", acted: [] },
])("acts only on the merge request at the address, with '$answering' answering", (row) =>
  Effect.gen(function* () {
    const urlOn = (port: string) => `https://git.example.test${port}/me/app/-/merge_requests/7`;
    const acted: Array<{ host?: string | undefined; url?: string | undefined }> = [];
    const { pullRequests } = yield* WorkflowForge.WorkflowForge.pipe(
      Effect.provide(
        WorkflowForge.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(IssueService.IssueService)({}),
              Layer.mock(PullRequestService.PullRequestService)({
                runAction: ({ host, url }) => Effect.sync(() => void acted.push({ host, url })),
                summary: ({ host }) =>
                  host === "git.example.test"
                    ? Effect.succeed({ url: urlOn(row.answering) } as never)
                    : Effect.fail(
                        new PullRequestUnavailableError({ reason: "provider-unsupported" }),
                      ),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getByWorkspaceRoot: () => Effect.succeedSome({ id: projectId } as never),
              }),
            ),
          ),
        ),
      ),
    );
    const address = { projectId, host: "git.example.test", repository: "me/app", number: 7 };
    const selected = { ...address, url: urlOn(":8443") };
    const noted: Array<ReferenceInput> = [];
    yield* Effect.exit(pullRequests.act(selected, "close")).pipe(
      Effect.provideService(StepReferences, {
        note: (ref) => Effect.sync(() => void noted.push(ref)),
      }),
    );
    assert.deepStrictEqual(
      acted,
      row.acted.map((host) => ({ host, url: selected.url })),
    );
    if (row.acted.length > 0) {
      assert.equal(noted[0]?.url, selected.url);
      assert.notEqual(
        noted[0]?.key,
        WorkflowForge.pullRequestReferenceOf(address, { url: urlOn("") }).key,
      );
    }
  }),
);
