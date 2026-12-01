import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
  SourceControlProviderKind,
  type OrchestrationProjectShell,
  type ProjectId,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";

import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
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

function makeService(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly trackers: ReadonlyArray<IssueTrackerApi>;
  readonly bindings?: Record<string, IssueTrackerProjectBinding>;
  /** Where the server keeps its state; a fresh temporary folder when absent. */
  readonly baseDir?: string;
  readonly readBindings?: ReturnType<
    IssueTrackerBindings.IssueTrackerBindingsRepository["Service"]["list"]
  >;
}) {
  return IssueService.IssueService.pipe(
    Effect.provide(
      IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(
              process.cwd(),
              input.baseDir ?? { prefix: "t3-issue-service-" },
            ).pipe(Layer.provideMerge(NodeServices.layer)),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () =>
                input.readBindings ??
                Effect.succeed(
                  new Map(
                    Object.entries(input.bindings ?? {}).map(([id, binding]) => [
                      id as ProjectId,
                      binding,
                    ]),
                  ),
                ),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers(input.trackers),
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

describe("IssueService", () => {
  it.effect("places a project where its host keeps its issues", () =>
    Effect.gen(function* () {
      const azure = IssueTrackerKind.make("azure-devops");
      const service = yield* makeService({
        projects: [
          project({
            id: "p",
            provider: "azure-devops",
            host: "dev.azure.com",
            repository: "acme/Web App/_git/web",
          }),
        ],
        trackers: [fakeTracker({ kind: azure })],
      });
      expect(yield* service.projectScope("p" as ProjectId)).toEqual({
        projectId: "p",
        tracker: "azure-devops",
        host: "dev.azure.com",
        scope: "acme/Web App",
      });
    }),
  );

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
    }),
  );

  it.effect(
    "does not call a GitHub issue URL unbrowsable when no project is a GitHub checkout",
    () =>
      Effect.gen(function* () {
        // A plain folder project, while GitHub itself is a supported tracker.
        const service = yield* makeService({
          projects: [project({ id: "folder" })],
          trackers: [fakeTracker()],
        });
        const resolved = yield* service
          .resolveUrl("https://github.com/acme/web/issues/1", "folder" as ProjectId)
          .pipe(Effect.result);
        if (resolved._tag === "Failure") {
          expect(resolved.failure).not.toMatchObject({
            _tag: "IssueUnavailableError",
            reason: "tracker-unsupported",
          });
        }
      }),
  );

  it.effect("resolves both legacy Azure work item URLs through the bound project", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("azure-devops");
      const host = "acme.visualstudio.com";
      const service = yield* makeService({
        projects: [
          project({ id: "api", repository: "Api/_git/api", provider: tracker, host }),
          project({
            id: "web",
            repository: "DefaultCollection/Web/_git/web",
            provider: tracker,
            host,
          }),
        ],
        trackers: [fakeTracker({ kind: tracker })],
      });
      for (const path of ["Web", "DefaultCollection/Web"]) {
        const ref = yield* service.resolveUrl(
          `https://${host}/${path}/_workitems/edit/9`,
          "api" as ProjectId,
        );
        expect(ref).toEqual({
          projectId: "web",
          tracker,
          host,
          scope: "DefaultCollection/Web",
          key: "9",
          writable: true,
        });
      }
    }),
  );

  it.effect("sends writes as interactive requests and reads as background ones", () =>
    Effect.gen(function* () {
      const interactive: Array<readonly [string, boolean]> = [];
      const record = (operation: string) =>
        Effect.gen(function* () {
          interactive.push([operation, yield* SourceControlRateLimit.Interactive]);
        });
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getComments: () =>
              record("comments").pipe(Effect.as({ comments: [], nextCursor: null })),
            comment: () => record("comment"),
          }),
        ],
      });
      const ref = {
        projectId: "web" as ProjectId,
        tracker: GITHUB,
        scope: "acme/web",
        key: "42",
      };
      yield* service.comments({ ...ref, cursor: "next" });
      yield* service.comment({ ...ref, body: "Repro attached." });
      expect(interactive).toEqual([
        ["comments", false],
        ["comment", true],
      ]);
    }),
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
    }),
  );

  it.effect("refuses what the tracker did not declare before calling it", () =>
    Effect.gen(function* () {
      let calls = 0;
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            setState: () =>
              Effect.sync(() => {
                calls += 1;
              }),
            setReaction: () =>
              Effect.sync(() => {
                calls += 1;
              }),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "1" };

      // The state is the tracker's own name, passed through: the tracker is what proves it.
      yield* service.setState({ ...ref, state: "In Review" });
      const reaction = yield* Effect.flip(
        service.react({ ...ref, content: "heart", reacted: true }),
      );
      expect(reaction._tag).toBe("IssueOperationError");
      expect(calls).toBe(1);
    }),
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
    }),
  );
});

