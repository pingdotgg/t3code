// A project bound to a standalone tracker (Linear) in settings lists it beside its git host's.
// References outside the project's own repositories (upstream and fork) may be read on the host,
// but every write must pass through requireWritable.
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
  issueTrackerBindingScopes,
  type IssueTrackerAccountId,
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
  type IssueSummariesInput,
  type IssueSummary,
  type IssueTemplateList,
  type IssueTrackerSummary,
  type IssueTrackerProjectBinding,
  type IssueUpdateInput,
} from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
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
import {
  type ListSlice,
  mergeListSlices,
  parseResumePoint,
} from "../sourceControl/mergedListPage.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const DEFAULT_LIST_LIMIT = 50;
const SCOPE_CONCURRENCY = 4;
// Every client polls linked issues; one shared read per window keeps them off the tracker's quota.
const DETAIL_CACHE_TTL = Duration.seconds(30);
const DETAIL_CACHE_CAPACITY = 512;
// Past the shared read, an issue opened again shows its last answer while the tracker is asked.
const HELD_DETAIL_WINDOW_MS = Duration.toMillis(Duration.minutes(10));

type DetailLookup = Effect.Effect<
  {
    readonly issue: TrackerIssueDetail;
    readonly readerChanged: boolean;
    readonly step: number;
  },
  IssueError
>;

/** Equal by `subject` and `variant`, so the cache can run the read it carries on a miss. */
class DetailRead implements Equal.Equal {
  readonly subject: string;
  readonly variant: string;
  readonly lookup: DetailLookup;
  constructor(subject: string, variant: string, lookup: DetailLookup) {
    this.subject = subject;
    this.variant = variant;
    this.lookup = lookup;
  }
  [Equal.symbol](that: unknown): boolean {
    return (
      that instanceof DetailRead && that.subject === this.subject && that.variant === this.variant
    );
  }
  [Hash.symbol](): number {
    return Hash.string(`${this.subject}\n${this.variant}`);
  }
}

/** One issue as one tracker account names it. The credential that reads it is the variant's. */
function subjectOf(project: ProjectTrackerBinding, key: string): string {
  return [project.tracker, project.requestHost, project.accountId ?? "", project.scope, key]
    .join(" ")
    .toLowerCase();
}

/** Null when the credential is unknown, so nothing read then is held for anyone. */
const readerOf = (project: SupportedProject) =>
  (
    project.api.credentialScope?.({
      cwd: project.project.workspaceRoot,
      host: project.requestHost,
      scope: project.scope,
    }) ?? Effect.succeed(null)
  ).pipe(Effect.orElseSucceed(() => null));

const changedAt = (issue: { readonly updatedAt: string }) => Date.parse(issue.updatedAt);

interface HeldIssue {
  /** The newest `updatedAt` known, in ms: an older answer never becomes the copy. */
  readonly notBefore: number;
  /** The step of the last write or failed read: a read that began before it never becomes the copy. */
  readonly endedAt: number;
  readonly copy: {
    readonly reader: string;
    readonly at: number;
    readonly issue: TrackerIssueDetail;
  } | null;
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
  /** The host[:port] sent to the tracker driver; differs from `host` when an HTTP remote names a port. */
  readonly requestHost: string;
  readonly scope: string;
  /** The standalone tracker account the scope is read with; null for git hosts and first accounts. */
  readonly accountId: IssueTrackerAccountId | null;
}

/** A project the registry has a tracker for, ready to serve reads and writes. */
interface SupportedProject extends ProjectTrackerBinding {
  readonly project: OrchestrationProjectShell;
  readonly api: IssueTrackerApi;
}

/** An HTTP remote or web URL names its server's web host, port included. */
function httpRemoteHost(value: string | undefined): string | null {
  const url = value === undefined ? null : parseUrl(value);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:")
    ? url.host.toLowerCase()
    : null;
}

/**
 * The git-host path of resolution: the tracker is the host's own, named like the remote's
 * provider kind. A fork reads its upstream and its own repository.
 */
