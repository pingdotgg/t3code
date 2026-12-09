import { CommandId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t2code/contracts/environment";
import type { GitRunStackedActionResult } from "@t2code/contracts/git";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { SourceControlProviderKind } from "@t2code/contracts/sourceControl";
import { type OrchestrationV2ServerCommand as OrchestrationCommand, type OrchestrationProjectShell } from "@t2code/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { type PullRequestTestThread, v2PullRequestThread } from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { createdPullRequestKey, linkCreatedPullRequest } from "./linkCreatedPullRequest.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const commandId = Effect.succeed(CommandId.make("server:pr-created-link:test"));

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.acme.test/platform/api",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.acme.test:Platform/API.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "Platform/API",
    owner: "Platform",
    name: "API",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const thread: PullRequestTestThread = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Thread",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  pullRequests: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  latestUserMessageAt: "2026-08-20T00:00:00.000Z",
};

function prResult(pr: GitRunStackedActionResult["pr"]): Pick<GitRunStackedActionResult, "pr"> {
  return { pr };
}

const layerDependenciesFor = (
  dispatch: Orchestrator.OrchestratorV2Shape["dispatch"],
  threadShell: PullRequestTestThread | null = thread,
) =>
  Layer.mergeAll(
    // Only the tracked repository answers: anywhere else falls back to the project's identity.
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: (cwd) =>
        Effect.succeed(
          cwd === "/work/tracked"
            ? {
                ...project.repositoryIdentity!,
                canonicalKey: "github.acme.test/platform/tracked",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "git@github.acme.test:Platform/Tracked.git",
                },
                displayName: "Platform/Tracked",
                name: "Tracked",
              }
            : null,
        ),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getShell: () => Effect.succeedSome(project),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: () => Effect.succeed(threadShell ? v2PullRequestThread(threadShell) : null),
      dispatch,
    }),
  );

const recordingDispatch = Effect.fn("recordingDispatch")(function* () {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) =>
    Ref.update(commands, (recorded) => [...recorded, command]).pipe(
      Effect.as({ sequence: 1, storedEvents: [] }),
    );
  return { commands, dispatch };
});

describe("linkCreatedPullRequest", () => {
  it.effect("links a created pull request to the thread with source created", () =>
    Effect.gen(function* () {
      const { commands, dispatch } = yield* recordingDispatch();
      yield* linkCreatedPullRequest({
        threadId: THREAD_ID,
        result: prResult({
          status: "created",
          number: 42,
          url: "https://github.com/ashutoshpw/t2code/pull/42",
        }),
        cwd: "/work/project",
        commandId,
      }).pipe(Effect.provide(layerDependenciesFor(dispatch)));
      // An unreadable URL is keyed by the repository the action ran in, not the project's.
      yield* linkCreatedPullRequest({
        threadId: THREAD_ID,
        result: prResult({ status: "created", number: 7, url: "https://ghe.internal/x/7" }),
        cwd: "/work/tracked",
        commandId,
      }).pipe(Effect.provide(layerDependenciesFor(dispatch)));

      const linked = (yield* orchestrator.getThreadShell(THREAD_ID))?.pullRequests ?? [];
      expect(linked.map((pr) => pr.repository)).toEqual(["t3tools/t3code", "platform/tracked"]);
      expect(linked[0]).toMatchObject({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 42,
        url: "https://github.com/ashutoshpw/t2code/pull/42",
        source: "created",
      });
      expect(linked[1]).toMatchObject({
        host: "github.acme.test",
        repository: "platform/tracked",
        number: 7,
        url: "https://ghe.internal/x/7",
        source: "created",
      });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it("keeps a non-default port in the created pull request's host", () => {
    expect(
      createdPullRequestKey(
        prResult({
          status: "created",
          number: 7,
          url: "http://forge.example:3000/acme/web/pulls/7",
        }),
        null,
      ),
    ).toEqual({
      host: "forge.example:3000",
      repository: "acme/web",
      number: 7,
      url: "http://forge.example:3000/acme/web/pulls/7",
    });
  });

  it.effect("resolves a repository identity only when the URL cannot key the pull request", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:thread:create"),
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const lookups = { thread: 0, identity: 0 };
      const link = (pr: GitRunStackedActionResult["pr"], cwd: string) =>
        linkCreatedPullRequest({
          threadId: THREAD_ID,
          result: prResult(pr),
          cwd,
          commandId: Effect.succeed(CommandId.make(`server:pr-created-link:${pr.number}`)),
        }).pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, {
            ...orchestrator,
            getThreadShell: (threadId) => {
              lookups.thread += 1;
              return orchestrator.getThreadShell(threadId);
            },
          }),
          Effect.provideService(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            ...identities,
            resolve: (cwd) => {
              lookups.identity += 1;
              return identities.resolve(cwd);
            },
          }),
        );

      yield* link({ status: "skipped_not_requested" }, "/work/tracked");
      expect(lookups).toEqual({ thread: 0, identity: 0 });

      yield* link(
        { status: "created", number: 42, url: "https://github.com/ashutoshpw/t2code/pull/42" },
        "/work/tracked",
      );
      expect(lookups).toEqual({ thread: 1, identity: 0 });

      yield* link(
        { status: "created", number: 7, url: "https://ghe.internal/x/7" },
        "/work/tracked",
      );
      expect(lookups).toEqual({ thread: 2, identity: 1 });

      const linked = (yield* orchestrator.getThreadShell(THREAD_ID))?.pullRequests ?? [];
      expect(linked.map((pr) => [pr.repository, pr.number])).toEqual([
        ["t3tools/t3code", 42],
        ["platform/tracked", 7],
      ]);
    }).pipe(Effect.provide(makeTestLayer())),
  );
});
