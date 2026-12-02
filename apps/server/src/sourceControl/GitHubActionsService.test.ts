import { describe, expect, it } from "@effect/vitest";
import { ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import { SourceControlProvider } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { SourceControlDrivers, type SourceControlDriverEntry } from "./builtInDrivers.ts";
import * as GitHubActionsService from "./GitHubActionsService.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

const github = SourceControlProviderKind.make("github");
const githubProject = ProjectId.make("github-project");
const localProject = ProjectId.make("local-project");
const unreadableProject = ProjectId.make("unreadable-project");
const repositoryKey = "github.com/owner/repo";
const lookupFailure = new ProjectService.ProjectOperationError({
  operation: "read-project",
  projectId: unreadableProject,
  cause: new Error("Project storage was unavailable"),
});

const unexpectedRequest = () => Effect.die("Unexpected GitHub request");

const drivers = Layer.effect(
  SourceControlDrivers,
  Effect.gen(function* () {
    return [
      {
        driver: { kind: github, definition: sourceControlDefinitions.get(github) },
        instance: {
          sourceControl: yield* SourceControlProvider,
          discovery: {
            type: "api",
            kind: github,
            label: "GitHub",
            installHint: "",
            probeAuth: unexpectedRequest(),
          },
          pullRequests: null,
          githubActions: {
            listRuns: unexpectedRequest,
            listJobs: unexpectedRequest,
            readJobLog: unexpectedRequest,
          },
        },
      },
    ] satisfies ReadonlyArray<SourceControlDriverEntry>;
  }),
).pipe(Layer.provide(Layer.mock(SourceControlProvider)({ kind: github })));

describe("GitHubActionsService", () => {
  it.effect("distinguishes unsupported projects from lookup failures before reading GitHub", () =>
    Effect.gen(function* () {
      const service = yield* GitHubActionsService.GitHubActionsService;
      const staleRepository = yield* Effect.flip(
        service.listRuns({ projectId: githubProject, repositoryKey: "github.com/other/repo" }),
      );
      expect(staleRepository).toMatchObject({ reason: "unsupported" });
      expect(staleRepository.cause).toBeUndefined();
      const unsupportedProject = yield* Effect.flip(
        service.listRuns({ projectId: localProject, repositoryKey }),
      );
      expect(unsupportedProject).toMatchObject({ reason: "unsupported" });
      const failedLookup = yield* Effect.flip(
        service.listRuns({ projectId: unreadableProject, repositoryKey }),
      );
      expect(failedLookup.reason).toBe("request");
      expect(failedLookup.cause).toBe(lookupFailure);
    }).pipe(
      Effect.provide(
        GitHubActionsService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              drivers,
              Layer.mock(ProjectService.ProjectService)({
                getShell: (id) => {
                  if (id === unreadableProject) return Effect.fail(lookupFailure);
                  return Effect.succeedSome({
                    id,
                    title: id,
                    workspaceRoot: `/work/${id}`,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-12-02T00:00:00Z",
                    updatedAt: "2026-12-02T00:00:00Z",
                    ...(id === githubProject
                      ? {
                          repositoryIdentity: {
                            canonicalKey: repositoryKey,
                            locator: {
                              source: "git-remote" as const,
                              remoteName: "origin",
                              remoteUrl: "https://github.com/owner/repo.git",
                            },
                            provider: github,
                            displayName: "owner/repo",
                          },
                        }
                      : {}),
                  });
                },
              }),
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
                resolve: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      ),
    ),
  );
});
