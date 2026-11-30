import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  SourceControlProviderKind,
  type OrchestrationProjectShell,
  type ProjectId,
} from "@t3tools/contracts";
import {
  DeploymentTrackerError,
  type DeploymentTrackerApi,
  type TrackerDeploymentSummary,
} from "@t3tools/source-control-core/server/Deployments";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as DeploymentService from "./DeploymentService.ts";
import * as DeploymentTrackerRegistry from "./DeploymentTrackerRegistry.ts";

const GITHUB = SourceControlProviderKind.make("github");

function project(input: {
  readonly id: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
}): OrchestrationProjectShell {
  const host = input.host ?? "github.com";
  return {
    id: input.id as ProjectId,
    title: input.id,
    workspaceRoot: `/w/${input.id}`,
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: normalizeGitRemoteUrl(`https://${host}/${input.repository}.git`),
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: `https://${host}/${input.repository}.git`,
            },
            provider: SourceControlProviderKind.make(input.provider ?? "github"),
            displayName: input.repository,
          },
        }
      : {}),
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}

function deployment(id: string, updatedAt = "2026-07-02T00:00:00Z"): TrackerDeploymentSummary {
  return {
    id,
    environment: "production",
    state: "success",
    ref: "main",
    sha: "0123456789abcdef0123456789abcdef01234567",
    url: `https://example.com/${id}`,
    creator: null,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
  };
}

function fakeTracker(overrides: Partial<DeploymentTrackerApi> = {}): DeploymentTrackerApi {
  return {
    kind: GITHUB,
    listDeployments: () => Effect.succeed({ items: [], nextCursor: null }),
    ...overrides,
  };
}

function makeService(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly trackers: ReadonlyArray<DeploymentTrackerApi>;
}) {
  return DeploymentService.DeploymentService.pipe(
    Effect.provide(
      DeploymentService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              DeploymentTrackerRegistry.DeploymentTrackerRegistry,
              DeploymentTrackerRegistry.fromTrackers(input.trackers),
            ),
            Layer.mock(ProjectService.ProjectService)({
              listShells: () => Effect.succeed(input.projects),
              getShell: (projectId) =>
                Effect.succeed(
                  Option.fromNullishOr(input.projects.find((p) => p.id === projectId)),
                ),
            }),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    ),
  );
}

describe("DeploymentService", () => {
  it.effect("lists deployments newest first with project context attached", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
        ],
        trackers: [
          fakeTracker({
            listDeployments: (input) =>
              Effect.succeed({
                items:
                  input.scope === "acme/web"
                    ? [
                        deployment("acme/web-1", "2026-07-01T00:00:00Z"),
                        deployment("acme/web-2", "2026-07-03T00:00:00Z"),
                      ]
                    : [
                        deployment("acme/api-1", "2026-07-02T00:00:00Z"),
                        deployment("acme/api-2", "2026-07-04T00:00:00Z"),
                      ],
                nextCursor: null,
              }),
          }),
        ],
      });
      const result = yield* service.list({});
      expect(result.entries.map((entry) => entry.id)).toEqual([
        "acme/api-2",
        "acme/web-2",
        "acme/api-1",
        "acme/web-1",
      ]);
      expect(result.entries[0]).toMatchObject({
        provider: "github",
        host: "github.com",
        repository: "acme/api",
        projectId: "api",
        projectTitle: "api",
      });
      expect(result.errors).toEqual([]);
      expect(result.truncated).toBe(false);
      expect(result.providers).toEqual([
        {
          provider: "github",
          host: "github.com",
          projectCount: 2,
          configured: true,
          detail: null,
        },
      ]);
    }),
  );

  it.effect("reads each repository once across worktrees but counts every project", () =>
    Effect.gen(function* () {
      const scopes: string[] = [];
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "web-worktree", repository: "acme/web" }),
        ],
        trackers: [
          fakeTracker({
            listDeployments: (input) =>
              Effect.sync(() => {
                scopes.push(input.scope);
                return { items: [deployment("one")], nextCursor: null };
              }),
          }),
        ],
      });
      const result = yield* service.list({});
      expect(scopes).toEqual(["acme/web"]);
      expect(result.entries).toHaveLength(1);
      expect(result.providers).toEqual([
        {
          provider: "github",
          host: "github.com",
          projectCount: 2,
          configured: true,
          detail: null,
        },
      ]);
    }),
  );

  it.effect("keeps a failed repository's error beside the rows that did arrive", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
        ],
        trackers: [
          fakeTracker({
            listDeployments: (input) =>
              input.scope === "acme/web"
                ? Effect.fail(
                    new DeploymentTrackerError({
                      provider: GITHUB,
                      operation: "listDeployments",
                      reason: "failed",
                      detail: "GitHub timed out.",
                    }),
                  )
                : Effect.succeed({ items: [deployment("api-1")], nextCursor: null }),
          }),
        ],
      });
      const result = yield* service.list({});
      expect(result.entries.map((entry) => entry.id)).toEqual(["api-1"]);
      expect(result.errors).toEqual([
        { projectId: "web", projectTitle: "web", message: "GitHub timed out." },
      ]);
      // An operational failure leaves the host usable.
      expect(result.providers[0]).toMatchObject({ configured: true });
    }),
  );

  it.effect("marks a host unconfigured when every read wants a credential", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            listDeployments: () =>
              Effect.fail(
                new DeploymentTrackerError({
                  provider: GITHUB,
                  operation: "listDeployments",
                  reason: "unauthenticated",
                  detail: "Sign in and retry.",
                }),
              ),
          }),
        ],
      });
      const result = yield* service.list({});
      expect(result.entries).toEqual([]);
      expect(result.providers).toEqual([
        {
          provider: "github",
          host: "github.com",
          projectCount: 1,
          configured: false,
          detail: "Sign in and retry.",
        },
      ]);
    }),
  );

  it.effect("reports a host with no reader instead of failing the listing", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [
          project({
            id: "lab",
            repository: "acme/lab",
            provider: "gitlab",
            host: "gitlab.com",
          }),
        ],
        trackers: [fakeTracker()],
      });
      const result = yield* service.list({});
      expect(result.entries).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(result.providers).toEqual([
        {
          provider: "gitlab",
          host: "gitlab.com",
          projectCount: 1,
          configured: false,
          detail: "Deployments cannot be browsed for this host yet.",
        },
      ]);
    }),
  );

  it.effect("narrows by project and host, and continues where a listing left off", () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly scope: string; readonly cursor: string | undefined }> = [];
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
        ],
        trackers: [
          fakeTracker({
            listDeployments: (input) =>
              Effect.sync(() => {
                seen.push({ scope: input.scope, cursor: input.cursor });
                return { items: [], nextCursor: "next" };
              }),
          }),
        ],
      });
      const first = yield* service.list({ projectIds: ["web" as ProjectId] });
      expect(seen.map((read) => read.scope)).toEqual(["acme/web"]);
      expect(first.truncated).toBe(true);
      expect(first.nextCursors).toEqual({ "github.com acme/web": "next" });

      seen.length = 0;
      const second = yield* service.list({
        projectIds: ["web" as ProjectId, "api" as ProjectId],
        cursors: { "github.com acme/web": "next" },
      });
      // Only the named repository is continued.
      expect(seen).toEqual([{ scope: "acme/web", cursor: "next" }]);
      expect(second.nextCursors).toEqual({ "github.com acme/web": "next" });
    }),
  );
});
