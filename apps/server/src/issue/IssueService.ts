// Resolve each project's configured requirement sources and its permitted tracker scopes.
// References outside the project's own repositories (upstream and fork) may be read on the host,
// but every write must pass through requireWritable.
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  IssueDetail,
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
  type IssueTrackerAccountId,
  SourceControlProviderKind,
  issueTrackerBindingScopes,
  normalizeGithubIssueHost,
  projectIssueProvider,
  repositoryIssueKind,
  type IssueCandidates,
  type IssueCommentInput,
  type IssueCommentsPage,
  type IssueCommentsPageInput,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueDetailInput,
  type IssueError,
  type IssueListEntry,
  type IssueListInput,
  type IssueListProjectError,
  type IssueListResult,
  type IssueReactionInput,
  type IssueRef,
  type IssueScopeRef,
  type IssueSetStateInput,
  type IssueSummariesInput,
  type IssueSummary,
  type IssueTemplateList,
  type IssueTrackerSummary,
  type IssueUpdateInput,
  type OrchestrationProjectShell,
  type ProjectId,
} from "@t3tools/contracts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  IssueTrackerError,
  isStandaloneIssueTracker,
  type IssueInvolvementFilter,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
  type TrackerIssueLink,
  type TrackerIssueWriteResult,
} from "@t3tools/source-control-core/server/IssueTracker";
import {
  asIssueTrackerAccount,
  IssueTrackerAccount,
} from "@t3tools/source-control-core/server/IssueTrackerHost";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { parseUrl } from "@t3tools/shared/url";

import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as RequirementIssues from "../sourceControl/IssueService.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const DEFAULT_LIST_LIMIT = 50;
const SCOPE_CONCURRENCY = 4;
// Every client polls linked issues; one shared read per window keeps them off the tracker's quota.
const DETAIL_CACHE_TTL = Duration.seconds(30);
const DETAIL_CACHE_CAPACITY = 512;
const decodeIssueDetail = Schema.decodeEffect(Schema.fromJsonString(IssueDetail));
const encodeIssueDetail = Schema.encodeEffect(Schema.fromJsonString(IssueDetail));

