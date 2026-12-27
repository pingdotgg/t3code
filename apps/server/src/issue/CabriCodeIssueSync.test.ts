/** A whole server's issue services against the real cloud: links, bindings, refreshes, MCP tools. */
import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";

import {
  type Cloud,
  type CloudUser,
  makeMachine,
  startCloud,
} from "../../../cloud/src/testkit/cloudServer.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as IssuesHandlers from "../mcp/toolkits/issues/handlers.ts";
import { IssuesToolkit } from "../mcp/toolkits/issues/tools.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as CabriCodeIssueSync from "./CabriCodeIssueSync.ts";
import * as IssueService from "./IssueService.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

/** The address the machine knows; requests to it are carried to the cloud under test. */
const SERVER = "https://cloud.test";
const WEB = ProjectId.make("project-web");
const API = ProjectId.make("project-api");
const THREAD = ThreadId.make("thread-1");
const RUN = RunId.make("run-1");
const CODEX = ProviderInstanceId.make("codex");
const AT = "2026-08-01T00:00:00.000Z";

let cloud: Cloud;
let ada: CloudUser;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true, publicOrigin: SERVER });
  ada = await cloud.signUp("Ada");
  for (const key of ["WEB", "API"]) {
    await ada.api("POST", `/v1/orgs/${ada.orgId}/issue-scopes`, { key, name: key });
  }
  // Another of Ada's machines already chose where this repository's issues live.
  await ada.api("PUT", `/v1/orgs/${ada.orgId}/repo-bindings`, {
    canonicalRepoKey: "github.com/acme/web",
    scopeKey: "WEB",
  });
});
afterAll(() => cloud.stop());

/** The testkit's machines address its default http origin; issue links need an https one. */
const linkMachine = Effect.fn("linkMachine")(function* () {
  const machine = makeMachine();
  const linked = yield* Effect.promise(() =>
    cloud.link(ada, {
      ...machine,
      linkProof: (challenge) => machine.linkProof(challenge, { aud: SERVER }),
    }),
  );
  return { ...machine, credential: linked.environmentCredential };
});

const project = (id: ProjectId, name: string): OrchestrationProjectShell => ({
  id,
  title: name,
  workspaceRoot: `/workspace/${name}`,
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: `github.com/acme/${name}`,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `git@github.com:acme/${name}.git`,
    },
  },
  createdAt: AT,
  updatedAt: AT,
});
const projects = [project(WEB, "web"), project(API, "api")];

