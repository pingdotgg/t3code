// A project bound to a standalone tracker (Linear) in settings lists it beside its git host's.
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
import {
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
  type IssueTrackerAccountId,
  issueScopeSelected,
  issueScopeWorkspaceSelected,
  SourceControlProviderKind,
  type IssueCandidates,
  type IssueCandidatesInput,
  type IssueCommentInput,
  type IssueCommentsPage,
  type IssueCommentsPageInput,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueDetail,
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
  type IssueTemplateList,
  type IssueTrackerConnection,
  type IssueTrackerProjectBinding,
  type IssueTrackerScope,
  type IssueTrackerSummary,
  issueTrackerBindingScopes,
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
} from "@t3tools/source-control-core/server/IssueTracker";
import { asIssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import { parseUrl } from "@t3tools/shared/url";

import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const DEFAULT_LIST_LIMIT = 50;
const SCOPE_CONCURRENCY = 4;
// Every client polls linked issues; one shared read per window keeps them off the tracker's quota.
const DETAIL_CACHE_TTL = Duration.seconds(30);
const DETAIL_CACHE_CAPACITY = 512;

/** Equal by `key` alone, so the cache can run the read it carries on a miss. */
class DetailRead implements Equal.Equal {
  readonly key: string;
  readonly lookup: Effect.Effect<TrackerIssueDetail, IssueError>;
  constructor(key: string, lookup: Effect.Effect<TrackerIssueDetail, IssueError>) {
    this.key = key;
    this.lookup = lookup;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof DetailRead && that.key === this.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

/** One issue as one tracker account sees it; the host's credential is the server's own. */
function detailCacheKey(project: ProjectTrackerBinding, key: string): string {
  return [project.tracker, project.host, project.accountId ?? "", project.scope, key]
    .map((part) => part.toLowerCase())
    .join(" ");
}

const interactive =
  <I, A>(call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));

const traced =
  <I, A>(operation: string, call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.withSpan(`IssueService.${operation}`));

const trackerDetail = IssueTrackerConnections.trackerDetail;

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
  /** True when planned directly from a connected standalone account rather than a project binding. */
  readonly direct?: boolean | undefined;
  readonly workspace?: string | undefined;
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
    if (link !== null) return { api, tracker: api.kind, link };
  }
  return null;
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

const DIRECT_CURSOR_PREFIX = "v1:";

function isDirectWildcardCursorKey(key: string): boolean {
  return key.endsWith(" *") || key.endsWith("/*");
}

function directScopesDigest(scopes: ReadonlyArray<string>): string {
  const joined = [...new Set(scopes.map((scope) => scope.trim().toLowerCase()))]
    .sort()
    .join("\u0000");
  // Combine two independent hashes plus length so scope-set changes invalidate stale cursors.
  const h1 = (Hash.string(joined) >>> 0).toString(16);
  const h2 = (Hash.string(`${joined.length}:${joined}`) >>> 0).toString(16);
  return `${h1}-${h2}`;
}

function encodeDirectCursor(scopes: ReadonlyArray<string>, cursor: string): string {
  return `${DIRECT_CURSOR_PREFIX}${directScopesDigest(scopes)}:${cursor}`;
}

function decodeDirectCursor(
  raw: string,
  scopes: ReadonlyArray<string>,
): { readonly ok: true; readonly cursor: string } | { readonly ok: false } {
  if (!raw.startsWith(DIRECT_CURSOR_PREFIX)) return { ok: true, cursor: raw };
  const rest = raw.slice(DIRECT_CURSOR_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return { ok: false };
  const digest = rest.slice(0, sep);
  if (digest !== directScopesDigest(scopes)) return { ok: false };
  return { ok: true, cursor: rest.slice(sep + 1) };
}

function isTrackerUnusable(error: IssueTrackerError): boolean {
  return error.reason === "missing-tool" || error.reason === "unauthenticated";
}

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
    readonly detail: (input: IssueDetailInput) => Effect.Effect<IssueDetail, IssueError>;
    readonly linkMetadata: (input: IssueRef) => Effect.Effect<TrackerIssueLink, IssueError>;
    readonly comments: (
      input: IssueCommentsPageInput,
    ) => Effect.Effect<IssueCommentsPage, IssueError>;
    readonly templates: (input: IssueScopeRef) => Effect.Effect<IssueTemplateList, IssueError>;
    readonly candidates: (
      input: IssueCandidatesInput,
    ) => Effect.Effect<IssueCandidates, IssueError>;
    readonly create: (input: IssueCreateInput) => Effect.Effect<IssueCreateResult, IssueError>;
    readonly comment: (input: IssueCommentInput) => Effect.Effect<void, IssueError>;
    readonly update: (input: IssueUpdateInput) => Effect.Effect<void, IssueError>;
    readonly setState: (input: IssueSetStateInput) => Effect.Effect<void, IssueError>;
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
  }
>()("t3/issue/IssueService") {}

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const connections = yield* Effect.serviceOption(IssueTrackerConnections.IssueTrackerConnections);
  const details = yield* Cache.makeWith((read: DetailRead) => read.lookup, {
    capacity: DETAIL_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? DETAIL_CACHE_TTL : Duration.zero),
  });
  /** After a write, the next read must see it. */
  const invalidateDetail = (project: ProjectTrackerBinding, key: string) =>
    Cache.invalidate(details, new DetailRead(detailCacheKey(project, key), Effect.never));

  const resolveStandaloneBindings = Effect.fn("IssueService.resolveStandaloneBindings")(function* (
    binding: IssueTrackerProjectBinding | undefined,
  ) {
    if (binding === undefined) return [];
    const api = yield* registry.get(binding.tracker);
    if (api === null || !isStandaloneIssueTracker(api)) return [];
    const host = api.standalone.host;
    const accountId = binding.accountId ?? null;
    return issueTrackerBindingScopes(binding).map((scope) => ({
      tracker: binding.tracker,
      host,
      scope,
      accountId,
    }));
  });

  /**
   * Where a project's issues live: its bound standalone tracker, its git host's, or both. The
   * tracker bound in Settings leads, as the one the user chose for the project.
   */
  const resolveProjectTracker = (
    project: OrchestrationProjectShell,
    binding: IssueTrackerProjectBinding | undefined,
  ) =>
    (project.repositoryIdentity != null
      ? Effect.succeed(project.repositoryIdentity)
      : repositoryIdentities.resolve(project.workspaceRoot)
    ).pipe(
      Effect.flatMap((repositoryIdentity) =>
        resolveStandaloneBindings(binding).pipe(
          Effect.map((standalone) => [
            ...standalone,
            ...resolveGitHostBindings({ ...project, repositoryIdentity }),
          ]),
        ),
      ),
    );

  const listProjects = (filter: {
    readonly projectId?: IssueListInput["projectId"];
    readonly excludeProjectIds?: IssueListInput["excludeProjectIds"];
    readonly host?: string | undefined;
    /** The link's `host:port`, for a host whose binding keeps its port. */
    readonly authority?: string | undefined;
  }) =>
    (filter.projectId === undefined
      ? projects.listShells()
      : projects.getShell(filter.projectId).pipe(Effect.map(Option.toArray))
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
          if (shells.length === 0) {
            return {
              resolved: [] as Array<
                ReadonlyArray<ProjectTrackerBinding & { project: OrchestrationProjectShell }>
              >,
              shells,
              bound: new Map<ProjectId, IssueTrackerProjectBinding>(),
            };
          }
          // One read per listing, not per project, and never cached so Settings changes apply.
          const bound = yield* bindings.list(filter.projectId).pipe(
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
          const resolved = yield* Effect.forEach(
            shells,
            (project) =>
              resolveProjectTracker(project, bound.get(project.id)).pipe(
                Effect.map((candidates) =>
                  candidates.map((candidate) => ({ project, ...candidate })),
                ),
              ),
            { concurrency: SCOPE_CONCURRENCY },
          );
          return { resolved, shells, bound };
        }),
      ),
      Effect.flatMap(
        Effect.fnUntraced(function* ({ resolved, shells, bound }) {
          const host = filter.host?.trim().toLowerCase();
          const supported: SupportedProject[] = [];
          const unimplemented = new Map<
            string,
            { tracker: IssueTrackerKind; projectIds: Set<ProjectId> }
          >();
          for (const candidate of resolved.flat()) {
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
          return { supported, unimplemented, shells, bound };
        }),
      ),
    );

  /**
   * A project with no binding for a standalone tracker, the No project included, serves its
   * references with the environment's credential. The tracker decides what the account may change.
   */
  const requireStandaloneProject = (
    ref: IssueScopeRef,
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null = null,
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> => {
    const host = ref.host?.trim().toLowerCase();
    if (host !== undefined && host !== api.standalone.host) {
      return Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" }));
    }
    return projects.getShell(ref.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause,
          }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" })),
          onSome: (project) =>
            Effect.succeed({
              project,
              api: asIssueTrackerAccount(api, accountId),
              accountId,
              tracker: ref.tracker,
              host: api.standalone.host,
              scope: ref.scope.trim(),
              writable: true,
            }),
        }),
      ),
    );
  };

  /**
   * The project whose checkout and credentials serve a reference, and whether the reference is
   * one of the project's own scopes. A reference naming another scope on the same tracker and
   * host is served by the project but marked read-only. A project with two trackers serves the
   * one the reference names, and one with no binding for a standalone tracker still serves it.
   */
  const requireProject = Effect.fn("IssueService.requireProject")(function* (
    ref: IssueScopeRef,
  ): Effect.fn.Return<SupportedProject & { readonly writable: boolean }, IssueError> {
    const api = yield* registry.get(ref.tracker);
    if (ref.accountId !== undefined && api !== null && isStandaloneIssueTracker(api)) {
      return yield* requireStandaloneProject(ref, api, ref.accountId);
    }
    const { supported } = yield* listProjects({ projectId: ref.projectId });
    const host = ref.host?.trim().toLowerCase();
    const onTracker = supported.filter((candidate) => candidate.tracker === ref.tracker);
    if (onTracker.length === 0 && api !== null && isStandaloneIssueTracker(api)) {
      return yield* requireStandaloneProject(ref, api);
    }
    const onHost = onTracker.filter((candidate) => host === undefined || candidate.host === host);
    const scope = ref.scope.trim();
    const own = onHost.find((candidate) => candidate.scope.toLowerCase() === scope.toLowerCase());
    const served = own ?? onHost[0];
    if (served === undefined) {
      return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    }
    return { ...served, scope, writable: own !== undefined };
  });

  const requireWritable = (ref: IssueScopeRef, operation: string) =>
    requireProject(ref).pipe(
      Effect.filterOrFail(
        (project) => project.writable,
        () => readOnly(operation),
      ),
    );

  const list: IssueService["Service"]["list"] = Effect.fn("IssueService.list")(function* (input) {
    // Trackers name every host so a client narrowed to one can switch to another; only the
    // narrowed host's scopes are read.
    const {
      supported: projectSupported,
      unimplemented,
      shells,
      bound,
    } = yield* listProjects({
      projectId: input.projectId,
      excludeProjectIds: input.excludeProjectIds,
    });
    const host = input.host?.trim().toLowerCase();
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    const standaloneApis = yield* registry.standalone;
    const isStandaloneProject = (project: SupportedProject) =>
      standaloneApis.some((api) => api.kind === project.tracker) ||
      isStandaloneIssueTracker(project.api);
    const continuing = input.cursors;
    // Picked scopes, `KEY` or `KEY@workspace`; see `issueScopeSelection`.
    const requestedScopes =
      input.scopes && input.scopes.length > 0
        ? input.scopes.map((scope) => scope.trim()).filter((scope) => scope.length > 0)
        : null;
    const accountKey = (tracker: IssueTrackerKind, accountId: IssueTrackerAccountId | null) =>
      `${tracker}\u0000${accountId ?? ""}`;
    /** The workspace each connected account reaches, so a bound scope matches `KEY@workspace`. */
    const workspaceByAccount = new Map<string, string | undefined>();
    /**
     * Hosts a scope selection is aimed at, identified by a workspace or a matching scope.
     * Their reads keep only the picked scopes; another tracker's reads stay whole.
     */
    const targetedHosts = new Set<string>();
    const addBoundTargets = () => {
      if (requestedScopes === null) return;
      for (const project of projectSupported) {
        if (
          isStandaloneProject(project) &&
          issueScopeSelected(
            requestedScopes,
            project.scope,
            workspaceByAccount.get(accountKey(project.tracker, project.accountId)),
          )
        ) {
          targetedHosts.add(project.host.toLowerCase());
        }
      }
    };
    const coveredScopeKey = (
      tracker: IssueTrackerKind,
      accountId: IssueTrackerAccountId | null,
      scope: string,
    ) => `${tracker}\u0000${accountId ?? ""}\u0000${scope.toLowerCase()}`;

    interface DirectStandaloneRead {
      readonly conn: IssueTrackerConnection;
      readonly accountId: IssueTrackerAccountId | null;
      readonly api: IssueTrackerApi;
      readonly defaultProject: OrchestrationProjectShell;
      readonly boundProjectByScope: ReadonlyMap<string, OrchestrationProjectShell>;
      readonly activeScopes: ReadonlyArray<IssueTrackerScope>;
    }

    const coveredDirectScopes = new Set<string>();
    const directReads: DirectStandaloneRead[] = [];
    const directTrackers = new Map<
      string,
      {
        tracker: IssueTrackerKind;
        host: string;
        capabilities: IssueTrackerApi["capabilities"];
        scopeNoun: string;
        workspace?: string | undefined;
        availableScopes: IssueTrackerScope[];
        seenScopeKeys: Set<string>;
        activeScopeCount: number;
        configured: boolean;
        detail: string | null;
      }
    >();
    const viewers = new Map<string, string>();
    const trackers = new Map<string, IssueTrackerSummary>();
    const entries: IssueListEntry[] = [];
    const errors: IssueListProjectError[] = [];
    const nextCursors: Record<string, string> = {};

    const standaloneHosts = new Set<string>();
    for (const project of projectSupported) {
      if (isStandaloneProject(project)) {
        standaloneHosts.add(project.host.toLowerCase());
      }
    }

    // Connected standalone trackers (Jira, Linear) can be browsed straight from the Issues page
    // without linking each T3 project in Settings. Single-project queries keep project bindings only.
    if (input.projectId === undefined && Option.isSome(connections)) {
      const discovery = yield* connections.value
        .listCached({ refresh: input.refresh })
        .pipe(Effect.result);
      const connectionList = discovery._tag === "Success" ? discovery.success : null;
      const shellById = new Map(shells.map((shell) => [shell.id, shell] as const));
      const defaultProject = shells.find((shell) => !bound.has(shell.id)) ?? shells[0];

      if (discovery._tag === "Failure" && continuing !== undefined) {
        const directCursorEntries = Object.entries(continuing).filter(([key]) =>
          isDirectWildcardCursorKey(key),
        );
        if (directCursorEntries.length > 0 && defaultProject !== undefined) {
          const seenHosts = new Set<string>();
          for (const [key, value] of directCursorEntries) {
            nextCursors[key] = value;
            const cursorHost = key.split(" ")[0] ?? "";
            if (!cursorHost || seenHosts.has(cursorHost.toLowerCase())) continue;
            seenHosts.add(cursorHost.toLowerCase());
            const matchingApi = standaloneApis.find(
              (api) => api.standalone.host.toLowerCase() === cursorHost.toLowerCase(),
            );
            errors.push({
              projectId: defaultProject.id,
              projectTitle: cursorHost,
              message: "Could not refresh connected issue tracker accounts. Retry to load more.",
              ...(matchingApi
                ? { tracker: matchingApi.kind, host: matchingApi.standalone.host }
                : {}),
            });
          }
        }
      }

      if (
        discovery._tag === "Failure" &&
        continuing === undefined &&
        defaultProject !== undefined
      ) {
        // Without the account list nothing says which projects to browse. Say so on each tracker
        // that could have accounts, rather than answering as if none were connected.
        const message = "Could not load connected issue tracker accounts. Refresh to try again.";
        for (const api of standaloneApis) {
          const trackerHost = api.standalone.host.toLowerCase();
          if (host !== undefined && host !== trackerHost) continue;
          directTrackers.set(trackerHost, {
            tracker: api.kind,
            host: api.standalone.host,
            capabilities: api.capabilities,
            scopeNoun: api.standalone.scopeNoun,
            availableScopes: [],
            seenScopeKeys: new Set(),
            activeScopeCount: 0,
            configured: false,
            detail: message,
          });
          // A tracker still read through bindings shows as readable, so its detail is hidden.
          if (projectSupported.some((project) => project.host.toLowerCase() === trackerHost)) {
            errors.push({
              projectId: defaultProject.id,
              projectTitle: api.standalone.displayName,
              message,
              tracker: api.kind,
              host: api.standalone.host,
            });
          }
        }
      }

      const accounts = [...(connectionList?.trackers ?? []), ...(connectionList?.accounts ?? [])];
      const readableHosts = new Set(projectSupported.map((project) => project.host.toLowerCase()));
      for (const conn of accounts) {
        if (!conn.connected) continue;
        const connHost = conn.host.toLowerCase();
        standaloneHosts.add(connHost);
        if (conn.account !== null) readableHosts.add(connHost);
        workspaceByAccount.set(accountKey(conn.tracker, conn.accountId ?? null), conn.workspace);
        if (
          requestedScopes !== null &&
          (issueScopeWorkspaceSelected(requestedScopes, conn.workspace) ||
            conn.scopes.some((scope) =>
              issueScopeSelected(requestedScopes, scope.key, conn.workspace),
            ))
        ) {
          targetedHosts.add(connHost);
        }
      }
      addBoundTargets();

      const accountNumbers = new Map<string, number>();
      for (const conn of accounts) {
        const connHost = conn.host.toLowerCase();
        const accountNumber = (accountNumbers.get(connHost) ?? 0) + 1;
        accountNumbers.set(connHost, accountNumber);
        if (!conn.connected) continue;
        const api = standaloneApis.find((tracker) => tracker.kind === conn.tracker);
        if (api === undefined) continue;
        const accountId = conn.accountId ?? null;
        const healthy = conn.account !== null;
        const cursorKey = accountId === null ? `${conn.host} *` : `${conn.host} ${accountId}/*`;
        const cursor = continuing?.[cursorKey];
        // A readable sibling or bound project makes the tracker summary hide this failure.
        const reportOnFirstPage =
          continuing === undefined &&
          (host === undefined || host === connHost) &&
          readableHosts.has(connHost);
        if (!healthy && (cursor !== undefined || reportOnFirstPage)) {
          if (cursor !== undefined) nextCursors[cursorKey] = cursor;
          if (defaultProject !== undefined) {
            errors.push({
              projectId: defaultProject.id,
              projectTitle: `${conn.displayName} account ${accountNumber}`,
              message:
                conn.detail ??
                (cursor === undefined
                  ? "Could not load this issue tracker account. Refresh to try again."
                  : "Could not refresh connected issue tracker account. Retry to load more."),
              tracker: conn.tracker,
              host: conn.host,
            });
          }
        }

        const boundProjectByScope = new Map<string, OrchestrationProjectShell>();
        const hiddenBoundScopes = new Set<string>();
        for (const [projectId, binding] of bound) {
          if (binding.tracker !== conn.tracker || (binding.accountId ?? null) !== accountId) {
            continue;
          }
          const shell = shellById.get(projectId);
          for (const scope of issueTrackerBindingScopes(binding)) {
            const normalized = scope.toLowerCase();
            if (shell !== undefined) {
              if (!boundProjectByScope.has(normalized)) {
                boundProjectByScope.set(normalized, shell);
              }
            } else if (input.excludeProjectIds?.includes(projectId)) {
              // A deleted project's binding outlives it; only an excluded project hides its scopes.
              hiddenBoundScopes.add(normalized);
            }
          }
        }
        // Preserve hidden-project exclusions for scopes owned only by hidden projects.
        const eligibleScopes = conn.scopes.filter((scope) => {
          const normalized = scope.key.toLowerCase();
          return boundProjectByScope.has(normalized) || !hiddenBoundScopes.has(normalized);
        });

        const activeScopes = (() => {
          if (requestedScopes === null) return eligibleScopes;
          const matching = eligibleScopes.filter((scope) =>
            issueScopeSelected(requestedScopes, scope.key, conn.workspace),
          );
          if (host === connHost || targetedHosts.has(connHost) || standaloneHosts.size === 1) {
            return matching;
          }
          return eligibleScopes;
        })();

        const existing = directTrackers.get(connHost);
        const summary =
          existing ??
          (() => {
            const created = {
              tracker: conn.tracker,
              host: conn.host,
              capabilities: api.capabilities,
              scopeNoun: api.standalone.scopeNoun,
              workspace: conn.workspace,
              availableScopes: [] as IssueTrackerScope[],
              seenScopeKeys: new Set<string>(),
              activeScopeCount: 0,
              configured: false,
              detail: null as string | null,
            };
            directTrackers.set(connHost, created);
            return created;
          })();
        if (summary.workspace === undefined && conn.workspace !== undefined) {
          summary.workspace = conn.workspace;
        }
        for (const scope of eligibleScopes) {
          const dedupKey = `${(conn.workspace ?? accountId ?? "").toLowerCase()}\u0000${scope.key.toLowerCase()}`;
          if (summary.seenScopeKeys.has(dedupKey)) continue;
          summary.seenScopeKeys.add(dedupKey);
          summary.availableScopes.push({
            ...scope,
            ...(conn.workspace === undefined ? {} : { workspace: conn.workspace }),
          });
        }
        if (healthy) {
          summary.configured = true;
          summary.detail = null;
          summary.activeScopeCount += activeScopes.length;
        } else if (!summary.configured && summary.detail === null && conn.detail !== null) {
          summary.detail = conn.detail;
        }

        if (healthy && defaultProject !== undefined && (host === undefined || host === connHost)) {
          // Suppress bound reads only for scopes discovered on this account; keep any bound scope
          // missing from discovery (e.g. an empty scope list) flowing through the bound read path.
          for (const scope of eligibleScopes) {
            coveredDirectScopes.add(coveredScopeKey(conn.tracker, accountId, scope.key));
          }
          if (activeScopes.length === 0 && continuing?.[cursorKey] !== undefined) {
            // The account no longer has a picked or reachable scope the cursor was paging; say so
            // rather than ending the list as if it were exhausted.
            errors.push({
              projectId: defaultProject.id,
              projectTitle: conn.displayName,
              message: "Available projects changed; refresh the list to load more.",
              tracker: conn.tracker,
              host: conn.host,
            });
          }
          if (activeScopes.length > 0) {
            directReads.push({
              conn,
              accountId,
              api: asIssueTrackerAccount(api, accountId),
              defaultProject,
              boundProjectByScope,
              activeScopes,
            });
          }
        }
      }
    }

    // Without discovery the bound scopes alone say which hosts a selection is aimed at.
    addBoundTargets();

    const supported = projectSupported.filter((project) => {
      if (
        coveredDirectScopes.has(
          coveredScopeKey(project.tracker, project.accountId, project.scope),
        ) &&
        // A page that started on the bound read carries on there, even once discovery covers it:
        // the account's direct read only continues from its own wildcard cursor.
        continuing?.[listCursorKey(project)] === undefined
      ) {
        return false;
      }
      if (
        requestedScopes !== null &&
        isStandaloneProject(project) &&
        (input.projectId !== undefined ||
          host === project.host.toLowerCase() ||
          standaloneHosts.size <= 1 ||
          targetedHosts.has(project.host.toLowerCase())) &&
        !issueScopeSelected(
          requestedScopes,
          project.scope,
          workspaceByAccount.get(accountKey(project.tracker, project.accountId)),
        )
      ) {
        return false;
      }
      return true;
    });

    // Worktrees of one repository are separate projects, and every repository of an Azure
    // DevOps project shares its work items; read each scope once.
    const scopes = new Map<string, SupportedProject>();
    for (const project of supported) {
      if (host !== undefined && project.host !== host) continue;
      const key = listCursorKey(project);
      if (!scopes.has(key)) scopes.set(key, project);
    }
    const multiScopeReads: DirectStandaloneRead[] = [];
    for (const read of directReads) {
      if (read.api.listIssuesInScopes !== undefined) {
        multiScopeReads.push(read);
        continue;
      }
      for (const scope of read.activeScopes) {
        const owner = read.boundProjectByScope.get(scope.key.toLowerCase()) ?? read.defaultProject;
        const candidate: SupportedProject = {
          project: owner,
          tracker: read.conn.tracker,
          host: read.conn.host,
          scope: scope.key,
          accountId: read.accountId,
          api: read.api,
          direct: true,
          ...(read.conn.workspace === undefined ? {} : { workspace: read.conn.workspace }),
        };
        const key = listCursorKey(candidate);
        if (!scopes.has(key)) scopes.set(key, candidate);
      }
    }

    const involvement = input.involvement ?? "all";
    const sort = input.sort ?? "updated";
    // Only a narrowed listing compares against the signed-in account; `all` never reads it.
    const viewerRequests = new Map<string, Effect.Effect<string, IssueTrackerError>>();
    const registerViewer = (target: {
      readonly host: string;
      readonly accountId: IssueTrackerAccountId | null;
      readonly workspaceRoot: string;
      readonly api: IssueTrackerApi;
    }) => {
      const key = viewerKey({
        tracker: target.api.kind,
        host: target.host,
        scope: "",
        accountId: target.accountId,
      });
      if (viewerRequests.has(key)) return Effect.void;
      return Effect.cached(
        target.api
          .getViewer({ cwd: target.workspaceRoot, host: target.host })
          .pipe(Effect.tap((viewer) => Effect.sync(() => viewers.set(key, viewer)))),
      ).pipe(
        Effect.tap((request) =>
          Effect.sync(() => {
            viewerRequests.set(key, request);
          }),
        ),
        Effect.asVoid,
      );
    };
    if (involvement !== "all") {
      for (const project of scopes.values()) {
        yield* registerViewer({
          host: project.host,
          accountId: project.accountId,
          workspaceRoot: project.project.workspaceRoot,
          api: project.api,
        });
      }
      for (const read of multiScopeReads) {
        yield* registerViewer({
          host: read.conn.host,
          accountId: read.accountId,
          workspaceRoot: read.defaultProject.workspaceRoot,
          api: read.api,
        });
      }
    }

    // Every project counts once, including worktrees of a scope read once below and forks.
    const counted = new Set<string>();
    for (const project of supported) {
      const countKey = `${project.host} ${project.project.id}`;
      if (counted.has(countKey)) continue;
      counted.add(countKey);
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
    for (const summary of directTrackers.values()) {
      const existing = trackers.get(summary.host);
      trackers.set(summary.host, {
        tracker: summary.tracker,
        host: summary.host,
        projectCount: Math.max(1, summary.activeScopeCount || existing?.projectCount || 1),
        capabilities: summary.capabilities,
        configured: summary.configured || (existing?.configured ?? false),
        detail: summary.configured ? null : (summary.detail ?? existing?.detail ?? null),
        ...(summary.availableScopes.length > 0 ? { availableScopes: summary.availableScopes } : {}),
        scopeNoun: summary.scopeNoun,
        ...(summary.workspace === undefined ? {} : { workspace: summary.workspace }),
      });
    }
    // Accounts of one tracker share its host: the host is unusable only when every account read
    // failed for want of a tool or credential. Otherwise a failure stays its projects' error.
    const hostAccounts = new Map<string, Set<string>>();
    for (const project of scopes.values()) {
      const accounts = hostAccounts.get(project.host) ?? new Set();
      hostAccounts.set(project.host, accounts.add(viewerKey(project)));
    }
    for (const read of multiScopeReads) {
      const accounts = hostAccounts.get(read.conn.host) ?? new Set();
      hostAccounts.set(
        read.conn.host,
        accounts.add(
          viewerKey({
            tracker: read.conn.tracker,
            host: read.conn.host,
            scope: "",
            accountId: read.accountId,
          }),
        ),
      );
    }
    const unusable = new Map<string, string>();
    const usable = new Set<string>();
    const recordFailure = (
      target: Pick<ProjectTrackerBinding, "tracker" | "host" | "scope" | "accountId">,
      failure: IssueTrackerError,
    ) => {
      if (isTrackerUnusable(failure)) unusable.set(viewerKey(target), trackerDetail(failure));
      else usable.add(target.host);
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
              ...(project.direct ? { tracker: project.tracker, host: project.host } : {}),
            });
            return;
          }
          usable.add(project.host);
          for (const item of page.success.items) {
            entries.push({
              ...item,
              tracker: project.tracker,
              host: project.host,
              ...(project.direct || project.accountId !== null
                ? { accountId: project.accountId }
                : {}),
              ...(project.workspace === undefined ? {} : { workspace: project.workspace }),
              scope: project.scope,
              projectId: project.project.id,
              projectTitle: project.project.title,
            });
          }
          if (page.success.nextCursor !== null) nextCursors[key] = page.success.nextCursor;
        }),
      { concurrency: SCOPE_CONCURRENCY, discard: true },
    );

    const directFilterScopes: IssueScopeRef[] = [];
    yield* Effect.forEach(
      multiScopeReads,
      (read) =>
        Effect.gen(function* () {
          const key =
            read.accountId === null
              ? `${read.conn.host} *`
              : `${read.conn.host} ${read.accountId}/*`;
          if (continuing !== undefined && continuing[key] === undefined) return;
          const activeScopeKeys = read.activeScopes.map((scope) => scope.key);
          const rawCursor = continuing?.[key];
          let providerCursor: string | undefined;
          if (rawCursor !== undefined) {
            const decoded = decodeDirectCursor(rawCursor, activeScopeKeys);
            if (!decoded.ok) {
              errors.push({
                projectId: read.defaultProject.id,
                projectTitle: read.conn.displayName,
                message: "Available projects changed; refresh the list to load more.",
                tracker: read.conn.tracker,
                host: read.conn.host,
              });
              return;
            }
            providerCursor = decoded.cursor;
          }
          const target = {
            tracker: read.conn.tracker,
            host: read.conn.host,
            scope: "*",
            accountId: read.accountId,
          };
          const filter: Effect.Effect<IssueInvolvementFilter, IssueTrackerError> =
            involvement === "all"
              ? Effect.succeed({ involvement })
              : viewerRequests
                  .get(viewerKey(target))!
                  .pipe(Effect.map((viewer) => ({ involvement, viewer })));
          const page = yield* filter.pipe(
            Effect.flatMap((filter) =>
              read.api.listIssuesInScopes!({
                ...filter,
                cwd: read.defaultProject.workspaceRoot,
                host: read.conn.host,
                scopes: activeScopeKeys,
                state: input.state,
                limit,
                query: input.query,
                labels: input.labels,
                assignee: input.assignee,
                sort,
                cursor: providerCursor,
                refresh: input.refresh,
              }),
            ),
            Effect.result,
          );
          if (page._tag === "Failure") {
            if (rawCursor !== undefined) nextCursors[key] = rawCursor;
            recordFailure(target, page.failure);
            errors.push({
              projectId: read.defaultProject.id,
              projectTitle: read.conn.displayName,
              message: trackerDetail(page.failure),
              tracker: read.conn.tracker,
              host: read.conn.host,
            });
            return;
          }
          usable.add(read.conn.host);
          for (const item of page.success.items) {
            const scope = item.scope || read.activeScopes[0]?.key || "";
            if (!scope) continue;
            const owner = read.boundProjectByScope.get(scope.toLowerCase()) ?? read.defaultProject;
            entries.push({
              ...item,
              tracker: read.conn.tracker,
              host: read.conn.host,
              accountId: read.accountId,
              ...(read.conn.workspace === undefined ? {} : { workspace: read.conn.workspace }),
              scope,
              projectId: owner.id,
              projectTitle: owner.title,
            });
          }
          if (page.success.nextCursor !== null) {
            nextCursors[key] = encodeDirectCursor(activeScopeKeys, page.success.nextCursor);
          }
          for (const scope of activeScopeKeys) {
            const owner = read.boundProjectByScope.get(scope.toLowerCase()) ?? read.defaultProject;
            directFilterScopes.push({
              projectId: owner.id,
              tracker: read.conn.tracker,
              host: read.conn.host,
              accountId: read.accountId,
              scope,
            });
          }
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
      scopes: [
        ...[...scopes.values()].map((project) => ({
          projectId: project.project.id,
          tracker: project.tracker,
          host: project.host,
          ...(project.direct || project.accountId !== null ? { accountId: project.accountId } : {}),
          scope: project.scope,
        })),
        ...directFilterScopes,
      ],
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

  const detail: IssueService["Service"]["detail"] = (input) =>
    requireProject(input).pipe(
      Effect.tap((project) =>
        input.refresh === true ? invalidateDetail(project, input.key) : Effect.void,
      ),
      Effect.flatMap((project) =>
        Cache.get(
          details,
          new DetailRead(
            detailCacheKey(project, input.key),
            project.api
              .getIssue({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
              })
              .pipe(Effect.mapError(toIssueError("detail"))),
          ),
        ).pipe(Effect.map((issue) => toDetail(project, issue))),
      ),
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
    requireProject(input).pipe(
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
                ...(input.query?.trim() ? { query: input.query.trim() } : {}),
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
        if (input.audience === "internal" && project.api.capabilities.internalComments !== true) {
          return Effect.fail(unsupported("comment", "internal notes"));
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
                audience: input.audience,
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
    const prefix = select?.key?.toLowerCase();
    const own =
      named === undefined
        ? (supported.find((candidate) => prefix?.startsWith(`${candidate.scope.toLowerCase()}-`)) ??
          supported[0])
        : supported.find((candidate) => candidate.scope.toLowerCase() === named);
    if (own === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${select?.scope?.trim()}. Use one of: ${[...new Set(supported.map((candidate) => candidate.scope))].join(", ")}.`,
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
      const onTracker = onAuthority.length > 0 ? onAuthority : onHost;
      const preferFirst = (projects: ReadonlyArray<SupportedProject>) =>
        projects.find((project) => project.project.id === preferredProjectId) ?? projects[0];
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
        if (lender === undefined) return null;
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
        const served = yield* requireStandaloneProject(
          { projectId: preferredProjectId, tracker, scope: link.scope },
          standalone.api,
        );
        const issue = yield* served.api
          .getIssue({
            cwd: served.project.workspaceRoot,
            host: served.host,
            scope: link.scope,
            key: link.key,
          })
          .pipe(Effect.mapError(toIssueError("resolveUrl")));
        const canonicalUrl = parseUrl(issue.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (canonical === null || canonical.workspace !== standalone.link.workspace) {
          return yield* new IssueOperationError({
            operation: "resolveUrl",
            reason: "not-found",
            detail: "This issue URL does not belong to the connected workspace.",
          });
        }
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
        const read = yield* found.lender.api
          .getIssue({
            cwd: found.lender.project.workspaceRoot,
            host: found.lender.host,
            scope: link.scope,
            key: link.key,
          })
          .pipe(Effect.mapError(toIssueError("resolveUrl")), Effect.result);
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

  return IssueService.of({
    list,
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
  });
});

export const layer = Layer.effect(IssueService, make);
