import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { EventId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import IssueTrackerBindingsMigration from "../persistence/Migrations/097_IssueTrackerBindings.ts";
import IssueTrackerAdditionalScopesMigration from "../persistence/Migrations/103_IssueTrackerAdditionalScopes.ts";
import IssueTrackerAccountsMigration from "../persistence/Migrations/109_IssueTrackerAccounts.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as IssueService from "./IssueService.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const GITHUB = IssueTrackerKind.make("github");
const LINEAR = IssueTrackerKind.make("linear");

/** A standalone tracker shaped like Linear: its own host, team keys for scopes, `ENG-1` keys. */
function fakeStandaloneTracker(
  overrides: Partial<IssueTrackerApi> = {},
): StandaloneIssueTrackerApi {
  return {
    ...fakeTracker({
      getViewer: () => Effect.succeed("usr_julius"),
      getIssue: (input) =>
        Effect.succeed({
          ...issue(input.key),
          url: `https://linear.app/acme/issue/${input.key}/canonical-title`,
          displayKey: input.key,
          viewer: "usr_julius",
        }),
      ...overrides,
    }),
    kind: LINEAR,
    standalone: {
      tracker: LINEAR,
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
    },
    parseIssueUrl: (url) => {
      const links = new Map([
        ["https://linear.app/acme/issue/ENG-1/old-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/issue-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/canonical-title", "acme"],
        ["https://linear.app/other-workspace/issue/ENG-1/old-title", "other-workspace"],
        ["https://linear.app/other-workspace/issue/ENG-1/canonical-title", "other-workspace"],
      ]);
      const workspace = links.get(url.href);
      return workspace === undefined
        ? null
        : { host: "linear.app", workspace, scope: "ENG", key: "ENG-1" };
    },
    probeCredential: () => Effect.succeed({ account: "julius", scopes: [] }),
  };
}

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

function issue(key: string, updatedAt = "2026-07-02T00:00:00Z"): TrackerIssueDetail {
  return {
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/acme/web/issues/${key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    body: "",
    viewer: "julius",
    viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
    states: [],
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  };
}

function fakeTracker(overrides: Partial<IssueTrackerApi> = {}): IssueTrackerApi {
  return {
    kind: GITHUB,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: true,
      events: true,
      search: true,
    },
    getViewer: () => Effect.succeed("julius"),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getIssue: (input) => Effect.succeed(issue(input.key)),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    comment: () => Effect.void,
    update: () => Effect.void,
    setState: () => Effect.void,
    ...overrides,
  };
}

function projectServiceLayer(projects: ReadonlyArray<OrchestrationProjectShell>) {
  const seededIdentities = new Map<string, RepositoryIdentity | null>();
  for (const project of projects) {
    if (project.repositoryIdentity != null) {
      seededIdentities.set(project.workspaceRoot, project.repositoryIdentity);
    }
  }
  const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const database = SqlitePersistence.layerMemory;
  const workspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const identityResolver = Layer.succeed(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    RepositoryIdentityResolver.RepositoryIdentityResolver.of({
      resolve: (cwd) => Effect.succeed(seededIdentities.get(cwd) ?? null),
    }),
  );
  const enrichmentLayer = ProjectEnrichmentService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        identityResolver,
        ProjectFaviconResolver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              workspacePaths,
              T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
              NodeServices.layer,
            ),
          ),
        ),
      ),
    ),
  );
  const projectDeps = Layer.mergeAll(
    ProjectStore.layer,
    enrichmentLayer,
    ServerConfig.layerTest("/w", { prefix: "t3-issue-service-" }),
    ServerSettings.layerTest(),
    workspacePaths,
  ).pipe(Layer.provideMerge(database), Layer.provideMerge(node));
  const seeded = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      for (const [index, project] of projects.entries()) {
        yield* store
          .apply({
            sequence: index + 1,
            eventId: EventId.make(`issue-fixture-project:${index + 1}`),
            aggregateKind: "project",
            aggregateId: project.id,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            occurredAt: project.createdAt,
            payload: {
              projectId: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              scripts: project.scripts,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
            },
          })
          .pipe(Effect.orDie);
        if (project.repositoryIdentity != null) {
          yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
        }
      }
    }),
  );
  return RuntimeLayer.layerProjectService.pipe(Layer.provide(seeded), Layer.provide(projectDeps));
}