const startMachine = Effect.fn("startMachine")(function* () {
  const machine = yield* linkMachine();
  const environmentId = EnvironmentId.make(machine.environmentId);
  /** Every write this machine sent the cloud, once answered. */
  const writes = yield* Queue.unbounded<string>();
  const notified = yield* Queue.unbounded<void>();
  const layerHttp = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.make((request) =>
        client
          .execute(
            HttpClientRequest.setUrl(
              request,
              request.url.replace(SERVER, `http://127.0.0.1:${cloud.port}`),
            ),
          )
          .pipe(
            Effect.tap(() =>
              request.method === "PUT"
                ? Queue.offer(writes, request.url.split("/").at(-1)!)
                : Effect.void,
            ),
          ),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "cabricode-issue-sync-",
    name: "issue-sync",
    environmentDescriptor: {
      environmentId,
      label: "This machine",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: true },
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const encoder = new TextEncoder();
      yield* secrets.set(RELAY_URL_SECRET, encoder.encode(SERVER));
      yield* secrets.set(RELAY_ISSUER_SECRET, encoder.encode(SERVER));
      yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encoder.encode(machine.credential));
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("seed:thread"),
            type: "thread.created",
            threadId: THREAD,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection({ ...liveThreadShell(THREAD), projectId: WEB }).thread,
          },
          // Only an agent whose run is live may write.
          {
            id: EventId.make("seed:run"),
            type: "run.created",
            threadId: THREAD,
            runId: RUN,
            occurredAt: DateTime.makeUnsafe(0),
            payload: {
              id: RUN,
              threadId: THREAD,
              ordinal: 1,
              providerInstanceId: CODEX,
              modelSelection: { instanceId: CODEX, model: "gpt-5" },
              providerThreadId: null,
              userMessageId: MessageId.make("message-1"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running",
              requestedAt: DateTime.makeUnsafe(0),
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
    }),
  );
  const layerSupport = Layer.mergeAll(layerSeed, IssueTrackerBindings.layer, layerHttp).pipe(
    Layer.provideMerge(layerBase),
  );
  const layerProjects = Layer.effect(
    ProjectService.ProjectService,
    Effect.map(ProjectService.ProjectService, (real) =>
      ProjectService.ProjectService.of({
        ...real,
        getShell: (id) => Effect.succeed(Option.fromNullishOr(projects.find((p) => p.id === id))),
        listShells: () => Effect.succeed(projects),
      }),
    ),
  );
  const layerIssues = Layer.mergeAll(IssueService.layer, IssueTrackerConnections.layer).pipe(
    Layer.provide(IssueTrackerRegistry.layer),
    Layer.provideMerge(layerProjects),
    Layer.provideMerge(layerSupport),
  );
  const context = yield* Layer.build(
    Layer.merge(
      McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer),
      CabriCodeIssueSync.layer.pipe(
        Layer.provide(
          Layer.succeed(PullRequestService.PullRequestService, {
            notifyLinkedThreadsChanged: Effect.asVoid(Queue.offer(notified, undefined)),
          } as unknown as PullRequestService.PullRequestService["Service"]),
        ),
      ),
    ).pipe(Layer.provideMerge(ThreadIssueService.layer), Layer.provideMerge(layerIssues)),
  );
  const toolkit = yield* IssuesToolkit.pipe(Effect.provideContext(context));
  const call = <Name extends keyof typeof IssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider-session-1",
        thread: {
          threadId: THREAD,
          providerSessionId: "provider-session-1",
          providerInstanceId: CODEX,
        },
        client: undefined,
        capabilities: new Set(["issues" as const]),
        issuedAt: 1,
      }),
      Effect.provideContext(context),
    );
  return {
    environmentId,
    call,
    writes,
    notified,
    sync: Context.get(context, CabriCodeIssueSync.CabriCodeIssueSync),
    connections: Context.get(context, IssueTrackerConnections.IssueTrackerConnections),
    orchestrator: Context.get(context, Orchestrator.OrchestratorV2),
  };
});

