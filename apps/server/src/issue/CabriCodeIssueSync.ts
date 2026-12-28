/**
 * Keeps this machine and its linked CabriCode cloud in step about issues: which threads here work
 * on which issues, which repositories already have a scope, and when an issue changed elsewhere.
 * Issues themselves are read through the tracker; nothing here caches them.
 *
 * @module issue/CabriCodeIssueSync
 */
import * as CabriCodeApi from "@cabricode/issue-tracker-cabricode/server/CabriCodeApi";
import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  type CabriCodeIssueStreamEvent,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import type { ThreadIssueKey } from "@t3tools/contracts/issue";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { RELAY_ISSUER_SECRET } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import {
  layer as layerIssueTrackerHost,
  readIssueTrackerCredential,
  readLinkedCloud,
} from "./IssueTrackerHostLive.ts";
import { listCabriCodeThreadLinks } from "./linkedThreads.ts";

const LINK_CHECK_INTERVAL = "30 seconds";
const LOCAL_CHANGE_DEBOUNCE = "1 second";
/** A burst of cloud changes makes every open client read its issues again once, not per change. */
const REFRESH_INTERVAL = "1 second";
const REMOTE_THREADS_TIMEOUT = "2 seconds";
const REQUEST_TIMEOUT = "30 seconds";
/** The cloud sends a keepalive every 25 seconds, so a silent stream lost its connection. */
const STREAM_SILENCE_TIMEOUT = "60 seconds";
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
const MAX_SYNCED_LINKS = 2_000;
const MAX_REPO_KEY_LENGTH = 512;

interface RemoteIssueThread {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly threadId: ThreadId;
  readonly linkedAt: string;
}

export interface CabriCodeIssueSyncShape {
  /** Emits a larger number each time issues on the linked cloud changed. */
  readonly refreshes: Stream.Stream<number>;
  /** Threads on other machines linked to the issue; none when the cloud does not answer. */
  readonly remoteThreads: (key: ThreadIssueKey) => Effect.Effect<ReadonlyArray<RemoteIssueThread>>;
}

/** Without the layer there is no cloud: nothing refreshes and no other machine has threads. */
export class CabriCodeIssueSync extends Context.Reference<CabriCodeIssueSyncShape>(
  "t3/issue/CabriCodeIssueSync",
  { defaultValue: () => ({ refreshes: Stream.never, remoteThreads: () => Effect.succeed([]) }) },
) {}

type LinkedCloud = NonNullable<Effect.Success<ReturnType<typeof readLinkedCloud>>>;

const isRefusal = Schema.is(
  Schema.Union([CabriCodeForbiddenError, CabriCodeNotFoundError, CabriCodeValidationError]),
);

/** A role that may not write must not end the connection that keeps issues fresh. */
const unlessRefused =
  (operation: string) =>
  <E, R>(effect: Effect.Effect<unknown, E, R>) =>
    effect.pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.asVoid,
      Effect.catchIf(isRefusal, (refusal) =>
        Effect.logWarning(`CabriCode Cloud refused to ${operation}`, { detail: refusal.detail }),
      ),
    );

/**
 * Ends event streams that fell silent. This reads the raw bytes, because keepalives are comments,
 * which never arrive as events.
 */