function makeService(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly trackers: ReadonlyArray<IssueTrackerApi>;
  readonly bindings?: Record<string, IssueTrackerProjectBinding>;
  readonly unreadableBindings?: boolean;
}) {
  return Effect.gen(function* () {
    const bindingsLayer = Layer.effect(
      IssueTrackerBindings.IssueTrackerBindingsRepository,
      Effect.gen(function* () {
        if (!input.unreadableBindings) {
          yield* IssueTrackerBindingsMigration;
          yield* IssueTrackerAdditionalScopesMigration;
          yield* IssueTrackerAccountsMigration;
        }
        const repo = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        for (const [id, binding] of Object.entries(input.bindings ?? {})) {
          yield* repo.set({
            projectId: id as ProjectId,
            binding,
            updatedAt: "2026-07-01T00:00:00Z",
          });
        }
        return repo;
      }),
    ).pipe(
      Layer.provide(IssueTrackerBindings.layer),
      Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    const serviceLayer = IssueService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          bindingsLayer,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers(input.trackers),
          ),
          projectServiceLayer(input.projects),
          Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            RepositoryIdentityResolver.RepositoryIdentityResolver.of({
              resolve: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    );
    const services = yield* Layer.build(serviceLayer);
    return Context.get(services, IssueService.IssueService);
  });
}

describe("IssueService", () => {
  it.effect("reads another repository on the same host but refuses to write to it", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const own = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "1" };
      const external = { ...own, scope: "other/backend", key: "7" };

      expect((yield* service.detail(own)).writable).toBe(true);
      // The external issue is served by the project's checkout and credentials, read-only.
      const detail = yield* service.detail(external);
      expect(detail).toMatchObject({ writable: false, scope: "other/backend", key: "7" });

      yield* service.comment({ ...own, body: "ok" });
      const refused = yield* service.comment({ ...external, body: "no" }).pipe(Effect.result);
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "IssueOperationError", reason: "read-only" },
      });
      expect(writes).toEqual(["acme/web#1"]);

      // A link's port picks the server: the project bound with it, not a default-port namesake.
      const ported = yield* makeService({
        projects: [
          project({ id: "plain", repository: "acme/web", provider: "forgejo", host: "gitea.test" }),
          project({
            id: "ported",
            repository: "acme/web",
            provider: "forgejo",
            host: "gitea.test:8443",
          }),
        ],
        trackers: [fakeTracker({ kind: IssueTrackerKind.make("forgejo") })],
      });
      expect(yield* ported.resolveUrl("https://gitea.test:8443/acme/web/issues/3")).toMatchObject({
        projectId: "ported",
        host: "gitea.test:8443",
        key: "3",
        writable: true,
      });
      expect(yield* ported.resolveUrl("https://gitea.test/acme/web/issues/3")).toMatchObject({
        projectId: "plain",
        host: "gitea.test",
      });

      // A GitHub Enterprise Server's hostname need not say "github"; its project vouches for it.
      const enterprise = yield* makeService({
        projects: [project({ id: "ghes", repository: "acme/web", host: "code.acme.test" })],
        trackers: [fakeTracker()],
      });
      expect(
        yield* enterprise.resolveUrl("https://code.acme.test/acme/web/issues/7"),
      ).toMatchObject({ projectId: "ghes", host: "code.acme.test", key: "7", writable: true });

      // The same holds for a self-hosted Forgejo.
      const forgejo = yield* makeService({
        projects: [
          project({
            id: "forge",
            repository: "acme/web",
            provider: "forgejo",
            host: "code.acme.test",
          }),
        ],
        trackers: [fakeTracker({ kind: IssueTrackerKind.make("forgejo") })],
      });
      expect(yield* forgejo.resolveUrl("https://code.acme.test/acme/web/issues/7")).toMatchObject({
        projectId: "forge",
        host: "code.acme.test",
        key: "7",
      });

      // A fork lists its upstream's issues and its own, counted once, and may write to both.
      const fork = project({ id: "fork", repository: "acme/web" });
      const forked = yield* makeService({
        projects: [
          {
            ...fork,
            repositoryIdentity: {
              ...fork.repositoryIdentity!,
              origin: { canonicalKey: "github.com/me/web" },
            },
          },
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.succeed({ items: [issue(input.scope)], nextCursor: null }),
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const listed = yield* forked.list({ state: "open" });
      expect(listed.entries.map((entry) => entry.scope).sort()).toEqual(["acme/web", "me/web"]);
      expect(listed.trackers).toEqual([expect.objectContaining({ projectCount: 1 })]);
      yield* forked.comment({
        ...own,
        projectId: "fork" as ProjectId,
        scope: "me/web",
        body: "ok",
      });
      expect(writes).toEqual(["acme/web#1", "me/web#1"]);

      // Another host is not reachable through this project's credentials at all.
      const elsewhere = yield* Effect.flip(service.detail({ ...own, host: "ghe.example.test" }));
      expect(elsewhere).toMatchObject({
        _tag: "IssueUnavailableError",
        reason: "tracker-unsupported",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reads an unowned repository's issue URL through a same-host project, read-only", () =>
    Effect.gen(function* () {
      // `web` tracks acme/web; `group` is a plain folder with no repository identity of its own.
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" }), project({ id: "group" })],
        trackers: [fakeTracker()],
      });
      const resolved = yield* service.resolveUrl(
        "https://github.com/acme/api/issues/5",
        "group" as ProjectId,
      );
      // `web` only lends its tracker; the MCP link tool refuses to store the link under it.
      expect(resolved).toMatchObject({ projectId: "web", scope: "acme/api", writable: false });
      expect(yield* service.detail(resolved)).toMatchObject({ key: "5", writable: false });
    }).pipe(Effect.scoped),
  );

  it.effect("shares one tracker read of an issue until a write or an explicit refresh", () =>
    Effect.gen(function* () {
      let reads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "worktree", repository: "acme/web" }),
        ],
        trackers: [
          fakeTracker({
            getIssue: (input) => Effect.sync(() => (reads++, issue(input.key))),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      // Every client and project polling one issue costs the tracker one read.
      yield* Effect.all(
        [
          service.detail(ref),
          service.detail(ref),
          service.detail({ ...ref, projectId: "worktree" as ProjectId }),
        ],
        { concurrency: "unbounded" },
      );
      expect((yield* service.detail(ref)).projectId).toBe("web");
      expect(reads).toBe(1);
      yield* service.detail({ ...ref, key: "43" });
      expect(reads).toBe(2);

      yield* service.comment({ ...ref, body: "Repro attached." });
      yield* service.detail(ref);
      expect(reads).toBe(3);

      // An explicit refresh sees what changed on the tracker itself.
      yield* service.detail({ ...ref, refresh: true });
      yield* service.detail(ref);
      expect(reads).toBe(4);
    }).pipe(Effect.scoped),
  );

  it.effect("serves a brief read from a recent whole one until a write", () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getIssue: (input) =>
              Effect.sync(
                () => (reads.push(input.brief === true ? "brief" : "whole"), issue(input.key)),
              ),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      const brief = { ...ref, brief: true };
      yield* service.detail(brief);
      yield* service.detail(brief);
      yield* service.detail(ref);
      expect(reads).toEqual(["brief", "whole"]);

      // After a write both kinds of read must see it; the page's then serves the agent's.
      yield* service.setState({ ...ref, state: "closed" });
      yield* service.detail(ref);
      yield* service.detail(brief);
      yield* service.setState({ ...ref, state: "open" });
      yield* service.detail(brief);
      expect(reads).toEqual(["brief", "whole", "whole", "brief"]);
    }).pipe(Effect.scoped),
  );

  it.effect("holds an issue past its cache only for the account that read it", () =>
    Effect.gen(function* () {
      let account: string | null = "ada";
      let reads = 0;
      let answer: Effect.Effect<void, IssueTrackerError> = Effect.void;
      let changed = "2026-07-02T00:00:00Z";
      let hidden = false;
      const hosts: string[] = [];
      const service = yield* makeService({
        projects: ["8080", "9090"].map((port) =>
          project({
            id: port,
            repository: "acme/web",
            provider: "gitlab",
            host: `gitlab.example.com:${port}`,
          }),
        ),
        trackers: [
          fakeTracker({
            kind: IssueTrackerKind.make("gitlab"),
            credentialScope: () => Effect.succeed(account),
            listIssues: () =>
              Effect.sync(() => ({ items: [issue("1", changed)], nextCursor: null })),
            getIssueSummaries: ({ keys }) =>
              Effect.sync(() => (hidden ? [] : keys.map((key) => issue(key, changed)))),
            getIssue: ({ key, host }) =>
              Effect.suspend(() => {
                hosts.push(host);
                return Effect.as(answer, {
                  ...issue(key, changed),
                  title: `${account} ${++reads}`,
                });
              }),
          }),
        ],
      });
      const ref = {
        projectId: "8080" as ProjectId,
        tracker: IssueTrackerKind.make("gitlab"),
        scope: "acme/web",
        key: "1",
      };
      const opened = Effect.map(
        service.detail({ ...ref, allowHeld: true }),
        ({ title, held = false }) => [title, held],
      );
      const later = TestClock.adjust("1 minute");

      expect(yield* opened).toEqual(["ada 1", false]);
      yield* later;
      expect(yield* opened).toEqual(["ada 1", true]);
      const elsewhere = { ...ref, projectId: "9090" as ProjectId };
      expect((yield* service.detail({ ...elsewhere, allowHeld: true })).held).toBeUndefined();
      yield* service.linkMetadata(elsewhere);
      expect(hosts.map((host) => host.split(":")[1])).toEqual(["8080", "9090", "9090"]);
      reads = 1;
      expect(yield* service.detail(ref)).toMatchObject({ title: "ada 2" });
      account = "bob";
      expect(yield* opened).toEqual(["bob 3", false]);
      yield* later;
      answer = Effect.sync(() => void (account = "ada"));
      yield* service.detail(ref);
      account = "bob";
      answer = Effect.void;
      expect(yield* opened).toEqual(["bob 3", true]);
      expect(yield* service.detail(ref)).toMatchObject({ title: "bob 5" });

      yield* later;
      const answered = yield* Deferred.make<void>();
      answer = Effect.suspend(() => ((answer = Effect.void), Deferred.await(answered)));
      const overtaken = yield* Effect.forkChild(service.detail(ref), { startImmediately: true });
      yield* service.detail({ ...ref, refresh: true });
      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(overtaken);
      yield* later;
      expect(yield* opened).toEqual(["bob 7", true]);
      yield* service.setState({ ...ref, state: "open" });
      expect(yield* opened).toEqual(["bob 8", false]);
      yield* later;
      changed = "2026-07-03T00:00:00Z";
      expect(yield* opened).toEqual(["bob 9", false]);

      const list = service.list({ state: "open" });
      const badge = service.summaries({ ...ref, keys: ["1"] });
      yield* Effect.all([list, badge]);
      yield* later;
      expect(yield* opened).toEqual(["bob 9", true]);
      yield* service.detail(ref);
      changed = "2026-07-04T00:00:00Z";
      yield* list;
      expect(yield* service.detail(ref)).toMatchObject({ title: "bob 10" });
      yield* later;
      expect(yield* opened).toEqual(["bob 11", false]);
      changed = "2026-07-05T00:00:00Z";
      yield* badge;
      yield* later;
      expect(yield* opened).toEqual(["bob 12", false]);

      changed = "2026-07-06T00:00:00Z";
      const answering = yield* Deferred.make<void>();
      answer = Deferred.await(answering);
      const older = yield* Effect.forkChild(service.detail({ ...ref, refresh: true }), {
        startImmediately: true,
      });
      changed = "2026-07-07T00:00:00Z";
      yield* list;
      yield* Deferred.succeed(answering, undefined);
      yield* Fiber.join(older);
      yield* later;
      expect(yield* opened).toEqual(["bob 14", false]);

      yield* TestClock.adjust("9 minutes");
      expect(yield* opened).toEqual(["bob 14", true]);
      yield* later;
      expect(yield* opened).toEqual(["bob 15", false]);
      yield* later;
      hidden = true;
      yield* badge;
      hidden = false;
      expect(yield* opened).toEqual(["bob 16", false]);
      yield* later;
      expect(yield* opened).toEqual(["bob 16", true]);
      changed = "2026-07-08T00:00:00Z";
      yield* service.list({ state: "open" });
      expect(yield* opened).toEqual(["bob 17", false]);
      yield* later;
      changed = "2026-07-09T00:00:00Z";
      yield* service.detail({ ...ref, brief: true });
      expect(yield* opened).toEqual(["bob 19", false]);

      const refusal = { tracker: GITHUB, operation: "getIssue", detail: "Gone" };
      for (const read of [service.detail({ ...ref, brief: true }), service.linkMetadata(ref)]) {
        yield* later;
        answer = Effect.fail(new IssueTrackerError({ ...refusal, reason: "failed" }));
        yield* Effect.flip(read);
        answer = Effect.void;
        expect((yield* opened)[1]).toBe(false);
      }
      for (const reason of ["failed", "not-found"] as const) {
        answer = Effect.fail(new IssueTrackerError({ ...refusal, reason }));
        yield* Effect.flip(service.linkMetadata(ref));
        answer = Effect.void;
        yield* service.detail(ref);
        yield* later;
        expect((yield* opened)[1]).toBe(false);
      }

      for (const [key, gone] of [
        ["2", false],
        ["3", true],
      ] as const) {
        const first = yield* Deferred.make<void>();
        answer = Deferred.await(first);
        const other = { ...ref, key };
        const slow = yield* Effect.forkChild(service.detail(other), { startImmediately: true });
        answer = Effect.void;
        if (!gone) changed = "2026-07-10T00:00:00Z";
        hidden = gone;
        yield* service.summaries({ ...ref, keys: [key] });
        hidden = false;
        yield* Deferred.succeed(first, undefined);
        yield* Fiber.join(slow);
        yield* later;
        expect((yield* service.detail({ ...other, allowHeld: true })).held).toBeUndefined();
      }

      const kept = { ...ref, key: "4" };
      yield* service.detail(kept);
      yield* later;
      const last = yield* Deferred.make<void>();
      answer = Deferred.await(last);
      const pending = yield* Effect.forkChild(service.detail(kept), { startImmediately: true });
      answer = Effect.void;
      const crowd = (from: number, count: number) =>
        Effect.forEach(
          Array.from({ length: count }, (_, index) => `${from + index}`),
          (key) => service.detail({ ...ref, key }),
        );
      yield* crowd(1000, 511);
      expect((yield* service.detail({ ...kept, allowHeld: true })).held).toBe(true);
      yield* crowd(2000, 1);
      answer = Effect.fail(new IssueTrackerError({ ...refusal, reason: "failed" }));
      yield* Effect.flip(service.linkMetadata(kept));
      answer = Effect.void;
      yield* Deferred.succeed(last, undefined);
      yield* Fiber.join(pending);
      yield* later;
      expect((yield* service.detail({ ...kept, allowHeld: true })).held).toBeUndefined();

      account = null;
      yield* opened;
      yield* later;
      expect((yield* opened)[1]).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("deduplicates and pages repositories despite partial failures", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      let failContinuation = true;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "Acme/Web" }),
          project({ id: "web-worktree", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
          project({ id: "docs", repository: "acme/docs" }),
          project({
            id: "gitlab",
            repository: "acme/gl",
            provider: "gitlab",
            host: "gitlab.com",
          }),
          project({ id: "plain" }),
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.gen(function* () {
                listed.push(input.scope);
                if (input.scope === "acme/api")
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    // A tracker may fail without a detail; the wire error still needs one.
                    detail: " ",
                  });
                if (input.scope === "acme/docs")
                  return { items: [issue("3", "2026-07-04T00:00:00Z")], nextCursor: null };
                if (input.cursor === "next" && failContinuation) {
                  failContinuation = false;
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    detail: "try again",
                  });
                }
                if (input.cursor === "next")
                  return { items: [issue("4", "2026-07-01T00:00:00Z")], nextCursor: null };
                return {
                  items: [issue("1"), issue("2", "2026-07-05T00:00:00Z")],
                  nextCursor: "next",
                };
              }),
          }),
        ],
      });
      const result = yield* service.list({ state: "open" });
      expect(listed.sort()).toEqual(["Acme/Web", "acme/api", "acme/docs"]);
      expect(result.entries.map((entry) => [entry.projectId, entry.key])).toEqual([
        ["web", "2"],
        ["docs", "3"],
        ["web", "1"],
      ]);
      expect(
        result.entries.filter((entry) => entry.projectId === "web").map((entry) => entry.scope),
      ).toEqual(["Acme/Web", "Acme/Web"]);
      expect(result.nextCursors).toEqual({ "github.com acme/web": "next" });
      expect(result.errors).toEqual([
        { projectId: "api", projectTitle: "api", message: "The issue tracker request failed." },
      ]);
      expect(result.viewers).toEqual({});
      expect(result.trackers).toEqual([
        expect.objectContaining({ host: "github.com", projectCount: 4, configured: true }),
        expect.objectContaining({
          host: "gitlab.com",
          tracker: "gitlab",
          projectCount: 1,
          configured: false,
          capabilities: null,
        }),
      ]);

      // Narrowing to one host still names every tracker, so the client can switch between them.
      // Narrowing by involvement reads the account it compares against.
      const narrowed = yield* service.list({
        state: "open",
        host: "github.com",
        involvement: "assigned",
      });
      expect(narrowed.viewers).toEqual({ "github.com": "julius" });
      expect(narrowed.entries.every((entry) => entry.host === "github.com")).toBe(true);
      expect(narrowed.trackers.map((tracker) => tracker.host)).toEqual([
        "github.com",
        "gitlab.com",
      ]);

      // A continuation only reads the scopes it names.
      listed.length = 0;
      const failed = yield* service.list({
        state: "open",
        cursors: result.nextCursors,
      });
      expect(listed).toEqual(["Acme/Web"]);
      expect(failed.nextCursors).toEqual(result.nextCursors);
      expect(failed.errors).toEqual([
        { projectId: "web", projectTitle: "web", message: "try again" },
      ]);
      const next = yield* service.list({ state: "open", cursors: failed.nextCursors });
      expect(next.entries.map((entry) => [entry.projectId, entry.key])).toEqual([["web", "4"]]);
      expect(next.nextCursors).toEqual({});
      expect(next.errors).toEqual([]);

      // The cursor belongs to the scope, not to the project whose spelling first read it.
      listed.length = 0;
      const through = yield* service.list({
        state: "open",
        projectId: "web-worktree" as ProjectId,
        cursors: result.nextCursors,
      });
      expect(listed).toEqual(["acme/web"]);
      expect(through.entries.map((entry) => entry.key)).toEqual(["4"]);
    }).pipe(Effect.scoped),
  );
});