function resolveGitHostBindings(
  project: OrchestrationProjectShell,
): ReadonlyArray<ProjectTrackerBinding> {
  const remoteHost =
    httpRemoteHost(project.repositoryIdentity?.webUrl) ??
    httpRemoteHost(project.repositoryIdentity?.locator.remoteUrl);
  return sourceControlDefinitions.issueBindings(project.repositoryIdentity).map((binding) => ({
    ...binding,
    requestHost:
      remoteHost !== null && remoteHost.startsWith(`${binding.host}:`) ? remoteHost : binding.host,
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

function bindingQualifier(project: ProjectTrackerBinding): ReadonlyArray<string> {
  return [
    ...(project.requestHost === project.host ? [] : [project.requestHost]),
    ...(project.accountId === null ? [] : [project.accountId]),
  ];
}

/** Lower case, so a scope keeps its cursor whichever project's spelling is read. Clients group by the leading host. */
function listCursorKey(project: ProjectTrackerBinding): string {
  return `${project.host} ${[...bindingQualifier(project), project.scope.toLowerCase()].join("/")}`;
}

function viewerKey(project: ProjectTrackerBinding): string {
  const qualifier = bindingQualifier(project).join("/");
  return qualifier.length === 0 ? project.host : `${project.host} ${qualifier}`;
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

/** A key naming its team or project, like ENG-7; git hosts number their issues. */
const PREFIXED_KEY = /^[a-z][a-z0-9_]*-\d+$/i;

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
    readonly list: (
      input: IssueListInput & {
        /** Holds the merged list to `limit`, which otherwise bounds each scope. */
        readonly cutToLimit?: boolean;
      },
    ) => Effect.Effect<
      IssueListResult & {
        /** Scopes with more rows that `nextCursors` cannot reach. */
        readonly ended?: ReadonlyArray<{
          readonly projectId: ProjectId;
          readonly host: string;
          readonly scope: string;
        }>;
      },
      IssueError
    >;
    readonly summaries: (
      input: IssueSummariesInput,
    ) => Effect.Effect<ReadonlyArray<IssueSummary>, IssueError>;
    /** A `brief` detail may lack reactions, events and permissions, for a faster answer. */
    readonly detail: (
      input: IssueDetailInput & { readonly brief?: boolean },
    ) => Effect.Effect<IssueDetail, IssueError>;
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
  const details = yield* Cache.makeWith((read: DetailRead) => read.lookup, {
    capacity: DETAIL_CACHE_CAPACITY,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && !exit.value.readerChanged ? DETAIL_CACHE_TTL : Duration.zero,
  });
  const held = new Map<string, HeldIssue>();
  // Orders reads against writes and failures, which can share a clock millisecond.
  let steps = 0;
  const hold = (subject: string, entry: HeldIssue) => {
    held.delete(subject);
    held.set(subject, entry);
    const [oldest] = held.keys();
    if (held.size > DETAIL_CACHE_CAPACITY && oldest !== undefined) held.delete(oldest);
  };
  const endHeldBefore = (subject: string, notBefore: number) => {
    const entry = held.get(subject);
    if (entry === undefined || notBefore <= entry.notBefore) return;
    const { copy } = entry;
    const current = copy !== null && changedAt(copy.issue) >= notBefore;
    held.set(subject, { ...entry, notBefore, copy: current ? copy : null });
  };
  const endCopy = (subject: string) => {
    const entry = held.get(subject);
    if (entry !== undefined) held.set(subject, { ...entry, endedAt: ++steps, copy: null });
  };
  const endHeld = (subject: string) => {
    const copy = held.get(subject)?.copy;
    if (copy) endHeldBefore(subject, changedAt(copy.issue) + 1);
    endCopy(subject);
  };
  const endingHeld = <A extends TrackerIssueDetail | TrackerIssueLink>(
    project: ProjectTrackerBinding,
    key: string,
    read: Effect.Effect<A, IssueTrackerError>,
  ) => {
    const subject = subjectOf(project, key);
    return read.pipe(
      Effect.tap((issue) =>
        Effect.sync(() => {
          if ("updatedAt" in issue) endHeldBefore(subject, changedAt(issue));
        }),
      ),
      Effect.tapError(() => Effect.sync(() => endCopy(subject))),
    );
  };
  /** After a write, the next read must see it. */
  const forgetIssue = Effect.fnUntraced(function* (project: ProjectTrackerBinding, key: string) {
    const subject = subjectOf(project, key);
    for (const read of yield* Cache.keys(details)) {
      if (read.subject === subject) yield* Cache.invalidate(details, read);
    }
    endHeld(subject);
  });
  const endOutdated = (
    project: ProjectTrackerBinding,
    items: ReadonlyArray<Pick<IssueSummary, "key" | "updatedAt">>,
  ) => {
    for (const item of items) endHeldBefore(subjectOf(project, item.key), changedAt(item));
  };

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
      requestHost: host,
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
      : repositoryIdentities.resolve(project.workspaceRoot).pipe(Effect.orElseSucceed(() => null))
    ).pipe(
      Effect.zipWith(resolveStandaloneBindings(binding), (repositoryIdentity, standalone) => [
        ...standalone,
        ...resolveGitHostBindings({ ...project, repositoryIdentity }),
      ]),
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
          if (shells.length === 0) return [];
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
          return yield* Effect.forEach(
            shells,
            (project) =>
              resolveProjectTracker(project, bound.get(project.id)).pipe(
                Effect.map((candidates) =>
                  candidates.map((candidate) => ({ project, ...candidate })),
                ),
              ),
            { concurrency: SCOPE_CONCURRENCY },
          );
        }),
      ),
      Effect.flatMap(
        Effect.fnUntraced(function* (bound) {
          const host = filter.host?.trim().toLowerCase();
          const supported: SupportedProject[] = [];
          const unimplemented = new Map<
            string,
            { tracker: IssueTrackerKind; projectIds: Set<ProjectId> }
          >();
          for (const candidate of bound.flat()) {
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
          return { supported, unimplemented };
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
              api,
              // No binding names an account, so the tracker's first one serves.
              accountId: null,
              tracker: ref.tracker,
              host: api.standalone.host,
              requestHost: api.standalone.host,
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
  const requireProject = (
    ref: IssueScopeRef,
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> =>
    listProjects({ projectId: ref.projectId }).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* ({ supported }) {
          const host = ref.host?.trim().toLowerCase();
          const onTracker = supported.filter((candidate) => candidate.tracker === ref.tracker);
          const api = yield* registry.get(ref.tracker);
          if (onTracker.length === 0 && api !== null && isStandaloneIssueTracker(api)) {
            return yield* requireStandaloneProject(ref, api);
          }
          const onHost = onTracker.filter(
            (candidate) =>
              host === undefined || candidate.host === host || candidate.requestHost === host,
          );
          const scope = ref.scope.trim();
          const own = onHost.find(
            (candidate) => candidate.scope.toLowerCase() === scope.toLowerCase(),
          );
          const served = own ?? onHost[0];
          if (served === undefined) {
            return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
          }
          return { ...served, scope, writable: own !== undefined };
        }),
      ),
    );

  const requireWritable = (ref: IssueScopeRef, operation: string) =>
    requireProject(ref).pipe(
      Effect.filterOrFail(
        (project) => project.writable,
        () => readOnly(operation),
      ),
    );

  const list: IssueService["Service"]["list"] = Effect.fn("IssueService.list")(function* (input) {
    if (Object.values(input.cursors ?? {}).some((cursor) => parseResumePoint(cursor) === null)) {
      return yield* new IssueOperationError({
        operation: "list",
        detail: "The list could not be carried on from where it left off.",
      });
    }
    // Trackers name every host so a client narrowed to one can switch to another; only the
    // narrowed host's scopes are read.
    const { supported, unimplemented } = yield* listProjects({
      projectId: input.projectId,
      excludeProjectIds: input.excludeProjectIds,
    });
    const host = input.host?.trim().toLowerCase();
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    // Worktrees of one repository are separate projects, and every repository of an Azure
    // DevOps project shares its work items; read each scope once.
    const scopes = new Map<string, SupportedProject>();
    for (const project of supported) {
      if (host !== undefined && project.host !== host) continue;
      const key = listCursorKey(project);
      if (!scopes.has(key)) scopes.set(key, project);
    }
    const continuing = input.cursors;
    const viewers = new Map<string, string>();
    const trackers = new Map<string, IssueTrackerSummary>();
    const slices: ListSlice<IssueListEntry>[] = [];
    const errors: IssueListProjectError[] = [];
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
          .getViewer({ cwd: project.project.workspaceRoot, host: project.requestHost })
          .pipe(Effect.tap((viewer) => Effect.sync(() => viewers.set(key, viewer)))),
      );
      viewerRequests.set(key, request);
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
          const from = parseResumePoint(continuing?.[key])!;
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
                host: project.requestHost,
                scope: project.scope,
                state: input.state,
                limit,
                query: input.query,
                labels: input.labels,
                assignee: input.assignee,
                sort,
                cursor: from.cursor,
                refresh: input.refresh,
              }),
            ),
            Effect.result,
          );
          if (page._tag === "Failure") {
            if (continuing?.[key] !== undefined) nextCursors[key] = continuing[key];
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
          endOutdated(project, page.success.items);
          slices.push({
            key,
            from,
            rows: page.success.items.map((item) => ({
              ...item,
              tracker: project.tracker,
              host: project.host,
              scope: project.scope,
              projectId: project.project.id,
              projectTitle: project.project.title,
            })),
            nextCursor: page.success.nextCursor,
          });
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
    const merged = mergeListSlices(slices, {
      limit: input.cutToLimit === true ? limit : undefined,
      idOf: (entry) => entry.key,
      compare: (a, b) => {
        const aTime = parseSortTime(a[sortField]);
        const bTime = parseSortTime(b[sortField]);
        if (aTime !== bTime) return bTime > aTime ? 1 : -1;
        return b[sortField].localeCompare(a[sortField]);
      },
    });
    Object.assign(nextCursors, merged.nextCursors);
    return {
      viewers: Object.fromEntries(viewers),
      trackers: [...trackers.values()],
      entries: merged.rows,
      errors,
      nextCursors,
      scopes: [...scopes.values()].map((project) => ({
        projectId: project.project.id,
        tracker: project.tracker,
        host: project.host,
        scope: project.scope,
      })),
      ...(merged.ended.length === 0
        ? {}
        : {
            ended: merged.ended.map((key) => {
              const { project, host, scope } = scopes.get(key)!;
              return { projectId: project.id, host, scope };
            }),
          }),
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
    const { tracker, host, requestHost, scope } = project;
    const items = yield* read({
      cwd: project.project.workspaceRoot,
      host: requestHost,
      scope,
      keys: input.keys,
    }).pipe(Effect.mapError(toIssueError("summaries")));
    endOutdated(project, items);
    const found = new Set(items.map((item) => item.key));
    for (const key of input.keys) if (!found.has(key)) endCopy(subjectOf(project, key));
    return items.map((item) => ({ ...item, tracker, host, scope }));
  });

  const detail: IssueService["Service"]["detail"] = Effect.fn("IssueService.detail")(
    function* (input) {
      const project = yield* requireProject(input);
      const subject = subjectOf(project, input.key);
      const reader = yield* readerOf(project);
      const read = (brief: boolean) =>
        new DetailRead(
          subject,
          JSON.stringify([reader, brief]),
          Effect.suspend(() => {
            const step = ++steps;
            return endingHeld(
              project,
              input.key,
              project.api.getIssue({
                cwd: project.project.workspaceRoot,
                host: project.requestHost,
                scope: project.scope,
                key: input.key,
                brief,
              }),
            ).pipe(
              Effect.mapError(toIssueError("detail")),
              Effect.flatMap((issue) =>
                Effect.map(readerOf(project), (now) => ({
                  issue,
                  readerChanged: now !== reader,
                  step,
                })),
              ),
            );
          }),
        );
      const whole = read(false);
      if (input.refresh === true) {
        yield* Cache.invalidate(details, whole);
        yield* Cache.invalidate(details, read(true));
      } else if (
        input.allowHeld === true &&
        Option.isNone(yield* Cache.getSuccess(details, whole))
      ) {
        const copy = held.get(subject)?.copy;
        const now = yield* Clock.currentTimeMillis;
        if (copy && copy.reader === reader && now - copy.at < HELD_DETAIL_WINDOW_MS)
          return { ...toDetail(project, copy.issue), held: true };
      }
      // A whole detail already here serves a brief one too.
      const asked =
        input.brief === true && !(yield* Cache.has(details, whole)) ? read(true) : whole;
      if (reader !== null)
        hold(subject, held.get(subject) ?? { notBefore: -Infinity, endedAt: steps, copy: null });
      const answer = yield* Cache.get(details, asked);
      const { issue, step } = answer;
      const at = yield* Clock.currentTimeMillis;
      const current = Option.getOrNull(yield* Cache.getSuccess(details, whole)) === answer;
      const entry = held.get(subject);
      if (
        reader !== null &&
        current &&
        entry !== undefined &&
        entry.copy?.issue !== issue &&
        step > entry.endedAt &&
        changedAt(issue) >= entry.notBefore
      )
        hold(subject, { ...entry, copy: { reader, at, issue } });
      return toDetail(project, issue);
    },
  );

  const linkMetadata: IssueService["Service"]["linkMetadata"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const read = project.api.getIssueLink ?? project.api.getIssue;
        return endingHeld(
          project,
          input.key,
          read({
            cwd: project.project.workspaceRoot,
            host: project.requestHost,
            scope: project.scope,
            key: input.key,
          }),
        ).pipe(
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
            host: project.requestHost,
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
                host: project.requestHost,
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
                host: project.requestHost,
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
                host: project.requestHost,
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
                host: project.requestHost,
                scope: project.scope,
                key: input.key,
                body: input.body,
                audience: input.audience,
              })
              .pipe(
                Effect.mapError(toIssueError("comment")),
                Effect.ensuring(forgetIssue(project, input.key)),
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
            host: project.requestHost,
            scope: project.scope,
            key: input.key,
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
          })
          .pipe(
            Effect.mapError(toIssueError("update")),
            Effect.ensuring(forgetIssue(project, input.key)),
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
            host: project.requestHost,
            scope: project.scope,
            key: input.key,
            state: input.state,
          })
          .pipe(
            Effect.mapError(toIssueError("setState")),
            Effect.ensuring(forgetIssue(project, input.key)),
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
                host: project.requestHost,
                scope: project.scope,
                key: input.key,
                subjectId: input.subjectId,
                content: input.content,
                reacted: input.reacted,
              })
              .pipe(
                Effect.mapError(toIssueError("react")),
                Effect.ensuring(forgetIssue(project, input.key)),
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
      const onAuthority = onHost.filter((project) => project.requestHost === authority);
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
        const issue = yield* endingHeld(
          { ...served, scope: link.scope },
          link.key,
          served.api.getIssue({
            cwd: served.project.workspaceRoot,
            host: served.host,
            scope: link.scope,
            key: link.key,
          }),
        ).pipe(Effect.mapError(toIssueError("resolveUrl")));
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
        const read = yield* endingHeld(
          { ...found.lender, scope: link.scope },
          link.key,
          found.lender.api.getIssue({
            cwd: found.lender.project.workspaceRoot,
            host: found.lender.host,
            scope: link.scope,
            key: link.key,
          }),
        ).pipe(Effect.mapError(toIssueError("resolveUrl")), Effect.result);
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
  });
});

export const layer = Layer.effect(IssueService, make);