it.live("keeps a linked machine's issues, threads and repositories in step with its cloud", () =>
  Effect.gen(function* () {
    const { call, connections, environmentId, notified, orchestrator, sync, writes } =
      yield* startMachine();
    const refreshes = yield* Queue.unbounded<number>();
    yield* sync.refreshes.pipe(
      Stream.runForEach((revision) => Queue.offer(refreshes, revision)),
      Effect.forkScoped,
    );

    // Connecting binds the repository the cloud knows, reads nothing twice, and signs in by itself.
    expect(yield* Queue.take(writes)).toBe("thread-links");
    const first = yield* Queue.take(refreshes);
    yield* Queue.take(notified);
    const connected = yield* connections.list;
    expect(connected.bindings).toEqual({ [WEB]: { tracker: CABRICODE_KIND, scope: "WEB" } });
    expect(connected.trackers.find(({ tracker }) => tracker === CABRICODE_KIND)).toMatchObject({
      connected: true,
      account: ada.email,
      scopes: [{ key: "ADA" }, { key: "API" }, { key: "WEB" }],
    });

    // Every issue tool, as an agent in the bound project calls it.
    const created = yield* call("create_issue", {
      title: "Login fails",
      body: "Steps",
      labels: ["bug"],
    });
    expect(created).toMatchObject({ tracker: CABRICODE_KIND, scope: "WEB", key: "WEB-1" });
    expect(yield* Queue.take(refreshes)).toBeGreaterThan(first);
    yield* call("comment_on_issue", { key: "web-1", body: "On it" });
    const read = yield* call("read_issue", { url: created.url });
    expect(read).toMatchObject({
      title: "Login fails",
      body: "Steps",
      writable: true,
      comments: [{ author: ada.email, body: "On it" }],
    });
    const closed = read.states.find(({ category }) => category === "closed")!;
    yield* call("set_issue_state", { key: "WEB-1", state: closed.name });
    expect(yield* call("list_issues", { state: "closed" })).toMatchObject({
      issues: [{ key: "WEB-1", title: "Login fails", labels: ["bug"] }],
      errors: [],
    });
    expect(yield* call("link_issue", { key: "WEB-1" })).toMatchObject({
      url: created.url,
      alreadyLinked: false,
    });
    expect(yield* call("list_thread_issues", {})).toMatchObject({ issues: [{ key: "WEB-1" }] });

    // The cloud learns of the link, and of nothing it does not hold.
    expect(yield* Queue.take(writes)).toBe("thread-links");
    yield* Queue.take(notified);
    const issuePath = `/v1/issue-scopes/WEB/issues/WEB-1/thread-links`;
    const linksOnCloud = Effect.promise(async () => (await ada.api("GET", issuePath)).json);
    expect(yield* linksOnCloud).toMatchObject({
      links: [{ environmentId, threadId: THREAD, canonicalRepoKey: "github.com/acme/web" }],
    });
    yield* orchestrator.dispatch({
      type: "thread.issue.link",
      commandId: CommandId.make("link-missing"),
      threadId: THREAD,
      tracker: CABRICODE_KIND,
      host: "cabricode",
      scope: "WEB",
      key: "WEB-404",
      projectId: WEB,
      url: created.url.replace("WEB-1", "WEB-404"),
      displayKey: "WEB-404",
      title: "Deleted",
      source: "manual",
    });
    expect(yield* Queue.take(writes)).toBe("thread-links");
    expect((yield* linksOnCloud).links).toHaveLength(1);

    // A second machine's thread shows up here, without this machine's own.
    const other = yield* linkMachine();
    const asOther = cloud.client({ authorization: `Bearer ${other.credential}` });
    yield* Effect.promise(() =>
      asOther("PUT", `/v1/orgs/${ada.orgId}/environments/${other.environmentId}/thread-links`, {
        links: [
          {
            scopeKey: "WEB",
            issueKey: "WEB-1",
            threadId: "their-thread",
            canonicalRepoKey: null,
            source: "manual",
          },
        ],
      }),
    );
    yield* Queue.take(notified);
    const key = { tracker: CABRICODE_KIND, host: "cabricode", scope: "WEB", key: "WEB-1" };
    expect(yield* sync.remoteThreads(key)).toMatchObject([
      {
        environmentId: other.environmentId,
        environmentLabel: other.descriptor.label,
        threadId: "their-thread",
      },
    ]);

    yield* call("unlink_issue", { key: "WEB-1" });
    expect(yield* Queue.take(writes)).toBe("thread-links");
    expect(yield* linksOnCloud).toMatchObject({ links: [{ threadId: "their-thread" }] });

    // A binding made here is offered to the other machines; an unbind here is not undone.
    yield* connections.bindProject({
      projectId: API,
      binding: { tracker: CABRICODE_KIND, scope: "API" },
    });
    expect(yield* Queue.take(writes)).toBe("repo-bindings");
    yield* connections.bindProject({ projectId: WEB, binding: null });
    yield* connections.bindDiscovered({ projectId: WEB, scope: "WEB" });
    expect((yield* connections.list).bindings).toEqual({
      [API]: { tracker: CABRICODE_KIND, scope: "API" },
    });
    expect(
      yield* Effect.flip(connections.connect({ tracker: CABRICODE_KIND, token: null })),
    ).toMatchObject({ detail: expect.stringContaining("Unlink the machine") });

    // An unreachable cloud leaves only this machine's threads.
    yield* Effect.promise(() => cloud.stop());
    expect(yield* sync.remoteThreads(key)).toEqual([]);
  }),
);