export const endSilentStreams: (client: HttpClient.HttpClient) => HttpClient.HttpClient =
  HttpClient.transformResponse(
    Effect.flatMap((response) =>
      response.headers["content-type"]?.startsWith("text/event-stream")
        ? Stream.toReadableStreamEffect(
            response.stream.pipe(Stream.timeout(STREAM_SILENCE_TIMEOUT)),
          ).pipe(
            Effect.map((body) =>
              HttpClientResponse.fromWeb(
                response.request,
                new Response(body, { status: response.status, headers: response.headers }),
              ),
            ),
          )
        : Effect.succeed(response),
    ),
  );

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const projects = yield* ProjectService.ProjectService;
  const repositories = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
  const api = yield* CabriCodeApi.CabriCodeApi;
  const httpClient = endSilentStreams(yield* HttpClient.HttpClient);
  const sql = yield* SqlClient.SqlClient;

  // Times, so a restarted server never repeats a revision a client has seen.
  const revision = yield* SubscriptionRef.make(0);
  const issuesChanged = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    SubscriptionRef.update(revision, (previous) => Math.max(previous + 1, now)),
  );

  /** Each project's repository, by the key every machine derives alike. */
  const readRepoKeys = Effect.fn("CabriCodeIssueSync.readRepoKeys")(function* () {
    const shells = yield* projects.listShells();
    const keys = yield* Effect.forEach(
      shells,
      (project) =>
        (project.repositoryIdentity != null
          ? Effect.succeed(project.repositoryIdentity)
          : repositories.resolve(project.workspaceRoot).pipe(Effect.orElseSucceed(() => null))
        ).pipe(
          Effect.map((identity) => {
            const key = identity === null ? null : repositoryGroupingKeyOf(identity);
            const usable = key !== null && key.length <= MAX_REPO_KEY_LENGTH ? key : null;
            return [project.id, usable] as const;
          }),
        ),
      { concurrency: 4 },
    );
    return new Map(keys);
  });

  /** Binds projects whose repository has a scope, and offers this machine's own choices. */
  const syncBindings = Effect.fn("CabriCodeIssueSync.syncBindings")(function* (
    cloud: LinkedCloud,
    client: CabriCodeApi.CloudClient,
    orgId: Parameters<typeof client.issueScopes.listRepoBindings>[0]["params"]["orgId"],
    repoKeys: ReadonlyMap<ProjectId, string | null>,
  ) {
    // A saved key can point at another cloud, whose scopes the bindings then mean.
    const used = yield* readIssueTrackerCredential(secrets, CABRICODE_KIND, null);
    const server = Option.getOrUndefined(used)?.fields["server"] ?? "";
    if (CabriCodeApi.serverOrigin(server) !== CabriCodeApi.serverOrigin(cloud.url)) return;

    const bound = yield* bindings.list();
    const withRepo = [...repoKeys].flatMap(([projectId, repoKey]) => {
      const binding = bound.get(projectId);
      const ours = binding?.tracker === CABRICODE_KIND && binding.accountId === undefined;
      return repoKey !== null && (binding === undefined || ours)
        ? [{ projectId, repoKey, scope: binding?.scope }]
        : [];
    });
    if (withRepo.length === 0) return;
    const { bindings: mapped } = yield* client.issueScopes
      .listRepoBindings({ params: { orgId } })
      .pipe(Effect.timeout(REQUEST_TIMEOUT));
    const scopes = new Map(mapped.map((entry) => [entry.canonicalRepoKey, entry.scopeKey]));
    for (const { projectId, repoKey, scope } of withRepo) {
      const existing = scopes.get(repoKey);
      if (scope === undefined) {
        if (existing !== undefined) {
          yield* connections.bindDiscovered({ projectId, scope: existing });
        }
      } else if (existing === undefined) {
        const { scopeKey } = yield* CabriCodeApi.scopeParams("setRepoBinding", scope);
        yield* client.issueScopes
          .setRepoBinding({
            params: { orgId },
            payload: { canonicalRepoKey: repoKey, scopeKey },
          })
          .pipe(unlessRefused("remember a repository's scope"));
        scopes.set(repoKey, scopeKey);
      }
    }
  });

  const readLinks = Effect.fn("CabriCodeIssueSync.readLinks")(function* (
    cloud: LinkedCloud,
    repoKeys: ReadonlyMap<ProjectId, string | null>,
  ) {
    // Issue URLs carry the cloud's public address, which is also who it signs as.
    const issuer = yield* secrets.get(RELAY_ISSUER_SECRET);
    const origin = Option.match(issuer, {
      onNone: () => cloud.url,
      onSome: (bytes) => new TextDecoder().decode(bytes),
    });
    const links = yield* listCabriCodeThreadLinks(origin).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const valid = yield* Effect.forEach(links, ({ threadId, projectId, source, ...link }) =>
      CabriCodeApi.issueParams("syncThreadLinks", link).pipe(
        Effect.map((params) => ({
          ...params,
          threadId,
          source,
          canonicalRepoKey: repoKeys.get(projectId) ?? null,
        })),
        Effect.option,
      ),
    );
    // shortcut: the most recently active 2,000 links; page the sync if anyone holds more.
    return valid.flatMap(Option.toArray).slice(0, MAX_SYNCED_LINKS);
  });

  /** One connection to the cloud's issue stream. Ends or fails when it drops. */
  const session = Effect.fn("CabriCodeIssueSync.session")(
    function* (cloud: LinkedCloud, connected: Effect.Effect<void>) {
      const client = yield* CabriCodeApi.makeCloudClient(cloud);
      const { orgs } = yield* client.orgs.list().pipe(Effect.timeout(REQUEST_TIMEOUT));
      // A linked machine's credential reaches the one org it was linked to.
      const orgId = orgs[0]?.id;
      if (orgId === undefined) return;

      let sent: Effect.Success<ReturnType<typeof readLinks>> | undefined;
      const syncLocal = Effect.fn("CabriCodeIssueSync.syncLocal")(function* () {
        const repoKeys = yield* readRepoKeys();
        yield* syncBindings(cloud, client, orgId, repoKeys);
        const links = yield* readLinks(cloud, repoKeys);
        if (Equal.equals(links, sent)) return;
        yield* client.issues
          .syncThreadLinks({ params: { orgId, environmentId }, payload: { links } })
          .pipe(
            Effect.tap(({ skipped }) =>
              skipped.length === 0
                ? Effect.void
                : Effect.logInfo("Some linked issues are not on the linked cloud", {
                    skipped: skipped.length,
                  }),
            ),
            unlessRefused("store this machine's thread links"),
          );
        sent = links;
      });

      const events = yield* client.issues
        .stream({ params: { orgId } })
        .pipe(Effect.timeout(REQUEST_TIMEOUT));
      const localChanges = Stream.merge(
        orchestrator
          .streamReactorEvents("lifecycle")
          .pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.issue-synced" ||
                event.type === "thread.created" ||
                event.type === "thread.deleted",
            ),
          ),
        connections.bindingChanges,
      ).pipe(Stream.debounce(LOCAL_CHANGE_DEBOUNCE), Stream.as({ type: "local" } as const));
      type Signal = CabriCodeIssueStreamEvent | { readonly type: "local" };
      yield* Stream.merge(events, localChanges, { haltStrategy: "left" }).pipe(
        Stream.runForEach((signal: Signal) => {
          switch (signal.type) {
            case "local":
              return syncLocal();
            case "thread-links":
              return pullRequests.notifyLinkedThreadsChanged;
            case "issue":
              return issuesChanged;
            case "reset":
              // Whatever happened while disconnected is not replayed.
              return connected.pipe(
                Effect.andThen(issuesChanged),
                Effect.andThen(pullRequests.notifyLinkedThreadsChanged),
                Effect.andThen(syncLocal()),
              );
          }
        }),
      );
    },
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  const stayConnected = Effect.fn("CabriCodeIssueSync.stayConnected")(function* (
    cloud: LinkedCloud,
  ) {
    let failures = 0;
    const connected = Effect.sync(() => {
      failures = 0;
    });
    while (true) {
      yield* session(cloud, connected).pipe(
        Effect.catchCause((cause) =>
          // An offline machine retries all day; only the first failure is news.
          (failures === 0 ? Effect.logWarning : Effect.logDebug)(
            "The connection to CabriCode Cloud's issues dropped",
            { cause },
          ),
        ),
      );
      const wait = Math.min(RECONNECT_BASE_MS * 2 ** Math.min(failures, 10), RECONNECT_MAX_MS);
      failures += 1;
      yield* Effect.sleep(Duration.millis(wait * (0.5 + (yield* Random.next) / 2)));
    }
  });

  // shortcut: linking or unlinking is noticed within 30 seconds; signal it if that feels slow.
  yield* Stream.fromEffectSchedule(
    readLinkedCloud(secrets).pipe(Effect.orElseSucceed(() => null)),
    Schedule.spaced(LINK_CHECK_INTERVAL),
  ).pipe(
    Stream.changesWith((a, b) => a?.url === b?.url && a?.token === b?.token),
    Stream.switchMap((cloud) =>
      cloud === null ? Stream.empty : Stream.fromEffectDrain(stayConnected(cloud)),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );

  return CabriCodeIssueSync.of({
    refreshes: SubscriptionRef.changes(revision).pipe(
      Stream.filter((value) => value > 0),
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.throttle({
        cost: () => 1,
        units: 1,
        duration: REFRESH_INTERVAL,
        strategy: "shape",
      }),
    ),
    remoteThreads: Effect.fn("CabriCodeIssueSync.remoteThreads")(function* (key: ThreadIssueKey) {
      if (key.tracker !== CABRICODE_KIND) return [];
      return yield* CabriCodeApi.issueParams("threadLinks", key).pipe(
        Effect.flatMap((params) =>
          api.call("threadLinks", (client) => client.issues.threadLinks({ params })),
        ),
        Effect.timeout(REMOTE_THREADS_TIMEOUT),
        Effect.map(({ links }) =>
          links.flatMap((link) =>
            link.environmentId === environmentId
              ? []
              : [
                  {
                    environmentId: link.environmentId,
                    environmentLabel: link.environmentLabel,
                    threadId: link.threadId,
                    linkedAt: link.linkedAt,
                  },
                ],
          ),
        ),
        Effect.catch((error) =>
          Effect.logDebug("Threads on other machines could not be read", { error }).pipe(
            Effect.as([]),
          ),
        ),
      );
    }),
  });
});

/** Stops with the server. Needs a cloud link to do anything. */
export const layer = Layer.effect(CabriCodeIssueSync, make).pipe(
  Layer.provide(CabriCodeApi.layer.pipe(Layer.provide(layerIssueTrackerHost))),
);
