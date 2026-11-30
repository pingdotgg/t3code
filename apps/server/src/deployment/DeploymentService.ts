// Deployments are read-only and repository-scoped: one listing per repository, newest first.
// Only git hosts implement the reader; a host without one is reported, not failed.
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  DeploymentOperationError,
  type DeploymentError,
  type DeploymentListEntry,
  type DeploymentListInput,
  type DeploymentListProjectError,
  type DeploymentListResult,
  type DeploymentProviderSummary,
  type OrchestrationProjectShell,
  type ProjectId,
  type SourceControlProviderKind,
} from "@t3tools/contracts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type {
  DeploymentTrackerError,
  DeploymentTrackerApi,
} from "@t3tools/source-control-core/server/Deployments";

import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as DeploymentTrackerRegistry from "./DeploymentTrackerRegistry.ts";

const DEFAULT_LIST_LIMIT = 50;
const SCOPE_CONCURRENCY = 4;
// Dashboards reread on every navigation; one shared read per window keeps them off host quotas.
const LIST_CACHE_TTL = Duration.seconds(60);
const LIST_CACHE_CAPACITY = 128;

/** A reader may fail with no detail; the wire errors carry a non-empty one. */
function deploymentDetail(error: DeploymentTrackerError): string {
  return error.detail.trim() || "The deployments request failed.";
}

/** One project's resolved reader: which provider, where it is served from, and its repository. */
interface ProjectDeploymentBinding {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly scope: string;
}

/** A project the registry has a reader for, ready to serve the listing. */
interface SupportedProject extends ProjectDeploymentBinding {
  readonly project: OrchestrationProjectShell;
  readonly api: DeploymentTrackerApi;
}

/** Lower case, so a scope keeps its cursor whichever project's spelling is read. */
function listCursorKey(project: ProjectDeploymentBinding): string {
  return `${project.host} ${project.scope.toLowerCase()}`;
}

function isTrackerUnusable(error: DeploymentTrackerError): boolean {
  return error.reason === "missing-tool" || error.reason === "unauthenticated";
}

export class DeploymentService extends Context.Service<
  DeploymentService,
  {
    readonly list: (
      input: DeploymentListInput,
    ) => Effect.Effect<DeploymentListResult, DeploymentError>;
  }
>()("t3/deployment/DeploymentService") {}