describe("IssueService with a standalone tracker", () => {
  it.effect("reads bindings once per listing and sees changes on the next listing", () =>
    Effect.gen(function* () {
      const web = project({ id: "web", repository: "acme/web" });
      const docs = project({ id: "docs", repository: "acme/docs" });
      let reads = 0;
      let scope = "ENG";
      const service = yield* makeService({
        projects: [web, docs],
        trackers: [fakeTracker(), fakeStandaloneTracker()],
        readBindings: Effect.sync(() => {
          reads += 1;
          return new Map([[web.id, { tracker: LINEAR, scope }]]);
        }),
      });

      const first = yield* service.list({ state: "open" });
      expect(first.scopes?.map((entry) => entry.scope)).toEqual(["ENG", "acme/web", "acme/docs"]);
      expect(reads).toBe(1);

      scope = "OPS";
      const next = yield* service.list({ state: "open", refresh: true });
      expect(next.scopes?.map((entry) => entry.scope)).toEqual(["OPS", "acme/web", "acme/docs"]);
      expect(reads).toBe(2);

      const missing = yield* service.list({ state: "open", projectId: "missing" as ProjectId });
      expect(missing.scopes).toEqual([]);
      expect(reads).toBe(2);
    }),
  );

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
    }),
  );

  it.effect("rejects a URL from another workspace with the same team and issue key", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "web" })],
        trackers: [fakeStandaloneTracker()],
        bindings: { web: { tracker: LINEAR, scope: "ENG" } },
      });
      expect(
        yield* service.resolveUrl("https://linear.app/acme/issue/ENG-1/old-title"),
      ).toMatchObject({ key: "ENG-1", writable: true });
      const otherWorkspace = "https://linear.app/other-workspace/issue/ENG-1/old-title";
      // Bound or not, the link must name the workspace the environment's credential reaches.
      const unbound = yield* makeService({
        projects: [project({ id: "notes" })],
        trackers: [fakeStandaloneTracker()],
      });
      const refusal = {
        _tag: "Failure",
        failure: {
          _tag: "IssueOperationError",
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This issue URL does not belong to the connected workspace.",
        },
      };
      expect(yield* service.resolveUrl(otherWorkspace).pipe(Effect.result)).toMatchObject(refusal);
      expect(
        yield* unbound.resolveUrl(otherWorkspace, "notes" as ProjectId).pipe(Effect.result),
      ).toMatchObject(refusal);
    }),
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
        readBindings: Effect.fail(
          new PersistenceSqlError({
            operation: "IssueTrackerBindingsRepository.list",
            detail: "disk I/O error",
          }),
        ),
      });
      expect(yield* Effect.flip(unreadable.list({ state: "open" }))).toMatchObject({
        _tag: "IssueOperationError",
        operation: "listProjects",
      });
    }),
  );

  it.effect("orders merged entries by createdAt when sort is created and updatedAt otherwise", () =>
    Effect.gen(function* () {
      const seenSorts: string[] = [];
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) => {
              seenSorts.push(input.sort);
              if (input.scope === "acme/web") {
                return Effect.succeed({
                  items: [
                    {
                      ...issue("old-created-recent-update"),
                      createdAt: "2026-07-06T01:00:00+02:00",
                      updatedAt: "2026-07-10T00:00:00Z",
                    },
                  ],
                  nextCursor: null,
                });
              }
              return Effect.succeed({
                items: [
                  {
                    ...issue("new-created-older-update"),
                    createdAt: "2026-07-05T23:30:00Z",
                    updatedAt: "2026-07-06T00:00:00Z",
                  },
                ],
                nextCursor: null,
              });
            },
          }),
        ],
      });

      const byCreated = yield* service.list({ state: "open", sort: "created" });
      expect(seenSorts).toEqual(["created", "created"]);
      expect(byCreated.entries.map((entry) => entry.key)).toEqual([
        "new-created-older-update",
        "old-created-recent-update",
      ]);

      seenSorts.length = 0;
      const byUpdated = yield* service.list({ state: "open" });
      expect(seenSorts).toEqual(["updated", "updated"]);
      expect(byUpdated.entries.map((entry) => entry.key)).toEqual([
        "old-created-recent-update",
        "new-created-older-update",
      ]);
    }),
  );
});

const NOTES = IssueTrackerKind.make("notes");
const notesScope = (projectId: string) => ({
  projectId: projectId as ProjectId,
  tracker: NOTES,
  host: "notes",
  scope: "notes",
});
const newNote = {
  title: "Buy milk",
  body: "Two litres",
  labels: [] as ReadonlyArray<string>,
  assignees: [] as ReadonlyArray<string>,
};

/** A notes folder on disk beside the server's state, and the real notes tracker over it. */
const notesFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-service-" }),
  );
  const notesDir = path.join(baseDir, "notes");
  const { attachmentsDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  const notes = yield* NotesDriver.make({ directory: Effect.succeed(notesDir) });
  const service = yield* makeService({
    baseDir,
    projects: [project({ id: "p" })],
    trackers: [notes],
  });
  const stageUpload = (input: {
    readonly id: string;
    readonly extension: string;
    readonly contents: Uint8Array;
  }) =>
    fs
      .makeDirectory(attachmentsDir, { recursive: true })
      .pipe(
        Effect.andThen(
          fs.writeFile(path.join(attachmentsDir, `${input.id}${input.extension}`), input.contents),
        ),
        Effect.as(input.id),
      );
  return { fs, path, notesDir, attachmentsDir, notes, service, stageUpload };
}).pipe(Effect.provide(NodeServices.layer));

