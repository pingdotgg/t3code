/** A server's production issue services and agent tools, linked to a cloud under test. */
import type * as Driver from "@cabricode/issue-tracker-cabricode/server/driver";
import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentId, EventId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as Tool from "effect/ai/Tool";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { type Cloud, type CloudUser, makeMachine } from "../../cloud/src/testkit/cloudServer.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import {
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../src/cloud/config.ts";
import * as CabriCodeIssueSync from "../src/issue/CabriCodeIssueSync.ts";
import * as IssueService from "../src/issue/IssueService.ts";
import * as IssueTrackerConnections from "../src/issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../src/issue/IssueTrackerRegistry.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../src/mcp/McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../src/mcp/McpToolAccess.testkit.ts";
import * as IssuesHandlers from "../src/mcp/toolkits/issues/handlers.ts";
import { IssuesToolkit } from "../src/mcp/toolkits/issues/tools.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../src/orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../src/persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as McpToolkitSupport from "./McpToolkitSupport.ts";

/**
 * The cloud address a machine knows, which the cloud under test must have as its `publicOrigin`:
 * issue links need https. Requests to it are carried to the cloud's real port.
 */
export const CLOUD_ADDRESS = "https://cloud.test";

const RUN = RunId.make("run-1");
const CODEX = ProviderInstanceId.make("codex");
const AT = "2026-08-01T00:00:00.000Z";

/** The testkit's machines address its default http origin. */
export const linkIssueMachine = Effect.fn("linkIssueMachine")(function* (
  cloud: Cloud,
  user: CloudUser,
) {
  const machine = makeMachine();
  const linked = yield* Effect.promise(() =>
    cloud.link(user, {
      ...machine,
      linkProof: (challenge) => machine.linkProof(challenge, { aud: CLOUD_ADDRESS }),
    }),
  );
  return { ...machine, credential: linked.environmentCredential };
});

/** A project whose clone has `github.com/acme/<name>` as its origin. */
export const acmeProject = (id: ProjectId, name: string): OrchestrationProjectShell => ({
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

/** Sends the machine's requests to `cloud`, whose address does not resolve. */
const layerCloudHttp = (
  cloud: Cloud,
  answered: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<unknown>,
) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.make((request) =>
        client
          .execute(
            HttpClientRequest.setUrl(
              request,
              request.url.replace(CLOUD_ADDRESS, `http://127.0.0.1:${cloud.port}`),
            ),
          )
          .pipe(Effect.tap(() => answered(request))),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));

/** Links a machine that has `thread` running in the first project, and starts its services. */
export const startIssueMachine = Effect.fn("startIssueMachine")(function* (input: {
  readonly cloud: Cloud;
  readonly user: CloudUser;
  readonly projects: readonly [OrchestrationProjectShell, ...Array<OrchestrationProjectShell>];
  readonly threadId: ThreadId;
}) {
  const { cloud, projects, threadId } = input;
  const machine = yield* linkIssueMachine(cloud, input.user);
  const environmentId = EnvironmentId.make(machine.environmentId);
  /** Every write this machine sent the cloud, once answered. */
  const writes = yield* Queue.unbounded<string>();
  const notified = yield* Queue.unbounded<void>();

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "cabricode-issue-machine-",
    name: "issue-machine",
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
      yield* secrets.set(RELAY_URL_SECRET, encoder.encode(CLOUD_ADDRESS));
      yield* secrets.set(RELAY_ISSUER_SECRET, encoder.encode(CLOUD_ADDRESS));
      yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encoder.encode(machine.credential));
      const shell = { ...liveThreadShell(threadId), projectId: projects[0].id };
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("seed:thread"),
            type: "thread.created",
            threadId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          // Only an agent whose run is live may write.
          {
            id: EventId.make("seed:run"),
            type: "run.created",
            threadId,
            runId: RUN,
            occurredAt: DateTime.makeUnsafe(0),
            payload: {
              id: RUN,
              threadId,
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
  /** What outlives a restart: the machine's database and secrets. */
  const stored = yield* Layer.build(
    Layer.mergeAll(
      layerSeed,
      IssueTrackerBindings.layer,
      layerCloudHttp(cloud, (request) =>
        request.method === "PUT"
          ? Queue.offer(writes, request.url.split("/").at(-1)!)
          : Effect.void,
      ),
    ).pipe(Layer.provideMerge(layerBase)),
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
    Layer.provideMerge(IssueTrackerRegistry.layer),
    Layer.provideMerge(layerProjects),
  );
  const layerServices = Layer.merge(
    McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer),
    CabriCodeIssueSync.layer.pipe(
      Layer.provide(
        Layer.succeed(PullRequestService.PullRequestService, {
          notifyLinkedThreadsChanged: Effect.asVoid(Queue.offer(notified, undefined)),
        } as unknown as PullRequestService.PullRequestService["Service"]),
      ),
    ),
  ).pipe(
    Layer.provideMerge(ThreadIssueService.layer),
    Layer.provideMerge(layerIssues),
    Layer.provideMerge(Layer.succeedContext(stored)),
  );

  /** Starts the issue services over what is stored. `stop` ends them, as quitting the app does. */
  const start = Effect.fn("startIssueServices")(function* () {
    const scope = yield* Effect.acquireRelease(Scope.make(), (made) =>
      Scope.close(made, Exit.void),
    );
    const context = yield* Layer.buildWithScope(layerServices, scope);
    const toolkit = yield* IssuesToolkit.pipe(Effect.provideContext(context));
    /** Calls a tool as the agent running in `threadId`. */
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
            threadId,
            providerSessionId: "provider-session-1",
            providerInstanceId: CODEX,
          },
          client: undefined,
          capabilities: new Set(["issues" as const]),
          issuedAt: 1,
        }),
        Effect.provideContext(context),
      );
    const registry = Context.get(context, IssueTrackerRegistry.IssueTrackerRegistry);
    const [tracker] = (yield* registry.standalone).filter(({ kind }) => kind === CABRICODE_KIND);
    return {
      call,
      stop: Scope.close(scope, Exit.void),
      /** The registered driver, signed in with the machine's own link. */
      tracker: tracker as Effect.Success<typeof Driver.make>,
      sync: Context.get(context, CabriCodeIssueSync.CabriCodeIssueSync),
      connections: Context.get(context, IssueTrackerConnections.IssueTrackerConnections),
      threadIssues: Context.get(context, ThreadIssueService.ThreadIssueService),
      orchestrator: Context.get(context, Orchestrator.OrchestratorV2),
    };
  });
  return { environmentId, writes, notified, start, ...(yield* start()) };
});