/** Equal by `key` alone, so the cache can run the read it carries on a miss. */
class DetailRead implements Equal.Equal {
  readonly key: string;
  readonly issueKey: string;
  readonly lookup: Effect.Effect<TrackerIssueDetail, IssueError>;
  constructor(
    issueKey: string,
    fingerprint: string,
    lookup: Effect.Effect<TrackerIssueDetail, IssueError>,
  ) {
    this.issueKey = issueKey;
    this.key = JSON.stringify([issueKey, fingerprint]);
    this.lookup = lookup;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof DetailRead && that.key === this.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

/** The shared issue identity, used to invalidate all cached credential variants. */
function detailCacheKey(project: ProjectTrackerBinding, key: string): string {
  return JSON.stringify([
    project.tracker,
    project.host.toLowerCase(),
    project.scope.toLowerCase(),
    key.trim(),
  ]);
}

const interactive =
  <I, A>(call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));

const traced =
  <I, A>(operation: string, call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.withSpan(`IssueService.${operation}`));

/** A tracker may fail with no detail; the wire errors carry a non-empty one. */
export function trackerDetail(error: IssueTrackerError): string {
  return error.detail.trim() || "The issue tracker request failed.";
}

/** One project's resolved tracker: which driver, where it is served from, and its container. */
interface ProjectTrackerBinding {
  readonly tracker: IssueTrackerKind;
  readonly host: string;
  readonly scope: string;
  /** The standalone tracker account the scope is read with; null for git hosts and first accounts. */
  readonly accountId: IssueTrackerAccountId | null;
}

/** A project the registry has a tracker for, ready to serve reads and writes. */
interface SupportedProject extends ProjectTrackerBinding {
  readonly project: OrchestrationProjectShell;
  readonly api: IssueTrackerApi;
}

/**
 * The git-host path of resolution: the tracker is the host's own, named like the remote's
 * provider kind. A fork reads its upstream and its own repository.
 */
function resolveGitHostBindings(
  project: OrchestrationProjectShell,
): ReadonlyArray<ProjectTrackerBinding> {
  return sourceControlDefinitions.issueBindings(project.repositoryIdentity).map((binding) => ({
    ...binding,
    tracker: IssueTrackerKind.make(binding.tracker),
    accountId: null,
  }));
}

function findStandaloneIssueUrl(trackers: ReadonlyArray<StandaloneIssueTrackerApi>, value: string) {
  const url = parseUrl(value);
  if (url === null) return null;
  for (const api of trackers) {
    const link = api.parseIssueUrl(url);
    if (link !== null) return { api, tracker: api.kind, link, authority: url.host.toLowerCase() };
  }
  return null;
}

function validateStandaloneIssueRef(
  ref: IssueScopeRef & { readonly key?: string },
  { link, authority }: NonNullable<ReturnType<typeof findStandaloneIssueUrl>>,
  operation: string,
) {
  const host = ref.host?.trim().toLowerCase();
  return (host === undefined || host === link.host || host === authority) &&
    link.key.toLowerCase() === ref.key?.trim().toLowerCase() &&
    link.scope.toLowerCase() === ref.scope.trim().toLowerCase()
    ? Effect.void
    : Effect.fail(
        new IssueOperationError({
          operation,
          reason: "not-found",
          detail: "The issue URL does not match the selected issue's host, team and key.",
        }),
      );
}

/** Lower case, so a scope keeps its cursor whichever project's spelling is read. Clients group by the leading host. */
function listCursorKey(project: ProjectTrackerBinding): string {
  const scope = project.scope.toLowerCase();
  return project.accountId === null
    ? `${project.host} ${scope}`
    : `${project.host} ${project.accountId}/${scope}`;
}

function viewerKey(project: ProjectTrackerBinding): string {
  return project.accountId === null ? project.host : `${project.host} ${project.accountId}`;
}

/** Project paths used to decide whether one project's workspace covers a peer's checkout. */
function projectComparisonPaths(project: OrchestrationProjectShell): ReadonlyArray<string> {
  return [
    project.workspaceRoot,
    ...(project.trackedFolders?.map((folder) => folder.path) ?? []),
    ...(project.workspaceConfig?.roots.map((root) => root.sourcePath) ?? []),
  ].map(normalizeProjectPathForComparison);
}

/**
 * Orders projects that share a tracker scope deterministically: multi-repo projects that cover
 * another project's checkout first, then multi-repo, pinned, more folders, and input order.
 */
export function rankScopeProjects<T extends { readonly project: OrchestrationProjectShell }>(
  projects: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const ranked = projects.map((entry, index) => {
    const project = entry.project;
    const paths = projectComparisonPaths(project);
    const coveredPeerIds = new Set<string>();
    for (const peer of projects) {
      if (peer.project.id === project.id) continue;
      const peerKey = String(peer.project.id);
      if (coveredPeerIds.has(peerKey)) continue;
      const peerRoot = normalizeProjectPathForComparison(peer.project.workspaceRoot);
      if (paths.some((path) => isSameOrInsideProjectPath(path, peerRoot))) {
        coveredPeerIds.add(peerKey);
      }
    }
    const coveredPeerCount = coveredPeerIds.size;
    const isMultiRepo =
      (project.workspaceConfig?.roots.length ?? 0) > 1 || (project.trackedFolders?.length ?? 0) > 0;
    const isPinned = project.pinnedAt != null;
    const folderCount = project.workspaceConfig
      ? project.workspaceConfig.roots.length
      : 1 + (project.trackedFolders?.length ?? 0);
    return { entry, index, coveredPeerCount, isMultiRepo, isPinned, folderCount };
  });
  return ranked
    .toSorted(
      (left, right) =>
        right.coveredPeerCount - left.coveredPeerCount ||
        Number(right.isMultiRepo) - Number(left.isMultiRepo) ||
        Number(right.isPinned) - Number(left.isPinned) ||
        right.folderCount - left.folderCount ||
        left.index - right.index,
    )
    .map((item) => item.entry);
}

function isTrackerUnusable(error: IssueTrackerError): boolean {
  return error.reason === "missing-tool" || error.reason === "unauthenticated";
}

/** A key naming its team or project, like ENG-7; git hosts number their issues. */
const PREFIXED_KEY = /^[a-z][a-z0-9_]*-\d+$/i;

function toIssueError(operation: string): (error: IssueTrackerError) => IssueError {
  return (error) =>
    isTrackerUnusable(error)
      ? new IssueUnavailableError({
          reason: error.reason === "missing-tool" ? "tool-missing" : "unauthenticated",
          tracker: error.tracker,
          cause: error,
        })
      : new IssueOperationError({
          operation,
          detail: trackerDetail(error),
          ...(error.reason === "not-found" || error.reason === "rate-limited"
            ? { reason: error.reason }
            : {}),
          ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
          cause: error,
        });
}

const isNotFound = (error: IssueError) =>
  error._tag === "IssueOperationError" && error.reason === "not-found";

const readOnly = (operation: string) =>
  new IssueOperationError({
    operation,
    reason: "read-only",
    detail:
      "This issue belongs to a repository outside the selected project and cannot be changed from here.",
  });

const unsupported = (operation: string, what: string) =>
  new IssueOperationError({ operation, detail: `This tracker does not support ${what}.` });

export class IssueService extends Context.Service<
  IssueService,
  {
    readonly list: (input: IssueListInput) => Effect.Effect<IssueListResult, IssueError>;
    readonly summaries: (
      input: IssueSummariesInput,
    ) => Effect.Effect<ReadonlyArray<IssueSummary>, IssueError>;
    readonly detail: (input: IssueDetailInput) => Effect.Effect<IssueDetail, IssueError>;
    readonly linkMetadata: (input: IssueRef) => Effect.Effect<TrackerIssueLink, IssueError>;
    readonly comments: (
      input: IssueCommentsPageInput,
    ) => Effect.Effect<IssueCommentsPage, IssueError>;
    readonly templates: (input: IssueScopeRef) => Effect.Effect<IssueTemplateList, IssueError>;
    readonly candidates: (input: IssueScopeRef) => Effect.Effect<IssueCandidates, IssueError>;
    readonly create: (input: IssueCreateInput) => Effect.Effect<IssueCreateResult, IssueError>;
    readonly comment: (
      input: IssueCommentInput,
    ) => Effect.Effect<TrackerIssueWriteResult | void, IssueError>;
    readonly update: (input: IssueUpdateInput) => Effect.Effect<void, IssueError>;
    readonly setState: (
      input: IssueSetStateInput,
    ) => Effect.Effect<TrackerIssueWriteResult | void, IssueError>;
    readonly react: (input: IssueReactionInput) => Effect.Effect<void, IssueError>;
    /**
     * The tracker and container a project's own issues live in: the bound `scope` when named, else
     * the one `key`'s prefix names, else the project's default.
     */
    readonly projectScope: (
      projectId: ProjectId,
      select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
    ) => Effect.Effect<IssueScopeRef & { readonly host: string }, IssueError>;
    /**
     * Resolve through a matching project, preferring `preferredProjectId`; other scopes are read-only.
     * A standalone link with no project bound to its tracker resolves through `preferredProjectId`,
     * and must match the workspace in the issue's canonical URL from the connected tracker; that
     * read comes back as `issue`, so callers need not read it again.
     */
    readonly resolveUrl: (
      url: string,
      preferredProjectId?: ProjectId,
    ) => Effect.Effect<
      IssueRef & {
        readonly host: string;
        readonly writable: boolean;
        readonly issue?: IssueDetail;
      },
      IssueError
    >;
    /** Every active project bound to one tracker scope, best target first. */
    readonly projectsForScope: (input: {
      readonly tracker: IssueTrackerKind;
      readonly host: string;
      readonly scope: string;
      readonly excludeProjectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, IssueError>;
  }
>()("t3/issue/IssueService") {}

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const requirementIssues = yield* RequirementIssues.IssueService;
  const meituanCache = yield* Effect.serviceOption(
    MeituanExternalStatusCache.MeituanExternalStatusCache,
  );
  const details = yield* Cache.makeWith((read: DetailRead) => read.lookup, {
    capacity: DETAIL_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? DETAIL_CACHE_TTL : Duration.zero),
  });
  /** After a write, the next read must see it. */
  const invalidateDetail = Effect.fnUntraced(function* (
    project: ProjectTrackerBinding,
    key: string,
  ) {
    if (project.tracker !== "github") return;
    const issueKey = detailCacheKey(project, key);
    const entries = yield* Cache.keys(details);
    yield* Effect.forEach(
      entries,
      (entry) => (entry.issueKey === issueKey ? Cache.invalidate(details, entry) : Effect.void),
      { discard: true },
    );
  });

  // Read per resolution so a binding saved in Settings applies without a restart.
  const standaloneBindings = (projectId?: ProjectId) =>
    bindings.list(projectId).pipe(
      // A failed read is not an unbound project: that would list the git host's issues alone.
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "listProjects",
            detail: "The project's issue tracker binding could not be read.",
            cause,
          }),
      ),
    );

  const listProjects = (filter: {
    readonly projectId?: IssueListInput["projectId"];
    readonly refreshRepository?: boolean;
    readonly standaloneOnly?: boolean;
    readonly activeOnly?: boolean;
    readonly excludeProjectIds?: IssueListInput["excludeProjectIds"];
    readonly host?: string | undefined;
    /** The link's `host:port`, for a host whose binding keeps its port. */
    readonly authority?: string | undefined;
  }) =>
    (filter.projectId === undefined
      ? projects.listShells()
      : projects
          .getShell(filter.projectId, undefined, filter.refreshRepository ? "refresh" : undefined)
          .pipe(Effect.map(Option.toArray))
    ).pipe(
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause,
          }),
      ),
      Effect.flatMap(
        Effect.fnUntraced(function* (allShells) {
          const shells = allShells.filter(
            (project) => !filter.excludeProjectIds?.includes(project.id),
          );
          const supported: SupportedProject[] = [];
          const unimplemented = new Map<
            string,
            { tracker: IssueTrackerKind; projectIds: Set<ProjectId> }
          >();
          const errors: IssueListProjectError[] = [];
          if (shells.length === 0) return { supported, unimplemented, errors };
          const bound = yield* standaloneBindings(filter.projectId);
          const requirements = filter.standaloneOnly
            ? undefined
            : yield* requirementIssues.trackerSources.pipe(
                Effect.mapError(
                  (cause) =>
                    new IssueOperationError({
                      operation: "listProjects",
                      detail: cause.message,
                      cause,
                    }),
                ),
              );
          const candidates = yield* Effect.forEach(
            shells.filter(
              (project) =>
                !filter.activeOnly ||
                (!project.archivedAt &&
                  !(
                    requirements && Option.contains(requirements.scratchRoot, project.workspaceRoot)
                  )),
            ),
            (project) =>
              Effect.gen(function* () {
                const binding = bound.get(project.id);
                const api = binding ? yield* registry.get(binding.tracker) : null;
                const standalone =
                  binding && api && isStandaloneIssueTracker(api)
                    ? issueTrackerBindingScopes(binding).map((scope) => ({
                        project,
                        tracker: binding.tracker,
                        host: api.standalone.host,
                        scope,
                        accountId: binding.accountId ?? null,
                      }))
                    : [];
                if (!requirements) return standalone;
                const repositoryIdentity =
                  project.repositoryIdentity ??
                  (yield* repositoryIdentities.resolve(project.workspaceRoot));
                const shell = { ...project, repositoryIdentity };
                const gitBindings = resolveGitHostBindings(shell);
                const { sources, failure } = yield* requirements.forProject(shell);
                const requirementProvider = projectIssueProvider(
                  repositoryIssueKind(repositoryIdentity),
                  sources,
                );
                if (failure)
                  errors.push({
                    projectId: project.id,
                    projectTitle: project.title,
                    message: failure.message,
                  });
                return [
                  ...standalone,
                  ...sources.map(({ provider, host, scope }) => ({
                    project,
                    tracker: IssueTrackerKind.make(provider),
                    host,
                    scope,
                    accountId: null,
                  })),
                  ...gitBindings
                    .filter(
                      ({ tracker }) =>
                        (tracker !== "github" && tracker !== "meituan") ||
                        ((!requirementProvider || tracker === requirementProvider) &&
                          !sources.length),
                    )
                    .map((git) => ({ project, ...git })),
                ];
              }),
            { concurrency: SCOPE_CONCURRENCY },
          );
          const host = filter.host?.trim().toLowerCase();
          for (const candidate of candidates.flat()) {
            if (
              host !== undefined &&
              candidate.host !== host &&
              candidate.host !== filter.authority
            )
              continue;
            const api = yield* registry.get(candidate.tracker);
            if (api === null) {
              const counted = unimplemented.get(candidate.host);
              if (counted === undefined)
                unimplemented.set(candidate.host, {
                  tracker: candidate.tracker,
                  projectIds: new Set([candidate.project.id]),
                });
              else counted.projectIds.add(candidate.project.id);
              continue;
            }
            supported.push({ ...candidate, api: asIssueTrackerAccount(api, candidate.accountId) });
          }
          return { supported, unimplemented, errors };
        }),
      ),
    );

  const pinCredential = Effect.fn("IssueService.pinCredential")(function* <
    P extends SupportedProject,
  >(project: P, operation: string) {
    const tracker = (yield* registry.standalone).find((api) => api.kind === project.tracker);
    if (tracker === undefined) return project;
    const credential = yield* tracker
      .snapshotCredential(operation)
      .pipe(
        Effect.provideService(IssueTrackerAccount, project.accountId),
        Effect.mapError(toIssueError(operation)),
      );
    return { ...project, api: asIssueTrackerAccount(tracker, project.accountId, credential) };
  });

  const readUnboundStandaloneIssue = Effect.fn("IssueService.readUnboundStandaloneIssue")(
    function* (
      projectId: ProjectId,
      { api, tracker, link }: NonNullable<ReturnType<typeof findStandaloneIssueUrl>>,
      operation: string,
    ) {
      const project = yield* projects.getShell(projectId).pipe(
        Effect.mapError(
          (cause) =>
            new IssueOperationError({
              operation: "listProjects",
              detail: "The project list could not be read.",
              cause,
            }),
        ),
      );
      if (Option.isNone(project)) {
        return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
      }
      const served = yield* pinCredential(
        {
          project: project.value,
          api,
          // No binding names an account, so the tracker's first one serves.
          accountId: null,
          tracker,
          host: api.standalone.host,
          scope: link.scope.trim(),
          writable: false,
        },
        operation,
      );
      const issue = yield* served.api
        .getIssue({
          cwd: served.project.workspaceRoot,
          host: served.host,
          scope: link.scope,
          key: link.key,
        })
        .pipe(Effect.mapError(toIssueError(operation)));
      const canonicalUrl = parseUrl(issue.url);
      const canonical = canonicalUrl === null ? null : api.parseIssueUrl(canonicalUrl);
      if (
        canonical === null ||
        canonical.workspace.toLowerCase() !== link.workspace.toLowerCase() ||
        canonical.scope.toLowerCase() !== link.scope.toLowerCase() ||
        canonical.key.toLowerCase() !== link.key.toLowerCase()
      ) {
        return yield* new IssueOperationError({
          operation,
          reason: "not-found",
          detail: "This issue URL does not belong to the connected workspace.",
        });
      }
      return { project: served, issue };
    },
  );

  /**
   * The project whose checkout and credentials serve a reference, and whether the reference is
   * one of the project's own scopes. A reference naming another scope on the same tracker and
   * host is served by the project but marked read-only. A project with two trackers serves the
   * one the reference names.
   */
  const requireProject = Effect.fn("IssueService.requireProject")(function* (
    ref: IssueScopeRef & { readonly key?: string },
    options?: { readonly writeOperation?: string; readonly unboundReadOperation?: string },
  ): Effect.fn.Return<SupportedProject & { readonly writable: boolean }, IssueError> {
    const writeOperation = options?.writeOperation;
    const standaloneApis = yield* registry.standalone;
    const standalone = ref.url ? findStandaloneIssueUrl(standaloneApis, ref.url) : null;
    const standaloneTracker = standaloneApis.some((api) => api.kind === ref.tracker);
    if (
      writeOperation !== undefined &&
      ref.url !== undefined &&
      ref.key !== undefined &&
      standaloneTracker &&
      (standalone === null ||
        standalone.tracker !== ref.tracker ||
        standalone.link.key.toLowerCase() !== ref.key.trim().toLowerCase() ||
        standalone.link.scope.toLowerCase() !== ref.scope.trim().toLowerCase())
    ) {
      return yield* new IssueOperationError({
        operation: writeOperation,
        reason: "not-found",
        detail: "The issue URL does not match the selected issue's team and key.",
      });
    }
    if (standalone !== null && standalone.tracker === ref.tracker) {
      const { authority } = standalone;
      const { supported } = yield* listProjects({
        host: standalone.link.host,
        authority,
        standaloneOnly: true,
      });
      const onHost = supported.filter((project) => project.tracker === standalone.tracker);
      const onAuthority = onHost.filter((project) => project.host === authority);
      const onTracker = onAuthority.length > 0 ? onAuthority : onHost;
      const preferFirst = (projects: ReadonlyArray<SupportedProject>) =>
        projects.find((project) => project.project.id === ref.projectId) ??
        rankScopeProjects(projects)[0];
      const scope = ref.scope.trim();
      const scopeLower = scope.toLowerCase();
      const serve = (candidates: ReadonlyArray<SupportedProject>) => {
        const own = preferFirst(
          candidates.filter((project) => project.scope.toLowerCase() === scopeLower),
        );
        const lender = own ?? preferFirst(candidates);
        if (lender === undefined) return null;
        return {
          ...lender,
          scope: own === undefined ? scope : lender.scope,
          writable: own !== undefined,
        };
      };
      const exact = onTracker.filter((project) => project.scope.toLowerCase() === scopeLower);
      const preferred = (projects: ReadonlyArray<SupportedProject>) => [
        ...projects.filter((project) => project.project.id === ref.projectId),
        ...projects,
      ];
      const ordered = [...preferred(exact), ...preferred(onTracker)];
      const accounts = [...new Set(ordered.map((project) => project.accountId))];
      if (accounts.length === 0) {
        const operation = options?.unboundReadOperation;
        if (operation === undefined) {
          return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
        }
        yield* validateStandaloneIssueRef(ref, standalone, operation);
        return (yield* readUnboundStandaloneIssue(ref.projectId, standalone, operation)).project;
      }
      let failure: IssueError | null = null;
      for (const accountId of accounts) {
        const found = serve(onTracker.filter((project) => project.accountId === accountId));
        if (found === null) continue;
        const read = yield* Effect.gen(function* () {
          const project = yield* pinCredential(found, writeOperation ?? "resolveUrl");
          const issue = yield* (project.api.getIssueLink ?? project.api.getIssue)({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: standalone.link.scope,
            key: standalone.link.key,
          }).pipe(Effect.mapError(toIssueError("resolveUrl")));
          return { project, issue };
        }).pipe(Effect.result);
        if (read._tag === "Failure") {
          if (failure === null || isNotFound(failure)) failure = read.failure;
          continue;
        }
        const canonicalUrl = parseUrl(read.success.issue.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (
          canonical !== null &&
          canonical.workspace.toLowerCase() === standalone.link.workspace.toLowerCase()
        ) {
          return read.success.project;
        }
      }
      return yield* (
        failure ??
        new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This issue URL does not belong to the connected workspace.",
        })
      );
    }

    let host = ref.host?.trim().toLowerCase();
    if (ref.tracker === "github") {
      if (host !== undefined) host = normalizeGithubIssueHost(host) ?? host;
      if (ref.url !== undefined) {
        const url = parseUrl(ref.url);
        if (url?.protocol !== "https:" || (host !== undefined && url.host !== host)) {
          return yield* new IssueOperationError({
            operation: writeOperation ?? "resolveUrl",
            reason: "not-found",
            detail: "The issue URL does not match the selected GitHub host.",
          });
        }
        host = url.host;
      }
    }
    const { supported } = yield* listProjects({
      projectId: ref.projectId,
      standaloneOnly: standaloneTracker,
      refreshRepository: writeOperation !== undefined && !standaloneTracker,
    });
    const candidates = supported.filter(
      (candidate) =>
        candidate.tracker === ref.tracker && (host === undefined || candidate.host === host),
    );
    const scope = ref.scope.trim();
    const own = candidates.find(
      (candidate) => candidate.scope.toLowerCase() === scope.toLowerCase(),
    );
    const lender = own ?? candidates[0];
    if (lender === undefined || (!own && ref.tracker === "meituan")) {
      return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    }
    const found = { ...lender, scope, writable: own !== undefined };
    return writeOperation === undefined || !found.writable
      ? found
      : yield* pinCredential(found, writeOperation);
  });

  const requireWritable = (ref: IssueScopeRef & { readonly key?: string }, operation: string) =>
    requireProject(ref, { writeOperation: operation }).pipe(
      Effect.filterOrFail(
        (project) => project.writable,
        () => readOnly(operation),
      ),
    );

  const list: IssueService["Service"]["list"] = Effect.fn("IssueService.list")(function* (input) {
    // Trackers name every host so a client narrowed to one can switch to another; only the
    // narrowed host's scopes are read.
    const { supported, unimplemented, errors } = yield* listProjects({
      projectId: input.projectId,
      activeOnly: true,
      excludeProjectIds: input.excludeProjectIds,
    });
    const host = input.host?.trim().toLowerCase();
    const githubHost = host === undefined ? undefined : (normalizeGithubIssueHost(host) ?? host);
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    const grouped = new Map<string, SupportedProject[]>();
    for (const project of supported) {
      if (input.tracker !== undefined && project.tracker !== input.tracker) continue;
      if (host !== undefined && project.host !== (project.tracker === "github" ? githubHost : host))
        continue;
      const key = listCursorKey(project);
      const group = grouped.get(key);
      if (group === undefined) grouped.set(key, [project]);
      else group.push(project);
    }
    const scopes = new Map<string, SupportedProject>();
    for (const [key, group] of grouped) {
      const [best] = rankScopeProjects(group);
      if (best !== undefined) scopes.set(key, best);
    }
    const continuing = input.cursors;
    const viewers = new Map<string, string>();
    const trackers = new Map<string, IssueTrackerSummary>();
    const entries: IssueListEntry[] = [];
    const nextCursors: Record<string, string> = {};

    const involvement = input.involvement ?? "all";
    const sort = input.sort ?? "updated";
    // Only a narrowed listing compares against the signed-in account; `all` never reads it.
    const viewerRequests = new Map<string, Effect.Effect<string, IssueTrackerError>>();
    for (const project of involvement === "all" ? [] : scopes.values()) {
      const key = viewerKey(project);
      if (viewerRequests.has(key)) continue;
      const request = yield* Effect.cached(
        project.api
          .getViewer({ cwd: project.project.workspaceRoot, host: project.host })
          .pipe(Effect.tap((viewer) => Effect.sync(() => viewers.set(key, viewer)))),
      );
      viewerRequests.set(key, request);
    }

    // Every project counts once, including worktrees of a scope read once below and forks.
    const countedProjects = new Set<string>();
    for (const project of supported) {
      const identity = `${project.host}\0${project.project.id}`;
      if (countedProjects.has(identity)) continue;
      countedProjects.add(identity);
      const existing = trackers.get(project.host);
      trackers.set(
        project.host,
        existing === undefined
          ? {
              tracker: project.tracker,
              host: project.host,
              projectCount: 1,
              capabilities: project.api.capabilities,
              configured: true,
              detail: null,
            }
          : { ...existing, projectCount: existing.projectCount + 1 },
      );
    }
    // Accounts of one tracker share its host: the host is unusable only when every account read
    // failed for want of a tool or credential. Otherwise a failure stays its projects' error.
    const hostAccounts = new Map<string, Set<string>>();
    for (const project of scopes.values()) {
      const accounts = hostAccounts.get(project.host) ?? new Set();
      hostAccounts.set(project.host, accounts.add(viewerKey(project)));
    }
    const unusable = new Map<string, string>();
    const usable = new Set<string>();
    const recordFailure = (project: SupportedProject, failure: IssueTrackerError) => {
      if (isTrackerUnusable(failure)) unusable.set(viewerKey(project), trackerDetail(failure));
      else usable.add(project.host);
    };

    yield* Effect.forEach(
      scopes.values(),
      (project) =>
        Effect.gen(function* () {
          const key = listCursorKey(project);
          // A continuation names the scopes it wants; one not named has nothing to add.
          if (continuing !== undefined && continuing[key] === undefined) return;
          const cursor = continuing?.[key];
          const filter: Effect.Effect<IssueInvolvementFilter, IssueTrackerError> =
            involvement === "all"
              ? Effect.succeed({ involvement })
              : viewerRequests
                  .get(viewerKey(project))!
                  .pipe(Effect.map((viewer) => ({ involvement, viewer })));
          const page = yield* filter.pipe(
            Effect.flatMap((filter) =>
              project.api.listIssues({
                ...filter,
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                state: input.state,
                limit,
                query: input.query,
                labels: input.labels,
                assignee: input.assignee,
                sort,
                cursor,
                refresh: input.refresh,
              }),
            ),
            Effect.result,
          );
          if (page._tag === "Failure") {
            if (cursor !== undefined) nextCursors[key] = cursor;
            recordFailure(project, page.failure);
            // A fork or a multi-team binding reads several scopes; the failure names its own.
            const forked = supported.some(
              (other) => other.project.id === project.project.id && other.scope !== project.scope,
            );
            errors.push({
              projectId: project.project.id,
              projectTitle: forked
                ? `${project.project.title} (${project.scope})`
                : project.project.title,
              message: trackerDetail(page.failure),
            });
            return;
          }
          usable.add(project.host);
          for (const item of page.success.items) {
            entries.push({
              ...item,
              tracker: project.tracker,
              host: project.host,
              scope: project.scope,
              projectId: project.project.id,
              projectTitle: project.project.title,
            });
          }
          if (page.success.nextCursor !== null) nextCursors[key] = page.success.nextCursor;
        }),
      { concurrency: SCOPE_CONCURRENCY, discard: true },
    );

    for (const [host, accounts] of hostAccounts) {
      const details = [...accounts].map((account) => unusable.get(account));
      const existing = trackers.get(host);
      if (existing === undefined || usable.has(host) || details.includes(undefined)) continue;
      trackers.set(host, { ...existing, configured: false, detail: details[0] ?? null });
    }
    for (const [host, { tracker, projectIds }] of unimplemented) {
      trackers.set(host, {
        tracker,
        host,
        projectCount: projectIds.size,
        capabilities: null,
        configured: false,
        detail: "Issues cannot be browsed for this host yet.",
      });
    }
    const sortField = sort === "created" ? "createdAt" : "updatedAt";
    const parseSortTime = (iso: string) => {
      const time = Date.parse(iso);
      return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
    };
    entries.sort((a, b) => {
      const aTime = parseSortTime(a[sortField]);
      const bTime = parseSortTime(b[sortField]);
      if (aTime !== bTime) return bTime > aTime ? 1 : -1;
      return b[sortField].localeCompare(a[sortField]);
    });
    return {
      viewers: Object.fromEntries(viewers),
      trackers: [...trackers.values()],
      entries,
      errors,
      nextCursors,
      scopes: [...scopes.values()].map((project) => ({
        projectId: project.project.id,
        tracker: project.tracker,
        host: project.host,
        scope: project.scope,
      })),
    };
  });

  const toDetail = (
    project: SupportedProject & { readonly writable: boolean },
    issue: TrackerIssueDetail,
  ): IssueDetail => ({
    ...issue,
    tracker: project.tracker,
    host: project.host,
    scope: project.scope,
    projectId: project.project.id,
    projectTitle: project.project.title,
    writable: project.writable,
    capabilities: project.api.capabilities,
  });

  const summaries = Effect.fn("IssueService.summaries")(function* (input: IssueSummariesInput) {
    const project = yield* requireProject(input);
    const read = project.api.getIssueSummaries;
    if (!read) return yield* unsupported("summaries", "reading linked issues together");
    const { tracker, host, scope } = project;
    const items = yield* read({
      cwd: project.project.workspaceRoot,
      host,
      scope,
      keys: input.keys,
    }).pipe(Effect.mapError(toIssueError("summaries")));
    return items.map((item) => ({ ...item, tracker, host, scope }));
  });

  const readDetail = Effect.fn("IssueService.readDetail")(function* (
    project: SupportedProject & { readonly writable: boolean },
    input: IssueDetailInput,
  ) {
    const isMeituan = project.tracker === "meituan";
    const meituanCacheKey = MeituanExternalStatusCache.meituanMepTrackerIssueCacheKey({
      scope: project.scope,
      id: input.key,
    });
    if (isMeituan && input.refresh !== true && Option.isSome(meituanCache)) {
      const cached = yield* meituanCache.value.get({
        service: "requirements",
        kind: "mep_tracker_issue",
        canonicalKey: meituanCacheKey,
        ttlMs: (entry) =>
          entry.state === "closed" || entry.state === "done"
            ? MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_DONE_TTL_MS
            : MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS,
      });
      if (Option.isSome(cached)) {
        const decoded = yield* decodeIssueDetail(cached.value.payloadJson).pipe(Effect.option);
        if (Option.isSome(decoded)) {
          return {
            ...decoded.value,
            projectId: project.project.id,
            projectTitle: project.project.title,
            writable: project.writable,
            capabilities: project.api.capabilities,
          };
        }
      }
    }
    const target = {
      cwd: project.project.workspaceRoot,
      host: project.host,
      scope: project.scope,
      key: input.key,
    };
    if (input.refresh === true) yield* invalidateDetail(project, input.key);
    const snapshot =
      project.tracker === "github" && project.api.snapshotIssueRead !== undefined
        ? yield* project.api.snapshotIssueRead(target)
        : null;
    const detail =
      snapshot === null
        ? toDetail(
            project,
            yield* project.api.getIssue(target).pipe(Effect.mapError(toIssueError("detail"))),
          )
        : toDetail(
            project,
            yield* Cache.get(
              details,
              new DetailRead(
                detailCacheKey(project, input.key),
                snapshot.credentialFingerprint,
                snapshot.read.pipe(Effect.mapError(toIssueError("detail"))),
              ),
            ),
          );
    if (isMeituan && Option.isSome(meituanCache)) {
      const isClosed = detail.state.boardCategory === "done" || detail.state.category === "closed";
      const encoded = yield* encodeIssueDetail(detail).pipe(Effect.option);
      if (Option.isSome(encoded)) {
        yield* meituanCache.value.put({
          service: "requirements",
          kind: "mep_tracker_issue",
          canonicalKey: meituanCacheKey,
          state: isClosed ? "closed" : detail.state.category,
          isTerminal: false,
          payloadJson: encoded.value,
        });
      }
      if (input.refresh === true || !isClosed) {
        yield* meituanCache.value.invalidate([
          {
            kind: "mep_issue",
            canonicalKey: MeituanExternalStatusCache.meituanMepIssueCacheKey({
              scope: project.scope,
              id: input.key,
              includeTransitions: false,
            }),
          },
          {
            kind: "mep_issue",
            canonicalKey: MeituanExternalStatusCache.meituanMepIssueCacheKey({
              scope: project.scope,
              id: input.key,
              includeTransitions: true,
            }),
          },
        ]);
      }
    }
    return detail;
  });

  const detail: IssueService["Service"]["detail"] = Effect.fn("IssueService.detail")(
    function* (input) {
      const standalone = input.url
        ? findStandaloneIssueUrl(yield* registry.standalone, input.url)
        : null;
      if (standalone !== null && standalone.tracker === input.tracker) {
        yield* validateStandaloneIssueRef(input, standalone, "detail");
        // A canonical URL must be checked against the current account before reusing a read.
        const resolved = yield* resolveUrl(input.url!, input.projectId);
        if (
          resolved.issue !== undefined &&
          resolved.key.toLowerCase() === input.key.trim().toLowerCase()
        ) {
          return resolved.issue;
        }
        const project = yield* requireProject({ ...input, projectId: resolved.projectId });
        return yield* readDetail(project, input);
      }
      const project = yield* requireProject(input);
      return yield* readDetail(project, input);
    },
  );

  const linkMetadata: IssueService["Service"]["linkMetadata"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const read = project.api.getIssueLink ?? project.api.getIssue;
        return read({
          cwd: project.project.workspaceRoot,
          host: project.host,
          scope: project.scope,
          key: input.key,
        }).pipe(
          Effect.map(({ title, url, displayKey }) => ({ title, url, displayKey })),
          Effect.mapError(toIssueError("detail")),
        );
      }),
    );

  const comments: IssueService["Service"]["comments"] = (input) =>
    requireProject(input, { unboundReadOperation: "comments" }).pipe(
      Effect.flatMap((project) =>
        project.api
          .getComments({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            cursor: input.cursor,
          })
          .pipe(Effect.mapError(toIssueError("comments"))),
      ),
    );

  const templates: IssueService["Service"]["templates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api.listTemplates === undefined || !project.api.capabilities.templates
          ? Effect.fail(unsupported("templates", "issue templates"))
          : project.api
              .listTemplates({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
              })
              .pipe(Effect.mapError(toIssueError("templates"))),
      ),
    );

  const candidates: IssueService["Service"]["candidates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api.listCandidates === undefined ||
        !(project.api.capabilities.labels || project.api.capabilities.assignees)
          ? Effect.fail(unsupported("candidates", "labels or assignees"))
          : project.api
              .listCandidates({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
              })
              .pipe(Effect.mapError(toIssueError("candidates"))),
      ),
    );

  const create: IssueService["Service"]["create"] = (input) =>
    requireWritable(input, "create").pipe(
      Effect.flatMap((project) =>
        project.api.create === undefined || !project.api.capabilities.create
          ? Effect.fail(unsupported("create", "filing issues"))
          : project.api
              .create({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                title: input.title,
                body: input.body,
                labels: input.labels,
                assignees: input.assignees,
              })
              .pipe(Effect.mapError(toIssueError("create"))),
      ),
    );

  const comment: IssueService["Service"]["comment"] = (input) =>
    requireWritable(input, "comment").pipe(
      Effect.flatMap((project) => {
        if (input.body.trim().length === 0) {
          return Effect.fail(
            new IssueOperationError({ operation: "comment", detail: "A comment needs some text." }),
          );
        }
        return project.api.comment === undefined || !project.api.capabilities.comment
          ? Effect.fail(unsupported("comment", "comments"))
          : project.api
              .comment({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
                body: input.body,
              })
              .pipe(
                Effect.mapError(toIssueError("comment")),
                Effect.ensuring(invalidateDetail(project, input.key)),
              );
      }),
    );

  const update: IssueService["Service"]["update"] = (input) =>
    requireWritable(input, "update").pipe(
      Effect.flatMap((project) => {
        const { capabilities } = project.api;
        const wantsWords = input.title !== undefined || input.body !== undefined;
        if (!wantsWords && input.labels === undefined && input.assignees === undefined) {
          return Effect.fail(
            new IssueOperationError({ operation: "update", detail: "Nothing to change." }),
          );
        }
        if (project.api.update === undefined) return Effect.fail(unsupported("update", "edits"));
        if (wantsWords && !capabilities.edit)
          return Effect.fail(unsupported("update", "editing the title or body"));
        if (input.labels !== undefined && !capabilities.labels)
          return Effect.fail(unsupported("update", "labels"));
        if (input.assignees !== undefined && !capabilities.assignees)
          return Effect.fail(unsupported("update", "assignees"));
        return project.api
          .update({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
          })
          .pipe(
            Effect.mapError(toIssueError("update")),
            Effect.ensuring(invalidateDetail(project, input.key)),
          );
      }),
    );

  const setState: IssueService["Service"]["setState"] = (input) =>
    requireWritable(input, "setState").pipe(
      Effect.flatMap((project) => {
        if (project.api.setState === undefined)
          return Effect.fail(unsupported("setState", "changing an issue's state"));
        return project.api
          .setState({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            state: input.state,
          })
          .pipe(
            Effect.mapError(toIssueError("setState")),
            Effect.ensuring(invalidateDetail(project, input.key)),
            Effect.ensuring(
              project.tracker === "meituan" && Option.isSome(meituanCache)
                ? meituanCache.value.invalidate(
                    MeituanExternalStatusCache.meituanMepIssueInvalidationEntries(
                      project.scope,
                      input.key,
                    ),
                  )
                : Effect.void,
            ),
          );
      }),
    );

  const react: IssueService["Service"]["react"] = (input) =>
    requireWritable(input, "react").pipe(
      Effect.flatMap((project) =>
        project.api.setReaction === undefined || !project.api.capabilities.reactions
          ? Effect.fail(unsupported("react", "reactions"))
          : project.api
              .setReaction({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
                subjectId: input.subjectId,
                content: input.content,
                reacted: input.reacted,
              })
              .pipe(
                Effect.mapError(toIssueError("react")),
                Effect.ensuring(invalidateDetail(project, input.key)),
              ),
      ),
    );

  const projectScope: IssueService["Service"]["projectScope"] = Effect.fn(
    "IssueService.projectScope",
  )(function* (projectId, select) {
    const { supported } = yield* listProjects({ projectId });
    if (supported.length === 0) {
      return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    }
    const named = select?.scope?.trim().toLowerCase();
    const key = select?.key?.trim();
    const prefix = key?.toLowerCase();
    const prefixed = key !== undefined && PREFIXED_KEY.test(key);
    const own =
      named === undefined
        ? (supported.find((candidate) => prefix?.startsWith(`${candidate.scope.toLowerCase()}-`)) ??
          (prefixed
            ? supported.find((candidate) => registry.standaloneKinds.includes(candidate.tracker))
            : supported[0]))
        : supported.find((candidate) => candidate.scope.toLowerCase() === named);
    if (own === undefined && named === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${key}. Name the project bound to its team, or pass the issue's URL.`,
      });
    }
    if (own === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${select?.scope?.trim()}. Use one of: ${[...new Set(supported.map((candidate) => candidate.scope))].join(", ")}.`,
      });
    }
    if (
      !isStandaloneIssueTracker(own.api) &&
      supported.some(
        (other) =>
          other.tracker === own.tracker &&
          (other.scope !== own.scope || other.host !== own.host) &&
          (named === undefined || other.scope.toLowerCase() === named),
      )
    ) {
      return yield* new IssueOperationError({
        operation: "projectScope",
        detail: "This project has multiple issue scopes. Use the issue URL instead of its key.",
      });
    }
    return { projectId, tracker: own.tracker, host: own.host, scope: own.scope };
  });

  /** A host whose hostname does not name it, such as GitHub Enterprise Server, is vouched for by a project on it. */
  const parseOnProjectHost = (value: string) => {
    const url = parseUrl(value);
    if (url === null) return Effect.succeed(null);
    return listProjects({ host: url.hostname, authority: url.host.toLowerCase() }).pipe(
      Effect.map(({ supported }) => {
        for (const project of supported) {
          if (project.tracker === "github" && project.host !== url.host.toLowerCase()) continue;
          const parsed = sourceControlDefinitions.parseIssueUrl(
            value,
            SourceControlProviderKind.make(project.tracker),
          );
          if (parsed !== null) return parsed;
        }
        return null;
      }),
    );
  };

  const resolveUrl: IssueService["Service"]["resolveUrl"] = Effect.fn("IssueService.resolveUrl")(
    function* (url, preferredProjectId) {
      const recognized = sourceControlDefinitions.parseIssueUrl(url);
      const standalone =
        recognized === null ? findStandaloneIssueUrl(yield* registry.standalone, url) : null;
      const gitHost = recognized ?? (standalone === null ? yield* parseOnProjectHost(url) : null);
      const parsed =
        gitHost === null
          ? standalone
          : { tracker: IssueTrackerKind.make(gitHost.definition.kind), link: gitHost.link };
      if (parsed === null) {
        return yield* new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This is not a recognised issue URL.",
        });
      }
      const { tracker, link } = parsed;
      // A link names its server's port; a binding does only when its remote or web URL did.
      const authority = new URL(url).host.toLowerCase();
      const { supported } = yield* listProjects({ host: link.host, authority });
      const onHost = supported.filter((project) => project.tracker === tracker);
      const onAuthority = onHost.filter((project) => project.host === authority);
      const onTracker = tracker === "github" || onAuthority.length > 0 ? onAuthority : onHost;
      const preferFirst = (projects: ReadonlyArray<SupportedProject>) =>
        projects.find((project) => project.project.id === preferredProjectId) ??
        rankScopeProjects(projects)[0];
      const scope = link.scope.toLowerCase();
      const serve = (candidates: ReadonlyArray<SupportedProject>) => {
        const own =
          preferFirst(candidates.filter((project) => project.scope.toLowerCase() === scope)) ??
          preferFirst(
            candidates.filter(
              (project) => project.scope.toLowerCase() === gitHost?.link.scopeAlias,
            ),
          );
        const lender = own ?? preferFirst(candidates);
        if (lender === undefined || (!own && tracker === "meituan")) return null;
        const served = {
          ...lender,
          scope: own === undefined ? link.scope : lender.scope,
          writable: own !== undefined,
        };
        const resolved = {
          projectId: lender.project.id,
          tracker: lender.tracker,
          host: lender.host,
          scope: served.scope,
          key: link.key,
          writable: served.writable,
        };
        return { lender, served, resolved };
      };
      if (standalone === null) {
        const found = serve(onTracker);
        if (found === null) {
          return yield* new IssueOperationError({
            operation: "resolveUrl",
            detail: `No project in T3 Code is on ${link.host}. Add any ${link.host} project to read its issues.`,
          });
        }
        return found.resolved;
      }
      // Team keys repeat across workspaces, and each account reaches one: try the accounts in
      // preference order, and keep the one whose canonical issue URL names the link's workspace.
      // The exact team before a fallback, as `serve` and the client resolver pick it.
      const exact = onTracker.filter((project) => project.scope.toLowerCase() === scope);
      const preferred = (projects: ReadonlyArray<SupportedProject>) => [
        ...projects.filter((project) => project.project.id === preferredProjectId),
        ...projects,
      ];
      const ordered = [...preferred(exact), ...preferred(onTracker)];
      const accounts = [...new Set(ordered.map((project) => project.accountId))];
      if (accounts.length === 0) {
        // No project is bound to the tracker: the caller's project, the No project included,
        // reads the link with the environment's credential.
        if (preferredProjectId === undefined) {
          return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
        }
        const { project: served, issue } = yield* readUnboundStandaloneIssue(
          preferredProjectId,
          standalone,
          "resolveUrl",
        );
        return {
          projectId: served.project.id,
          tracker: served.tracker,
          host: served.host,
          scope: served.scope,
          key: link.key,
          writable: served.writable,
          issue: toDetail(served, issue),
        };
      }
      let failure: IssueError | null = null;
      for (const accountId of accounts) {
        const found = serve(onTracker.filter((project) => project.accountId === accountId));
        if (found === null) continue;
        const read = yield* Effect.gen(function* () {
          const project = yield* pinCredential(found.lender, "resolveUrl");
          return yield* project.api
            .getIssue({
              cwd: project.project.workspaceRoot,
              host: project.host,
              scope: link.scope,
              key: link.key,
            })
            .pipe(Effect.mapError(toIssueError("resolveUrl")));
        }).pipe(Effect.result);
        if (read._tag === "Failure") {
          // Another workspace's account not having the key is a miss, not why the link failed.
          if (failure === null || isNotFound(failure)) failure = read.failure;
          continue;
        }
        const canonicalUrl = parseUrl(read.success.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (canonical !== null && canonical.workspace === standalone.link.workspace) {
          return { ...found.resolved, issue: toDetail(found.served, read.success) };
        }
      }
      return yield* (
        failure ??
        new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This issue URL does not belong to the connected workspace.",
        })
      );
    },
  );

  const projectsForScope: IssueService["Service"]["projectsForScope"] = Effect.fn(
    "IssueService.projectsForScope",
  )(function* (input) {
    const host = input.host.trim().toLowerCase();
    const expectedHost =
      input.tracker === "github" ? (normalizeGithubIssueHost(host) ?? host) : host;
    const { supported } = yield* listProjects({
      activeOnly: true,
      excludeProjectIds: input.excludeProjectIds,
      host: expectedHost,
    });
    const scope = input.scope.trim().toLowerCase();
    const sameHost = (candidateHost: string) => {
      const normalized = candidateHost.trim().toLowerCase();
      if (input.tracker !== "github") return normalized === expectedHost;
      return (normalizeGithubIssueHost(normalized) ?? normalized) === expectedHost;
    };
    const matching = supported.filter(
      (project) =>
        project.tracker === input.tracker &&
        project.scope.toLowerCase() === scope &&
        sameHost(project.host),
    );
    const seen = new Set<ProjectId>();
    const ordered: OrchestrationProjectShell[] = [];
    for (const entry of rankScopeProjects(matching)) {
      if (seen.has(entry.project.id)) continue;
      seen.add(entry.project.id);
      ordered.push(entry.project);
    }
    return ordered;
  });

  return IssueService.of({
    list,
    summaries,
    detail: traced("detail", detail),
    linkMetadata: traced("linkMetadata", linkMetadata),
    comments: traced("comments", comments),
    templates: traced("templates", templates),
    candidates: interactive(traced("candidates", candidates)),
    create: interactive(traced("create", create)),
    comment: interactive(traced("comment", comment)),
    update: interactive(traced("update", update)),
    setState: interactive(traced("setState", setState)),
    react: interactive(traced("react", react)),
    projectScope,
    resolveUrl,
    projectsForScope,
  });
});

export const layer = Layer.effect(IssueService, make);
