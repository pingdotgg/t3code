import {
  GitHubActionsReadError,
  type GitHubActionsJobLog,
  type GitHubActionsJobsPage,
  type GitHubActionsListJobsInput,
  type GitHubActionsListRunsInput,
  type GitHubActionsReadJobLogInput,
  type GitHubActionsRunsPage,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

export class GitHubActionsService extends Context.Service<
  GitHubActionsService,
  {
    readonly listRuns: (
      input: GitHubActionsListRunsInput,
    ) => Effect.Effect<GitHubActionsRunsPage, GitHubActionsReadError>;
    readonly listJobs: (
      input: GitHubActionsListJobsInput,
    ) => Effect.Effect<GitHubActionsJobsPage, GitHubActionsReadError>;
    readonly readJobLog: (
      input: GitHubActionsReadJobLogInput,
    ) => Effect.Effect<GitHubActionsJobLog, GitHubActionsReadError>;
  }
>()("t3/sourceControl/GitHubActionsService") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const drivers = yield* SourceControlDrivers;
  const api = drivers.find(({ driver }) => driver.kind === "github")?.instance.githubActions;

  const resolveRepository = Effect.fn("GitHubActionsService.resolveRepository")(function* (
    projectId: ProjectId,
    repositoryKey: string,
  ) {
    if (api === undefined) return yield* new GitHubActionsReadError({ reason: "unsupported" });
    const project = yield* projects
      .getShell(projectId)
      .pipe(Effect.mapError((cause) => new GitHubActionsReadError({ reason: "request", cause })));
    if (Option.isNone(project)) return yield* new GitHubActionsReadError({ reason: "unsupported" });
    const identity =
      project.value.repositoryIdentity ?? (yield* identities.resolve(project.value.workspaceRoot));
    const repository = sourceControlDefinitions.repositorySelector(identity);
    if (
      identity?.provider !== "github" ||
      identity.canonicalKey !== repositoryKey ||
      repository === null
    ) {
      return yield* new GitHubActionsReadError({ reason: "unsupported" });
    }
    return {
      api,
      host: sourceControlDefinitions.changeRequestHost(identity, identity.provider),
      repository,
    };
  });

  return GitHubActionsService.of({
    listRuns: Effect.fn("GitHubActionsService.listRuns")(function* ({
      projectId,
      repositoryKey,
      ...input
    }) {
      const { api, ...target } = yield* resolveRepository(projectId, repositoryKey);
      return yield* api.listRuns({ ...target, ...input });
    }),
    listJobs: Effect.fn("GitHubActionsService.listJobs")(function* ({
      projectId,
      repositoryKey,
      ...input
    }) {
      const { api, ...target } = yield* resolveRepository(projectId, repositoryKey);
      return yield* api.listJobs({ ...target, ...input });
    }),
    readJobLog: Effect.fn("GitHubActionsService.readJobLog")(function* ({
      projectId,
      repositoryKey,
      jobId,
    }) {
      const { api, ...target } = yield* resolveRepository(projectId, repositoryKey);
      return yield* api.readJobLog({ ...target, jobId });
    }),
  });
});

export const layer = Layer.effect(GitHubActionsService, make);