const make = Effect.gen(function* () {
  const registry = yield* DeploymentTrackerRegistry.DeploymentTrackerRegistry;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

  /**
   * The git-host path of resolution: the reader is the host's own, named like the remote's
   * provider kind. Null for a project with no host or no repository the host can address.
   */
  const resolveBinding = (
    project: OrchestrationProjectShell,
  ): Effect.Effect<ProjectDeploymentBinding | null> =>
    (project.repositoryIdentity != null
      ? Effect.succeed(project.repositoryIdentity)
      : repositoryIdentities.resolve(project.workspaceRoot)
    ).pipe(
      Effect.map((repositoryIdentity) => {
        const provider = repositoryIdentity?.provider;
        if (!repositoryIdentity || provider === undefined || provider === "unknown") return null;
        const scope = sourceControlDefinitions.repositorySelector(repositoryIdentity);
        if (scope === null) return null;
        return {
          provider,
          host: sourceControlDefinitions.changeRequestHost(repositoryIdentity, provider),
          scope,
        };
      }),
    );

  const listProjects = (filter: {
    readonly projectId?: DeploymentListInput["projectId"];
    readonly projectIds?: DeploymentListInput["projectIds"];
    readonly host?: string | undefined;
  }) =>
    (filter.projectId === undefined
      ? projects.listShells()
      : projects.getShell(filter.projectId).pipe(Effect.map(Option.toArray))
    ).pipe(
      Effect.mapError(
        (cause) =>
          new DeploymentOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause,
          }),
      ),
      Effect.flatMap((allShells) => {
        const shells = allShells.filter(
          (project) => filter.projectIds === undefined || filter.projectIds.includes(project.id),
        );
        return Effect.forEach(
          shells,
          (project) =>
            resolveBinding(project).pipe(
              Effect.map((binding) => (binding === null ? null : { project, ...binding })),
            ),
          { concurrency: SCOPE_CONCURRENCY },
        );
      }),
      Effect.map((bound) => {
        const host = filter.host?.trim().toLowerCase();
        const supported: SupportedProject[] = [];
        const unimplemented = new Map<
          string,
          { provider: SourceControlProviderKind; projectIds: Set<ProjectId> }
        >();
        for (const candidate of bound) {
          if (candidate === null) continue;
          if (host !== undefined && candidate.host !== host) continue;
          const api = registry.get(candidate.provider);
          if (api === null) {
            const counted = unimplemented.get(candidate.host);
            if (counted === undefined)
              unimplemented.set(candidate.host, {
                provider: candidate.provider,
                projectIds: new Set([candidate.project.id]),
              });
            else counted.projectIds.add(candidate.project.id);
            continue;
          }
          supported.push({ ...candidate, api });
        }
        return { supported, unimplemented };
      }),
    );

  const listUncached = Effect.fn("DeploymentService.listUncached")(function* (
    input: DeploymentListInput,
  ) {
    // Readers name every host so a client narrowed to one can switch to another; only the
    // narrowed host's repositories are read.
    const { supported, unimplemented } = yield* listProjects({
      projectId: input.projectId,
      projectIds: input.projectIds,
    });
    const host = input.host?.trim().toLowerCase();
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    // Worktrees of one repository are separate projects; read each repository once.
    const scopes = new Map<string, SupportedProject>();
    for (const project of supported) {
      if (host !== undefined && project.host !== host) continue;
      const key = listCursorKey(project);
      if (!scopes.has(key)) scopes.set(key, project);
    }
    const continuing = input.cursors;
    const providers = new Map<string, DeploymentProviderSummary>();
    const entries: DeploymentListEntry[] = [];
    const errors: DeploymentListProjectError[] = [];
    const nextCursors: Record<string, string> = {};

    // Every project counts once, including worktrees of a repository read once below.
    const counted = new Set<string>();
    for (const project of supported) {
      const countKey = `${project.host} ${project.project.id}`;
      if (counted.has(countKey)) continue;
      counted.add(countKey);
      const existing = providers.get(project.host);
      providers.set(
        project.host,
        existing === undefined
          ? {
              provider: project.provider,
              host: project.host,
              projectCount: 1,
              configured: true,
              detail: null,
            }
          : { ...existing, projectCount: existing.projectCount + 1 },
      );
    }
    // The host is unusable only when every read failed for want of a tool or credential.
    // Otherwise a failure stays its projects' error.
    const failures = new Map<string, string>();
    const usable = new Set<string>();
    const recordFailure = (project: SupportedProject, failure: DeploymentTrackerError) => {
      if (isTrackerUnusable(failure)) failures.set(project.host, deploymentDetail(failure));
      else usable.add(project.host);
    };

    yield* Effect.forEach(
      scopes.values(),
      (project) =>
        Effect.gen(function* () {
          const key = listCursorKey(project);
          // A continuation names the repositories it wants; one not named has nothing to add.
          if (continuing !== undefined && continuing[key] === undefined) return;
          const cursor = continuing?.[key];
          const page = yield* project.api
            .listDeployments({
              cwd: project.project.workspaceRoot,
              host: project.host,
              scope: project.scope,
              limit,
              ...(cursor === undefined ? {} : { cursor }),
            })
            .pipe(Effect.result);
          if (page._tag === "Failure") {
            if (cursor !== undefined) nextCursors[key] = cursor;
            recordFailure(project, page.failure);
            errors.push({
              projectId: project.project.id,
              projectTitle: project.project.title,
              message: deploymentDetail(page.failure),
            });
            return;
          }
          usable.add(project.host);
          for (const item of page.success.items) {
            entries.push({
              ...item,
              provider: project.provider,
              host: project.host,
              repository: project.scope,
              projectId: project.project.id,
              projectTitle: project.project.title,
            });
          }
          if (page.success.nextCursor !== null) nextCursors[key] = page.success.nextCursor;
        }),
      { concurrency: SCOPE_CONCURRENCY, discard: true },
    );

    for (const [failureHost, detail] of failures) {
      const existing = providers.get(failureHost);
      if (existing === undefined || usable.has(failureHost)) continue;
      providers.set(failureHost, { ...existing, configured: false, detail });
    }
    for (const [unhost, { provider, projectIds }] of unimplemented) {
      providers.set(unhost, {
        provider,
        host: unhost,
        projectCount: projectIds.size,
        configured: false,
        detail: "Deployments cannot be browsed for this host yet.",
      });
    }
    const parseSortTime = (iso: string) => {
      const time = Date.parse(iso);
      return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
    };
    entries.sort((a, b) => {
      const aTime = parseSortTime(a.updatedAt);
      const bTime = parseSortTime(b.updatedAt);
      if (aTime !== bTime) return bTime > aTime ? 1 : -1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return {
      providers: [...providers.values()],
      entries,
      errors,
      truncated: Object.keys(nextCursors).length > 0,
      nextCursors,
    };
  });

  const listCache = yield* Cache.makeWith(
    (key: string) => {
      const [projectId, projectIds, host, limit, cursorEntries] = JSON.parse(key) as [
        string | null,
        ReadonlyArray<string> | null,
        string | null,
        number | null,
        ReadonlyArray<[string, string]> | null,
      ];
      return listUncached({
        ...(projectId === null ? {} : { projectId: projectId as ProjectId }),
        ...(projectIds === null ? {} : { projectIds: [...projectIds] as ProjectId[] }),
        ...(host === null ? {} : { host }),
        ...(limit === null ? {} : { limit }),
        ...(cursorEntries === null ? {} : { cursors: Object.fromEntries(cursorEntries) }),
      });
    },
    {
      capacity: LIST_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_CACHE_TTL : Duration.zero),
    },
  );

  const list: DeploymentService["Service"]["list"] = Effect.fn("DeploymentService.list")((input) =>
    Cache.get(
      listCache,
      JSON.stringify([
        input.projectId ?? null,
        input.projectIds === undefined ? null : [...input.projectIds].sort(),
        input.host ?? null,
        input.limit ?? null,
        input.cursors === undefined
          ? null
          : Object.entries(input.cursors).toSorted(([left], [right]) => left.localeCompare(right)),
      ]),
    ),
  );

  return DeploymentService.of({
    list: Effect.fn("DeploymentService.list")((input) =>
      list(input).pipe(
        Effect.provideService(SourceControlRateLimit.Interactive, true),
        Effect.withSpan("DeploymentService.list"),
      ),
    ),
  });
});

export const layer = Layer.effect(DeploymentService, make);