describe("IssueService with a standalone tracker", () => {
  it.effect("reads each project's team as the account it is bound with", () =>
    Effect.gen(function* () {
      const asWhom = Effect.map(IssueTrackerAccount, (account) => account ?? "first");
      const fail = (reason: IssueTrackerError["reason"], retryAt?: number) =>
        new IssueTrackerError({
          tracker: LINEAR,
          operation: "read",
          reason,
          detail: reason,
          ...(retryAt === undefined ? {} : { retryAt }),
        });
      const twoAccounts = (overrides: Partial<IssueTrackerApi>) =>
        makeService({
          projects: [project({ id: "work" }), project({ id: "home" })],
          trackers: [fakeStandaloneTracker(overrides)],
          bindings: {
            work: { tracker: LINEAR, scope: "ENG" },
            home: {
              tracker: LINEAR,
              accountId: IssueTrackerAccountId.make("second"),
              scope: "ENG",
            },
          },
        });
      const calls: string[] = [];
      const service = yield* twoAccounts({
        getViewer: () => Effect.map(asWhom, (account) => `viewer-${account}`),
        listIssues: (input) =>
          Effect.map(asWhom, (account) => {
            calls.push(`${account} ${input.cursor ?? ""}`);
            return { items: [issue("ENG-1")], nextCursor: `${account}-next` };
          }),
        getIssue: (input) =>
          Effect.map(asWhom, (account) => ({
            ...issue(input.key),
            title: account,
            url: `https://linear.app/${account === "first" ? "acme" : "other-workspace"}/issue/${input.key}/canonical-title`,
          })),
      });

      // The same team key on two accounts is two scopes, each with its own cursor and viewer.
      const listed = yield* service.list({ state: "open", involvement: "assigned" });
      expect(calls.sort()).toEqual(["first ", "second "]);
      expect(listed).toMatchObject({
        viewers: { "linear.app": "viewer-first", "linear.app second": "viewer-second" },
        nextCursors: { "linear.app eng": "first-next", "linear.app second/eng": "second-next" },
      });
      calls.length = 0;
      yield* service.list({ state: "open", cursors: { "linear.app second/eng": "second-next" } });
      expect(calls).toEqual(["second second-next"]);
      const ref = { tracker: LINEAR, scope: "ENG", key: "ENG-1", projectId: "home" as ProjectId };
      expect(yield* service.detail(ref)).toMatchObject({ title: "second" });

      // A link resolves through the account whose workspace it names, whichever is preferred.
      expect(
        yield* service.resolveUrl(
          "https://linear.app/other-workspace/issue/ENG-1/old-title",
          "work" as ProjectId,
        ),
      ).toMatchObject({ projectId: "home", issue: { title: "second" } });

      // One refused key leaves the group usable, even on a continuation that skips the other.
      const refusing = (refused: ReadonlyArray<string>) =>
        twoAccounts({
          listIssues: () =>
            Effect.flatMap(asWhom, (account) =>
              refused.includes(account)
                ? Effect.fail(fail("unauthenticated"))
                : Effect.succeed({ items: [], nextCursor: null }),
            ),
        });
      const partly = yield* (yield* refusing(["second"])).list({ state: "open" });
      expect(partly).toMatchObject({
        trackers: [{ configured: true }],
        errors: [{ projectId: "home" }],
      });
      const continued = yield* (yield* refusing(["second"])).list({
        state: "open",
        cursors: { "linear.app second/eng": "second-next" },
      });
      expect(continued.trackers).toMatchObject([{ configured: true }]);
      const none = yield* (yield* refusing(["first", "second"])).list({ state: "open" });
      expect(none.trackers).toMatchObject([{ configured: false }]);

      // The preferred account missing the key does not hide why the link's own account failed.
      const limited = yield* twoAccounts({
        getIssue: () =>
          Effect.flatMap(asWhom, (account) =>
            Effect.fail(account === "first" ? fail("not-found") : fail("rate-limited", 60)),
          ),
      });
      expect(
        yield* Effect.flip(
          limited.resolveUrl(
            "https://linear.app/other-workspace/issue/ENG-1/old-title",
            "work" as ProjectId,
          ),
        ),
      ).toMatchObject({ reason: "rate-limited", retryAt: 60 });

      // Two users of one workspace: the account bound to the link's exact team serves it.
      const sameWorkspace = yield* makeService({
        projects: [project({ id: "ops" }), project({ id: "eng" })],
        trackers: [fakeStandaloneTracker()],
        bindings: {
          ops: { tracker: LINEAR, scope: "OPS" },
          eng: { tracker: LINEAR, accountId: IssueTrackerAccountId.make("second"), scope: "ENG" },
        },
      });
      expect(
        yield* sameWorkspace.resolveUrl(
          "https://linear.app/acme/issue/ENG-1/old-title",
          "ops" as ProjectId,
        ),
      ).toMatchObject({ projectId: "eng", writable: true });
    }).pipe(Effect.scoped),
  );

  it.effect("lists a bound project's standalone scopes beside its git host and serves them", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      const record = (tracker: IssueTrackerKind): Partial<IssueTrackerApi> => ({
        listIssues: (input) =>
          Effect.sync(() => {
            listed.push(`${tracker} ${input.host} ${input.scope}`);
            return {
              items: [issue(tracker === LINEAR ? `${input.scope}-1` : "1")],
              nextCursor: null,
            };
          }),
      });
      const projects = [project({ id: "web", repository: "acme/web" }), project({ id: "notes" })];
      const trackers = [fakeTracker(record(GITHUB)), fakeStandaloneTracker(record(LINEAR))];
      const bound = yield* makeService({
        projects: [...projects, project({ id: "api", repository: "acme/api" })],
        trackers,
        bindings: {
          ["web" as ProjectId]: { tracker: LINEAR, scope: "ENG", additionalScopes: ["OPS"] },
        },
      });

      const result = yield* bound.list({ state: "open" });
      expect(listed.sort()).toEqual([
        "github github.com acme/api",
        "github github.com acme/web",
        "linear linear.app ENG",
        "linear linear.app OPS",
      ]);
      expect(result.entries.map((entry) => [entry.tracker, entry.scope, entry.key]).sort()).toEqual(
        [
          ["github", "acme/api", "1"],
          ["github", "acme/web", "1"],
          ["linear", "ENG", "ENG-1"],
          ["linear", "OPS", "OPS-1"],
        ],
      );
      expect(
        result.trackers
          .map((tracker) => [tracker.tracker, tracker.host, tracker.projectCount])
          .sort(),
      ).toEqual([
        ["github", "github.com", 2],
        ["linear", "linear.app", 1],
      ]);
      expect(result.scopes).toContainEqual({
        projectId: "web",
        tracker: "linear",
        host: "linear.app",
        scope: "ENG",
      });
      // Narrowed to one project, both of its trackers are still read.
      listed.length = 0;
      const selected = yield* bound.list({ state: "open", projectId: "web" as ProjectId });
      expect(listed.sort()).toEqual([
        "github github.com acme/web",
        "linear linear.app ENG",
        "linear linear.app OPS",
      ]);
      expect(selected.entries.map((entry) => [entry.projectId, entry.scope]).sort()).toEqual([
        ["web", "ENG"],
        ["web", "OPS"],
        ["web", "acme/web"],
      ]);
      listed.length = 0;
      yield* bound.list({ state: "open", excludeProjectIds: ["web" as ProjectId] });
      expect(listed).toEqual(["github github.com acme/api"]);
      // A reference picks the project's tracker by kind; both are the project's own, so writable.
      const linearRef = {
        projectId: "web" as ProjectId,
        tracker: LINEAR,
        scope: "ENG",
        key: "ENG-1",
      };
      expect(yield* bound.detail(linearRef)).toMatchObject({ host: "linear.app", writable: true });
      expect(yield* bound.detail({ ...linearRef, scope: "OPS", key: "OPS-1" })).toMatchObject({
        writable: true,
      });
      expect(yield* bound.detail({ ...linearRef, scope: "QA", key: "QA-1" })).toMatchObject({
        writable: false,
      });
      expect((yield* bound.projectScope("web" as ProjectId)).scope).toBe("ENG");
      expect((yield* bound.projectScope("web" as ProjectId, { key: "ops-12" })).scope).toBe("OPS");
      expect(yield* bound.projectScope("web" as ProjectId, { scope: "ACME/Web" })).toMatchObject({
        tracker: GITHUB,
        host: "github.com",
        scope: "acme/web",
      });
      expect(
        yield* bound.detail({
          projectId: "web" as ProjectId,
          tracker: GITHUB,
          scope: "acme/web",
          key: "1",
        }),
      ).toMatchObject({ host: "github.com", writable: true });

      const resolved = yield* bound
        .resolveUrl("https://linear.app/acme/issue/ENG-1/issue-title", "web" as ProjectId)
        .pipe(Effect.result);
      expect(resolved).toMatchObject({
        _tag: "Success",
        success: {
          projectId: "web",
          tracker: LINEAR,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          writable: true,
        },
      });

      // Unbound, the standalone scope leaves the listing, but the environment's credential still
      // serves references, from a project with no repository (No project) too.
      listed.length = 0;
      const unbound = yield* makeService({ projects, trackers });
      const after = yield* unbound.list({ state: "open" });
      expect(listed).toEqual(["github github.com acme/web"]);
      expect(after.trackers.map((tracker) => tracker.tracker)).toEqual(["github"]);
      const noProjectRef = { ...linearRef, projectId: "notes" as ProjectId };
      expect(yield* unbound.detail(noProjectRef)).toMatchObject({
        projectId: "notes",
        host: "linear.app",
        writable: true,
      });
      yield* unbound.comment({ ...noProjectRef, body: "Follow-up" });
      yield* unbound.setState({ ...noProjectRef, state: "Done" });
      expect(
        yield* unbound.resolveUrl(
          "https://linear.app/acme/issue/ENG-1/issue-title",
          "notes" as ProjectId,
        ),
      ).toMatchObject({ projectId: "notes", host: "linear.app", key: "ENG-1", writable: true });
      expect(
        yield* Effect.flip(unbound.detail({ ...noProjectRef, host: "linear.example" })),
      ).toMatchObject({ _tag: "IssueUnavailableError", reason: "tracker-unsupported" });

      // A project with no remote at all can still be bound, and then has only the standalone one.
      const standaloneOnly = yield* makeService({
        projects,
        trackers,
        bindings: { ["notes" as ProjectId]: { tracker: LINEAR, scope: "OPS" } },
      });
      const notes = yield* standaloneOnly.list({ state: "open", projectId: "notes" as ProjectId });
      expect(notes.entries.map((entry) => [entry.projectId, entry.scope])).toEqual([
        ["notes", "OPS"],
      ]);

      // Bindings that cannot be read fail the listing; they are not taken for "none bound".
      const unreadable = yield* makeService({
        projects,
        trackers,
        unreadableBindings: true,
      });
      expect(yield* Effect.flip(unreadable.list({ state: "open" }))).toMatchObject({
        _tag: "IssueOperationError",
        operation: "listProjects",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not send a key its git host cannot hold to that host", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" }), project({ id: "notes" })],
        trackers: [fakeTracker(), fakeStandaloneTracker()],
        bindings: { ["notes" as ProjectId]: { tracker: LINEAR, scope: "ENG" } },
      });

      // ENG-7 names a Linear team, not a GitHub issue number, so acme/web's GitHub is the wrong tracker.
      const scope = yield* service
        .projectScope("web" as ProjectId, { key: "ENG-7" })
        .pipe(Effect.result);
      expect(scope).not.toMatchObject({ _tag: "Success", success: { tracker: GITHUB } });
    }).pipe(Effect.scoped),
  );

  it.effect("reads another team's key from a project bound to a named account", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [fakeTracker(), fakeStandaloneTracker()],
        bindings: {
          ["web" as ProjectId]: {
            tracker: LINEAR,
            accountId: IssueTrackerAccountId.make("second"),
            scope: "ENG",
          },
        },
      });

      const scope = yield* service.projectScope("web" as ProjectId, { key: "OPS-12" });
      expect(scope).toMatchObject({ tracker: LINEAR, scope: "ENG" });
    }).pipe(Effect.scoped),
  );
});