const textBytes = new TextEncoder().encode("hello");
const pngBytes = new Uint8Array([137, 80, 78, 71]);

describe("IssueService notes", () => {
  it.effect("resolves a note's image to its verified absolute path", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, path, notesDir, service, stageUpload } = yield* notesFixture;
        const name = "diagram.png";
        const imageId = yield* stageUpload({
          id: createPendingAttachmentId(),
          extension: ".png",
          contents: pngBytes,
        });
        const { key } = yield* service.create({
          ...notesScope("p"),
          ...newNote,
          attachmentIds: [imageId],
          attachmentNames: [name],
        });
        const ref = { ...notesScope("p"), key };
        const verifiedPath = yield* service.attachmentFile(ref, name);
        expect(verifiedPath).toBe(path.join(notesDir, "attachments", key, name));
        expect(new Uint8Array(yield* fs.readFile(verifiedPath))).toEqual(pngBytes);

        yield* fs.remove(path.join(notesDir, `${key}.md`));
        expect(yield* service.attachmentFile(ref, name).pipe(Effect.flip)).toMatchObject({
          _tag: "IssueOperationError",
          operation: "attachmentFile",
          reason: "not-found",
        });
      }),
    ),
  );

  it.effect("requires both attachment capability and path resolution from the tracker", () =>
    Effect.gen(function* () {
      const ref = {
        projectId: "web" as ProjectId,
        tracker: GITHUB,
        scope: "acme/web",
        key: "1",
      };
      const attachmentPath = () => Effect.die("Attachment lookup must not run");
      for (const tracker of [
        fakeTracker({ attachmentPath }),
        fakeTracker({ capabilities: { ...fakeTracker().capabilities, attachments: true } }),
      ]) {
        const service = yield* makeService({
          projects: [project({ id: "web", repository: "acme/web" })],
          trackers: [tracker],
        });
        expect(yield* service.attachmentFile(ref, "diagram.png").pipe(Effect.flip)).toMatchObject({
          _tag: "IssueOperationError",
          operation: "attachmentFile",
          detail: "This tracker does not support attachment reads.",
        });
      }

      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [],
      });
      expect(yield* service.attachmentFile(ref, "diagram.png").pipe(Effect.flip)).toMatchObject({
        _tag: "IssueUnavailableError",
        reason: "tracker-unsupported",
      });
    }),
  );

  it.effect("adds both uploaded images to an existing note and keeps its existing file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, path, notesDir, service, stageUpload } = yield* notesFixture;
        const original = yield* stageUpload({
          id: createPendingAttachmentId(".txt"),
          extension: ".txt",
          contents: textBytes,
        });
        const first = yield* stageUpload({
          id: createPendingAttachmentId(".png"),
          extension: ".png",
          contents: pngBytes,
        });
        const second = yield* stageUpload({
          id: createPendingAttachmentId(".png"),
          extension: ".png",
          contents: new Uint8Array([137, 80, 78, 71, 1]),
        });
        const scope = notesScope("p");
        const { key } = yield* service.create({
          ...scope,
          ...newNote,
          attachmentIds: [original],
          attachmentNames: ["original.txt"],
        });
        const ref = { ...scope, key };

        yield* service.update({
          ...ref,
          addAttachmentIds: [first, second],
          addAttachmentNames: ["diagram.png", "sketch.png"],
        });

        const folder = path.join(notesDir, "attachments", key);
        expect((yield* fs.readDirectory(folder)).sort()).toEqual([
          "diagram.png",
          "original.txt",
          "sketch.png",
        ]);
        expect(Array.from(yield* fs.readFile(path.join(folder, "diagram.png")))).toEqual([
          137, 80, 78, 71,
        ]);
        expect(Array.from(yield* fs.readFile(path.join(folder, "sketch.png")))).toEqual([
          137, 80, 78, 71, 1,
        ]);
        expect(yield* fs.readFileString(path.join(folder, "original.txt"))).toBe("hello");
        const { entries } = yield* service.list({ state: "all", host: "notes" });
        expect(entries.map((entry) => [entry.key, entry.attachmentCount])).toEqual([[key, 3]]);
      }),
    ),
  );

  it.effect("adds a pending upload by id alone and accepts a removal-only update", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, path, notesDir, service, stageUpload } = yield* notesFixture;
        const id = yield* stageUpload({
          id: createPendingAttachmentId(".png"),
          extension: ".png",
          contents: pngBytes,
        });
        const scope = notesScope("p");
        const { key } = yield* service.create({ ...scope, ...newNote });
        const ref = { ...scope, key };
        const folder = path.join(notesDir, "attachments", key);

        yield* service.update({ ...ref, addAttachmentIds: [id] });
        expect((yield* service.detail(ref)).attachments).toEqual([
          { name: `${id}.png`, mimeType: "image/png", sizeBytes: 4 },
        ]);

        yield* service.update({ ...ref, removeAttachmentNames: [`${id}.png`] });
        expect(yield* fs.readDirectory(folder)).toEqual([]);
        expect((yield* service.detail(ref)).attachments).toEqual([]);
        const { entries } = yield* service.list({ state: "all", host: "notes" });
        expect(entries.map((entry) => [entry.key, entry.attachmentCount])).toEqual([[key, 0]]);
      }),
    ),
  );

  it.effect.each([
    { uploads: 1, names: ["diagram.png", "sketch.png"] },
    { uploads: 2, names: ["diagram.png"] },
    { uploads: 0, names: ["diagram.png"] },
  ])("refuses $uploads uploads with the wrong number of names", ({ uploads, names }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, path, notesDir, service, stageUpload } = yield* notesFixture;
        const scope = notesScope("p");
        const { key } = yield* service.create({ ...scope, ...newNote });
        const ids = yield* Effect.forEach(Array.from({ length: uploads }), () =>
          stageUpload({
            id: createPendingAttachmentId(".png"),
            extension: ".png",
            contents: pngBytes,
          }),
        );

        const refused = yield* service
          .update({
            ...scope,
            key,
            title: "Changed",
            ...(uploads === 0 ? {} : { addAttachmentIds: ids }),
            addAttachmentNames: names,
          })
          .pipe(Effect.flip);

        expect(refused).toMatchObject({
          _tag: "IssueOperationError",
          operation: "update",
          detail: "Each attachment needs exactly one file name.",
        });
        expect(yield* fs.exists(path.join(notesDir, "attachments", key))).toBe(false);
        expect((yield* service.detail({ ...scope, key })).title).toBe("Buy milk");
      }),
    ),
  );

  it.effect.each(["missing", "malformed", "claimed"] as const)(
    "refuses a %s upload before applying any of the update",
    (kind) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, path, notesDir, service, stageUpload } = yield* notesFixture;
          const scope = notesScope("p");
          const { key } = yield* service.create({ ...scope, ...newNote });
          const extension = ".png";
          const good = yield* stageUpload({
            id: createPendingAttachmentId(extension),
            extension,
            contents: pngBytes,
          });
          const bad =
            kind === "claimed"
              ? yield* stageUpload({
                  id: createAttachmentId("thread-1", extension)!,
                  extension,
                  contents: pngBytes,
                })
              : kind === "missing"
                ? createPendingAttachmentId(extension)
                : "invalid-id";

          const refused = yield* service
            .update({ ...scope, key, addAttachmentIds: [good, bad] })
            .pipe(Effect.flip);

          expect(refused).toMatchObject({
            _tag: "IssueOperationError",
            operation: "update",
            detail: `Attachment ${bad} is not a pending upload, or it expired.`,
          });
          expect(yield* fs.exists(path.join(notesDir, "attachments", key))).toBe(false);
        }),
      ),
  );

  it.effect(
    "requires attachment capability for additions and removals, and allows other edits",
    () =>
      Effect.gen(function* () {
        const edits: Array<string | undefined> = [];
        const service = yield* makeService({
          projects: [project({ id: "web", repository: "acme/web" })],
          trackers: [
            fakeTracker({
              update: ({ title }) =>
                Effect.sync(() => {
                  edits.push(title);
                }),
            }),
          ],
        });
        const ref = {
          projectId: "web" as ProjectId,
          tracker: GITHUB,
          scope: "acme/web",
          key: "1",
        };
        for (const fields of [
          { addAttachmentIds: [createPendingAttachmentId(".png")] },
          { removeAttachmentNames: ["sketch.png"] },
          { addAttachmentNames: ["sketch.png"] },
        ]) {
          expect(yield* service.update({ ...ref, ...fields }).pipe(Effect.flip)).toMatchObject({
            _tag: "IssueOperationError",
            operation: "update",
            detail: "This tracker does not support attachments.",
          });
        }

        expect(yield* service.update(ref).pipe(Effect.flip)).toMatchObject({
          _tag: "IssueOperationError",
          operation: "update",
          detail: "Nothing to change.",
        });
        yield* service.update({ ...ref, title: "New title" });
        expect(edits).toEqual(["New title"]);
      }),
  );

  it.effect("lists notes for a project with no tracker connection or credential", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { notes, service } = yield* notesFixture;
        yield* notes.create!({
          cwd: "/w/p",
          host: "notes",
          scope: "notes",
          ...newNote,
        });

        const result = yield* service.list({ state: "open" });

        expect(result.entries.map((entry) => [entry.title, entry.host, entry.scope])).toEqual([
          ["Buy milk", "notes", "notes"],
        ]);
        expect(result.trackers).toEqual([
          expect.objectContaining({ tracker: "notes", host: "notes", configured: true }),
        ]);
      }),
    ),
  );

  it.effect("reads the notes folder once however many projects there are", () =>
    Effect.gen(function* () {
      let reads = 0;
      const service = yield* makeService({
        projects: [project({ id: "one" }), project({ id: "two" })],
        trackers: [
          fakeTracker({
            kind: NOTES,
            listIssues: () =>
              Effect.sync(() => {
                reads += 1;
                return { items: [issue("note-1")], nextCursor: null };
              }),
          }),
        ],
      });

      const result = yield* service.list({ state: "open" });

      expect(reads).toBe(1);
      expect(result.entries.map((entry) => entry.key)).toEqual(["note-1"]);
      expect(result.scopes).toEqual([
        { projectId: "one", tracker: "notes", host: "notes", scope: "notes" },
      ]);
      expect(result.trackers).toEqual([
        expect.objectContaining({ host: "notes", projectCount: 2 }),
      ]);
    }),
  );

  it.effect("files an unscoped issue in the project's own tracker, not in notes", () =>
    Effect.gen(function* () {
      const filedIn: string[] = [];
      const record = (tracker: string) =>
        fakeTracker({
          kind: IssueTrackerKind.make(tracker),
          create: (input) =>
            Effect.sync(() => {
              filedIn.push(`${tracker}:${input.scope}`);
              return { key: "9", displayKey: "#9", url: "https://example.test/9" };
            }),
        });
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" }), project({ id: "bare" })],
        trackers: [record("github"), record("notes")],
      });

      const unscoped = yield* service.projectScope("web" as ProjectId);
      yield* service.create({ ...unscoped, ...newNote });
      const named = yield* service.projectScope("web" as ProjectId, { scope: "notes" });
      yield* service.create({ ...named, ...newNote });

      expect(unscoped).toMatchObject({ tracker: "github", scope: "acme/web" });
      expect(named).toMatchObject({ tracker: "notes", host: "notes", scope: "notes" });
      expect(filedIn).toEqual(["github:acme/web", "notes:notes"]);
      // With nothing else to file in, notes is the project's tracker.
      expect(yield* service.projectScope("bare" as ProjectId)).toMatchObject({ tracker: "notes" });
    }),
  );

  it.effect("copies a create's pending uploads into the note", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, path, notesDir, notes, service, stageUpload } = yield* notesFixture;
        const fileId = yield* stageUpload({
          id: createPendingAttachmentId(".txt"),
          extension: ".txt",
          contents: textBytes,
        });
        const imageId = yield* stageUpload({
          id: createPendingAttachmentId(),
          extension: ".png",
          contents: pngBytes,
        });

        const created = yield* service.create({
          ...notesScope("p"),
          ...newNote,
          attachmentIds: [fileId, imageId],
        });

        const folder = path.join(notesDir, "attachments", created.key);
        const stored = yield* fs.readDirectory(folder);
        expect(stored.sort()).toEqual([`${imageId}.png`, `${fileId}.txt`].sort());
        expect(Array.from(yield* fs.readFile(path.join(folder, `${fileId}.txt`)))).toEqual(
          Array.from(textBytes),
        );
        expect(Array.from(yield* fs.readFile(path.join(folder, `${imageId}.png`)))).toEqual(
          Array.from(pngBytes),
        );
        expect(
          (yield* notes.listAttachments!({
            cwd: "/w/p",
            host: "notes",
            scope: "notes",
            key: created.key,
          }))
            .map((file) => [file.name, file.mimeType, file.sizeBytes])
            .sort(),
        ).toEqual(
          [
            [`${fileId}.txt`, "text/plain", 5],
            [`${imageId}.png`, "image/png", 4],
          ].sort(),
        );
      }),
    ),
  );

  it.effect(
    "refuses a create that names an id that is not a pending upload, and writes no note",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, notesDir, service, stageUpload } = yield* notesFixture;
          const pending = yield* stageUpload({
            id: createPendingAttachmentId(".txt"),
            extension: ".txt",
            contents: textBytes,
          });
          const claimed = yield* stageUpload({
            id: createAttachmentId("thread-1", ".txt")!,
            extension: ".txt",
            contents: textBytes,
          });
          const missing = createPendingAttachmentId(".txt");

          for (const bad of [claimed, missing, "../etc/passwd", "pending"]) {
            const refused = yield* service
              .create({ ...notesScope("p"), ...newNote, attachmentIds: [pending, bad] })
              .pipe(Effect.result);
            expect(refused).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "IssueOperationError", operation: "create" },
            });
          }

          // Nothing was written, not even the folder: the valid id beside a bad one is refused too.
          expect(yield* fs.exists(notesDir)).toBe(false);
          expect((yield* service.list({ state: "open" })).entries).toEqual([]);
        }),
      ),
  );

  it.effect("snapshots a note as it is now, with fresh pending ids for its files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, notes, service, attachmentsDir, stageUpload } = yield* notesFixture;
        const fileId = yield* stageUpload({
          id: createPendingAttachmentId(".txt"),
          extension: ".txt",
          contents: textBytes,
        });
        const imageId = yield* stageUpload({
          id: createPendingAttachmentId(),
          extension: ".png",
          contents: pngBytes,
        });
        const created = yield* service.create({
          ...notesScope("p"),
          ...newNote,
          repository: "acme/web",
          attachmentIds: [fileId, imageId],
        });
        const ref = { ...notesScope("p"), key: created.key };
        // Read through the detail cache first; the snapshot must still see the later edit.
        yield* service.detail(ref);
        yield* notes.update!({
          cwd: "/w/p",
          host: "notes",
          scope: "notes",
          key: created.key,
          body: "Edited elsewhere",
        });

        const first = yield* service.snapshot(ref);
        const second = yield* service.snapshot(ref);

        expect(first).toMatchObject({
          title: "Buy milk",
          state: { category: "open", name: "Open" },
          repository: "acme/web",
          body: "Edited elsewhere",
        });
        expect(
          first.attachments.map((file) => [file.kind, file.mimeType, file.sizeBytes]).sort(),
        ).toEqual([
          ["file", "text/plain", 5],
          ["image", "image/png", 4],
        ]);
        const ids = [...first.attachments, ...second.attachments].map((file) => file.attachmentId);
        expect(new Set(ids).size).toBe(4);
        for (const id of ids) {
          expect(id.startsWith("pending-")).toBe(true);
          expect([fileId, imageId]).not.toContain(id);
        }
        for (const file of first.attachments) {
          const stored = resolveAttachmentPathById({
            attachmentsDir,
            attachmentId: file.attachmentId,
          });
          expect(stored).not.toBeNull();
          expect(Array.from(yield* fs.readFile(stored!))).toEqual(
            Array.from(file.kind === "image" ? pngBytes : textBytes),
          );
        }
      }),
    ),
  );

  it.effect("snapshots a note with no files as just its text", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { service } = yield* notesFixture;
        const created = yield* service.create({ ...notesScope("p"), ...newNote });

        const result = yield* service.snapshot({ ...notesScope("p"), key: created.key });

        expect(result).toMatchObject({ title: "Buy milk", body: "Two litres", repository: null });
        expect(result.attachments).toEqual([]);
      }),
    ),
  );

  it.effect("refuses attachment ids and snapshots on a tracker without the capability", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-capability-" }),
        );
        const { attachmentsDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
        const id = createPendingAttachmentId(".txt");
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });
        yield* fs.writeFile(path.join(attachmentsDir, `${id}.txt`), textBytes);
        let created = 0;
        const service = yield* makeService({
          baseDir,
          projects: [project({ id: "web", repository: "acme/web" })],
          trackers: [
            fakeTracker({
              create: () =>
                Effect.sync(() => {
                  created += 1;
                  return { key: "1", displayKey: "#1", url: "https://example.test/1" };
                }),
            }),
          ],
        });
        const github = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web" };

        const refusedCreate = yield* service
          .create({ ...github, ...newNote, attachmentIds: [id] })
          .pipe(Effect.result);
        const refusedSnapshot = yield* service
          .snapshot({ ...github, key: "1" })
          .pipe(Effect.result);
        yield* service.create({ ...github, ...newNote, attachmentIds: [] });

        expect(refusedCreate).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "IssueOperationError", operation: "create" },
        });
        expect(refusedSnapshot).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "IssueOperationError", operation: "snapshot" },
        });
        // An empty list is not an attachment request, and the refused create never reached the tracker.
        expect(created).toBe(1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("names a note's files as the user named the uploads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, path, notesDir, notes, service, stageUpload } = yield* notesFixture;
        const pdfId = yield* stageUpload({
          id: createPendingAttachmentId(".pdf"),
          extension: ".pdf",
          contents: textBytes,
        });
        const pngId = yield* stageUpload({
          id: createPendingAttachmentId(),
          extension: ".png",
          contents: pngBytes,
        });

        const created = yield* service.create({
          ...notesScope("p"),
          ...newNote,
          attachmentIds: [pdfId, pngId],
          attachmentNames: ["design-spec.pdf", "Screenshot 2026-12-01.png"],
        });

        const folder = path.join(notesDir, "attachments", created.key);
        expect((yield* fs.readDirectory(folder)).sort()).toEqual([
          "Screenshot 2026-12-01.png",
          "design-spec.pdf",
        ]);
        expect(
          (yield* notes.listAttachments!({
            cwd: "/w/p",
            host: "notes",
            scope: "notes",
            key: created.key,
          })).map((file) => [file.name, file.mimeType]),
        ).toEqual([
          ["Screenshot 2026-12-01.png", "image/png"],
          ["design-spec.pdf", "application/pdf"],
        ]);
      }),
    ),
  );

  it.effect("keeps an upload's name to one plain file name inside the note's folder", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, path, notesDir, service, stageUpload } = yield* notesFixture;
        const stage = () =>
          stageUpload({
            id: createPendingAttachmentId(".txt"),
            extension: ".txt",
            contents: textBytes,
          });
        const ids = [yield* stage(), yield* stage(), yield* stage(), yield* stage()];

        const created = yield* service.create({
          ...notesScope("p"),
          ...newNote,
          attachmentIds: ids,
          attachmentNames: ["../../evil.sh", ".bashrc", "same.txt", "same.txt"],
        });

        const folder = path.join(notesDir, "attachments", created.key);
        const stored = (yield* fs.readDirectory(folder)).sort();
        expect(stored).toHaveLength(4);
        expect(stored).toContain("evil.sh");
        expect(stored).toContain("bashrc");
        expect(stored.filter((name) => /^same.*\.txt$/u.test(name))).toHaveLength(2);
        expect(stored.some((name) => name.startsWith(".") || /[/\\]/u.test(name))).toBe(false);
        expect(yield* fs.exists(path.join(notesDir, "evil.sh"))).toBe(false);
        expect(yield* fs.exists(path.join(notesDir, "attachments", "evil.sh"))).toBe(false);
      }),
    ),
  );

  it.effect("refuses a create whose names do not match its uploads, and writes no note", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, notesDir, service, stageUpload } = yield* notesFixture;
        const id = yield* stageUpload({
          id: createPendingAttachmentId(".txt"),
          extension: ".txt",
          contents: textBytes,
        });

        const refused = yield* service
          .create({
            ...notesScope("p"),
            ...newNote,
            attachmentIds: [id],
            attachmentNames: ["a.txt", "b.txt"],
          })
          .pipe(Effect.result);

        expect(refused).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "IssueOperationError", operation: "create" },
        });
        expect(yield* fs.exists(notesDir)).toBe(false);
      }),
    ),
  );

  it.effect("lists a note's files in its detail without copying them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, attachmentsDir, service, stageUpload } = yield* notesFixture;
        const fileId = yield* stageUpload({
          id: createPendingAttachmentId(".txt"),
          extension: ".txt",
          contents: textBytes,
        });
        const imageId = yield* stageUpload({
          id: createPendingAttachmentId(),
          extension: ".png",
          contents: pngBytes,
        });
        const created = yield* service.create({
          ...notesScope("p"),
          ...newNote,
          attachmentIds: [fileId, imageId],
          attachmentNames: ["trace.txt", "shot.png"],
        });
        const before = (yield* fs.readDirectory(attachmentsDir)).sort();

        const detail = yield* service.detail({ ...notesScope("p"), key: created.key });
        yield* service.detail({ ...notesScope("p"), key: created.key });

        expect(detail.attachments).toEqual([
          { name: "shot.png", mimeType: "image/png", sizeBytes: 4 },
          { name: "trace.txt", mimeType: "text/plain", sizeBytes: 5 },
        ]);
        expect((yield* fs.readDirectory(attachmentsDir)).sort()).toEqual(before);
      }),
    ),
  );

  it.effect("serves a note's text as the file has it now, not as it was read before", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { notes, service } = yield* notesFixture;
        const created = yield* service.create({ ...notesScope("p"), ...newNote });
        const ref = { ...notesScope("p"), key: created.key };
        expect((yield* service.detail(ref)).body).toBe("Two litres");

        yield* notes.update!({
          cwd: "/w/p",
          host: "notes",
          scope: "notes",
          key: created.key,
          body: "Fixed in an editor, a moment later",
        });

        expect((yield* service.detail(ref)).body).toBe("Fixed in an editor, a moment later");
      }),
    ),
  );

  it.effect("keeps notes whose keys differ only in case apart", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "p" })],
        trackers: [
          fakeTracker({
            kind: NOTES,
            getIssue: (input) =>
              Effect.succeed({ ...issue(input.key), title: `Note ${input.key}` }),
          }),
        ],
      });

      const upper = yield* service.detail({ ...notesScope("p"), key: "TODO" });
      const lower = yield* service.detail({ ...notesScope("p"), key: "todo" });

      expect([upper.title, lower.title]).toEqual(["Note TODO", "Note todo"]);
    }),
  );

  it.effect("sends only the files a message can carry, and copies nothing else", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-limits-" }),
        );
        const { attachmentsDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
        const real = path.join(baseDir, "real.bin");
        yield* fs.writeFile(real, textBytes);
        const MiB = 1024 * 1024;
        // A skipped file has no bytes on disk: copying it would fail the snapshot.
        const missing = (name: string) => path.join(baseDir, "missing", name);
        const file = (name: string, mimeType: string, sizeBytes: number, onDisk = false) => ({
          name,
          mimeType,
          sizeBytes,
          path: onDisk ? real : missing(name),
        });
        const images = Array.from({ length: 9 }, (_, index) =>
          file(`img${index + 1}.png`, "image/png", 10 * MiB, index < 8),
        );
        const service = yield* makeService({
          baseDir,
          projects: [project({ id: "p" })],
          trackers: [
            fakeTracker({
              kind: NOTES,
              capabilities: { ...fakeTracker().capabilities, attachments: true },
              listAttachments: () =>
                Effect.succeed([
                  file("empty.txt", "text/plain", 0),
                  file("huge.png", "image/png", 10 * MiB + 1),
                  file("huge.zip", "application/zip", 50 * MiB + 1),
                  ...images,
                  file("ok.txt", "text/plain", 5, true),
                  file("limit.zip", "application/zip", 50 * MiB, true),
                ]),
            }),
          ],
        });

        const first = yield* service.snapshot({ ...notesScope("p"), key: "n" });

        expect(first.attachments.map((entry) => entry.name).sort()).toEqual(
          [...images.slice(0, 8).map((entry) => entry.name), "limit.zip", "ok.txt"].sort(),
        );
        expect(first.skipped).toEqual([
          { name: "empty.txt", sizeBytes: 0, reason: "empty" },
          { name: "huge.png", sizeBytes: 10 * MiB + 1, reason: "image-too-large" },
          { name: "huge.zip", sizeBytes: 50 * MiB + 1, reason: "file-too-large" },
          { name: "img9.png", sizeBytes: 10 * MiB, reason: "images-total-too-large" },
        ]);
        expect(yield* fs.readDirectory(attachmentsDir)).toHaveLength(10);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves skipped out of a snapshot where every file can be sent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { service } = yield* notesFixture;
        const created = yield* service.create({ ...notesScope("p"), ...newNote });

        const result = yield* service.snapshot({ ...notesScope("p"), key: created.key });

        expect("skipped" in result).toBe(false);
      }),
    ),
  );

  it.effect("finds a note by its key or its file URL in a project that also has a git host", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-key-" }),
        );
        const folderNotes = yield* NotesDriver.make({
          directory: Effect.succeed(path.join(baseDir, "notes")),
        });
        const service = yield* makeService({
          baseDir,
          projects: [project({ id: "web", repository: "acme/web" })],
          trackers: [fakeTracker(), folderNotes],
        });
        const web = "web" as ProjectId;
        const created = yield* service.create({
          projectId: web,
          tracker: NOTES,
          host: "notes",
          scope: "notes",
          ...newNote,
        });

        expect(yield* service.projectScope(web, { key: created.key })).toMatchObject({
          tracker: "notes",
          host: "notes",
          scope: "notes",
        });
        expect(yield* service.projectScope(web, { key: "42" })).toMatchObject({
          tracker: "github",
          scope: "acme/web",
        });
        expect(yield* service.resolveUrl(created.url, web)).toMatchObject({
          projectId: "web",
          tracker: "notes",
          host: "notes",
          scope: "notes",
          key: created.key,
          writable: true,
          issue: { title: "Buy milk", body: "Two litres" },
        });
        expect(yield* service.resolveUrl(created.url)).toMatchObject({ key: created.key });
        const elsewhere = new URL(created.url);
        elsewhere.pathname = elsewhere.pathname.replace("/notes/", "/other/");
        expect(yield* service.resolveUrl(elsewhere.href, web).pipe(Effect.flip)).toMatchObject({
          _tag: "IssueOperationError",
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("finds a note beyond the 200 most recent by the word typed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-search-" }),
        );
        let tick = 0;
        const notes = yield* NotesDriver.make({
          directory: Effect.succeed(path.join(baseDir, "notes")),
          now: () =>
            DateTime.toDateUtc(DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + (tick += 1) * 1000)),
        });
        const service = yield* makeService({
          baseDir,
          projects: [project({ id: "p" })],
          trackers: [notes],
        });
        const file = (title: string) =>
          notes.create!({
            cwd: "/w/p",
            host: "notes",
            scope: "notes",
            title,
            body: "",
            labels: [],
            assignees: [],
          });
        yield* file("March invoice for Acme");
        for (let index = 0; index < 250; index += 1) yield* file(`Meeting notes ${index}`);

        const firstPage = yield* service.list({ state: "all", host: "notes", limit: 200 });
        const searched = yield* service.list({
          state: "all",
          host: "notes",
          limit: 200,
          query: "invoice",
        });

        expect(firstPage.entries).toHaveLength(200);
        expect(firstPage.entries.map((entry) => entry.title)).not.toContain(
          "March invoice for Acme",
        );
        expect(searched.entries.map((entry) => entry.title)).toEqual(["March invoice for Acme"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the notesDirectory setting as it is now, on every call", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const settings = yield* ServerSettings.ServerSettingsService;
      const folder = notesDirectoryOf(settings, path);

      expect(yield* folder).toBe("/state/notes");
      yield* settings.updateSettings({ notesDirectory: "/elsewhere/notes" });
      expect(yield* folder).toBe("/elsewhere/notes");
      yield* settings.updateSettings({ notesDirectory: "/other" });
      expect(yield* folder).toBe("/other");
      yield* settings.updateSettings({ notesDirectory: null });
      expect(yield* folder).toBe("/state/notes");
    }).pipe(Effect.provide(Layer.merge(ServerSettings.layerTest(), NodeServices.layer))),
  );
});

const notesDirectoryOf = (
  settings: ServerSettings.ServerSettingsService["Service"],
  path: Path.Path,
) => IssueTrackerRegistry.notesDirectory(settings, "/state", path);
