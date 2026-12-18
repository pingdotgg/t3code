/** Fakes for the Linear agent's session handler and mirror: a recording outbox, API, OAuth and host over a real in-memory store. */
import {
  LinearAgentApi,
  type LinearAgentIssue,
} from "@t3tools/issue-tracker-linear/server/LinearAgentApi";
import type { LinearAgentTeamRoute, PipelineRun } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as LinearAgentHost from "../src/linearAgent/LinearAgentHost.ts";
import * as LinearAgentOAuth from "../src/linearAgent/LinearAgentOAuth.ts";
import * as LinearAgentOutbox from "../src/linearAgent/LinearAgentOutbox.ts";
import * as LinearAgentRemoteHost from "../src/linearAgent/LinearAgentRemoteHost.ts";
import * as LinearAgentStore from "../src/linearAgent/LinearAgentStore.ts";
import type { LinearWebhookPayload } from "../src/linearAgent/webhookEvent.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";

export interface Sent {
  readonly sessionId: string;
  readonly kind: "activity" | "plan" | "externalUrls";
  readonly payload: LinearAgentStore.OutboxPayload;
  readonly key: string | undefined;
}

export interface FakeState {
  /** Rows the outbox accepted as new, in order. */
  readonly sent: Sent[];
  readonly calls: Array<{ readonly name: string; readonly input: unknown }>;
  issue: LinearAgentIssue;
  pipelines: Array<{ id: string; name: string }>;
  projects: Array<LinearAgentHost.HostProject>;
  bound: string | null;
  denied: string | undefined;
  interruptedRun: string | null;
  runs: Map<string, PipelineRun>;
  threads: Map<string, LinearAgentHost.HostThreadSnapshot>;
  launchError: string | null;
  /** The public address "Open in J4 Code" links use; null when there is none. */
  publicUrl: string | null;
  /** Runs while `createSessionOnIssue` is answering, such as the webhook that beats the answer. */
  duringCreateSession: ((sessionId: string) => Effect.Effect<void>) | null;
  /** The session id Linear gives the next `createSessionOnIssue`. */
  createdSessionId: string;
  /** Issue links per thread, as `threadLinks` reads them. */
  links: Map<string, ReadonlyArray<LinearAgentHost.HostIssueLink>>;
  /** The linked machines that can take a new chat now; none by default. */
  machines: Array<{ environmentId: string; label: string }>;
  /** What launching on a machine does: start the chat, run nothing, or lose the reply. */
  remoteLaunch: "ok" | "nothing-ran" | "unknown";
  /** The failure every action on a machine meets, such as an unreachable machine. */
  remoteError: string | null;
}

const defaultIssue: LinearAgentIssue = {
  id: "issue-1",
  identifier: "ENG-1",
  url: "https://linear.app/acme/issue/ENG-1",
  title: "Fix the login bug",
  branchName: "eng-1-fix-login",
  stateType: "unstarted",
  delegateId: null,
  team: { id: "team-1", key: "ENG", name: "Engineering" },
  labels: [],
  project: null,
  startedStates: [
    { id: "state-review", position: 5 },
    { id: "state-doing", position: 1 },
  ],
};

export const makeState = (): FakeState => ({
  sent: [],
  calls: [],
  issue: defaultIssue,
  pipelines: [{ id: "pipe-review", name: "Review" }],
  projects: [],
  bound: null,
  denied: undefined,
  interruptedRun: null,
  runs: new Map(),
  threads: new Map(),
  launchError: null,
  publicUrl: "https://j4.example.com",
  duringCreateSession: null,
  createdSessionId: "session-attached",
  links: new Map(),
  machines: [],
  remoteLaunch: "ok",
  remoteError: null,
});

export const activities = (state: FakeState) =>
  state.sent.flatMap((row) =>
    row.payload.kind === "activity" ? [{ sessionId: row.sessionId, ...row.payload }] : [],
  );

const unused = (name: string) => () => Effect.die(`${name} is not faked`);

export const makeLayers = (state: FakeState) => {
  const record = (name: string, input: unknown) => {
    state.calls.push({ name, input });
  };

  const outbox = Layer.effect(
    LinearAgentOutbox.LinearAgentOutbox,
    Effect.gen(function* () {
      const store = yield* LinearAgentStore.LinearAgentStore;
      const enqueue = (
        sessionId: string,
        payload: LinearAgentStore.OutboxPayload,
        key: string | undefined,
      ) =>
        store
          .enqueue({ sessionId, payload, mirrorKey: key })
          .pipe(
            Effect.tap((written) =>
              written
                ? Effect.sync(() =>
                    state.sent.push({ sessionId, kind: payload.kind, payload, key }),
                  )
                : Effect.void,
            ),
          );
      return LinearAgentOutbox.LinearAgentOutbox.of({
        activity: (sessionId, mapped, key) =>
          enqueue(sessionId, { kind: "activity", ...mapped }, key),
        plan: (sessionId, plan, key) => enqueue(sessionId, { kind: "plan", plan }, key),
        externalUrls: (sessionId, urls, key) =>
          enqueue(sessionId, { kind: "externalUrls", ...urls }, key),
        drain: Effect.void,
        start: Effect.void,
      });
    }),
  );

  const oauth = Layer.succeed(LinearAgentOAuth.LinearAgentOAuth, {
    withAccessToken: (organizationId: string, use: (token: string) => Effect.Effect<unknown>) =>
      use(`token-${organizationId}`),
  } as unknown as LinearAgentOAuth.LinearAgentOAuth["Service"]);

  const api = Layer.succeed(LinearAgentApi, {
    issue: (token: string) => {
      record("api.issue", { token });
      return Effect.succeed(state.issue);
    },
    updateIssue: (token: string, id: string, input: unknown) => {
      record("api.updateIssue", { token, id, input });
      return Effect.void;
    },
    createSessionOnIssue: (token: string, issueId: string) =>
      Effect.gen(function* () {
        record("api.createSessionOnIssue", { token, issueId });
        yield* state.duringCreateSession?.(state.createdSessionId) ?? Effect.void;
        return state.createdSessionId;
      }),
    repositorySuggestions: () => Effect.succeed([]),
    teams: unused("teams"),
  } as unknown as LinearAgentApi["Service"]);

  const remoteFails = Effect.suspend(() =>
    state.remoteError === null
      ? Effect.void
      : Effect.fail(new LinearAgentHost.LinearAgentHostError({ message: state.remoteError })),
  );
  const remoteHost = Layer.succeed(LinearAgentRemoteHost.LinearAgentRemoteHost, {
    candidates: (ids) =>
      Effect.sync(() => state.machines.filter((machine) => ids.includes(machine.environmentId))),
    selected: Effect.sync(() => state.machines.map((machine) => machine.environmentId)),
    repositoryOf: (folder) =>
      Effect.sync(() => {
        const project = state.projects.find((candidate) => candidate.folder === folder);
        return project?.repository == null
          ? null
          : {
              key: `github.com/${project.repository}`,
              remoteUrl: `https://github.com/${project.repository}.git`,
              name: project.repository.split("/").at(-1) ?? project.repository,
            };
      }),
    launchChat: (input) =>
      Effect.suspend(() => {
        record("remote.launchChat", {
          machine: input.machine.environmentId,
          ...input.request,
          clampedRuntimeMode: input.runtimeMode,
          resumed: input.resumed,
        });
        return state.remoteLaunch === "ok"
          ? Effect.succeed({ threadId: `remote-thread-${input.request.sessionId}` })
          : Effect.fail(
              new LinearAgentRemoteHost.RemoteLaunchError({
                message: `${input.machine.label} could not start it`,
                outcome: state.remoteLaunch,
              }),
            );
      }),
    forEnvironment: (environmentId) => ({
      sendMessage: (input) =>
        remoteFails.pipe(
          Effect.tap(() =>
            Effect.sync(() => record("remote.sendMessage", { environmentId, ...input })),
          ),
        ),
      interrupt: (threadId) =>
        remoteFails.pipe(
          Effect.tap(() =>
            Effect.sync(() => record("remote.interrupt", { environmentId, threadId })),
          ),
          Effect.as({ runId: state.interruptedRun }),
        ),
      // As the real one: an approval is given only on the machine the chat runs on.
      respondApproval: () =>
        Effect.fail(
          new LinearAgentHost.LinearAgentHostError({ message: "Approve it on that machine." }),
        ),
      respondInput: (input) =>
        Effect.sync(() => record("remote.respondInput", { environmentId, ...input })),
      openUrl: (threadId) =>
        Effect.succeed(
          state.publicUrl === null
            ? null
            : `${state.publicUrl}/linked/env-1/${environmentId}/${threadId}`,
        ),
      readThread: (threadId) => remoteFails.pipe(Effect.as(state.threads.get(threadId) ?? null)),
    }),
    watch: () => Stream.empty,
    label: (environmentId) =>
      Effect.succeed(
        state.machines.find((machine) => machine.environmentId === environmentId)?.label ?? null,
      ),
  });

  const failIfBroken = Effect.suspend(() =>
    state.launchError === null
      ? Effect.void
      : Effect.fail(new LinearAgentHost.LinearAgentHostError({ message: state.launchError })),
  );

  const host = Layer.succeed(LinearAgentHost.LinearAgentHost, {
    policyDenied: Effect.sync(() => state.denied),
    resolveRuntimeMode: (input) => Effect.succeed(input.requested ?? "approval-required"),
    listPipelines: Effect.sync(() => state.pipelines),
    listProjects: Effect.sync(() => state.projects),
    boundProject: () => Effect.sync(() => state.bound),
    launchChat: (request) =>
      failIfBroken.pipe(
        Effect.tap(() => Effect.sync(() => record("host.launchChat", request))),
        Effect.as({ threadId: `thread-${request.sessionId}` }),
      ),
    startPipeline: (request) =>
      failIfBroken.pipe(
        Effect.tap(() => Effect.sync(() => record("host.startPipeline", request))),
        Effect.as({
          runId: `run-${request.sessionId}`,
          parentThreadId: `parent-${request.sessionId}`,
        }),
      ),
    linkThread: (input) => Effect.sync(() => record("host.linkThread", input)),
    sendMessage: (input) => Effect.sync(() => record("host.sendMessage", input)),
    interrupt: (threadId) =>
      Effect.sync(() => {
        record("host.interrupt", { threadId });
        return { runId: state.interruptedRun };
      }),
    cancelPipeline: (runId) => Effect.sync(() => record("host.cancelPipeline", { runId })),
    pipelineAction: (input) => Effect.sync(() => record("host.pipelineAction", input)),
    respondApproval: (input) => Effect.sync(() => record("host.respondApproval", input)),
    respondInput: (input) => Effect.sync(() => record("host.respondInput", input)),
    openUrl: (threadId) =>
      Effect.sync(() => (state.publicUrl === null ? null : `${state.publicUrl}/env-1/${threadId}`)),
    // Like the live host, items of runs `itemsFor` leaves out are not loaded.
    readThread: (threadId, _issueIdentifier, itemsFor) =>
      Effect.sync(() => {
        const snapshot = state.threads.get(threadId);
        if (snapshot === undefined) return null;
        if (itemsFor === undefined) return snapshot;
        const skipped = new Set(snapshot.runs.filter((run) => !itemsFor(run)).map((run) => run.id));
        return {
          ...snapshot,
          items: snapshot.items.filter((item) => item.runId === null || !skipped.has(item.runId)),
        };
      }),
    readRun: (runId) => {
      const run = state.runs.get(runId);
      return run === undefined
        ? Effect.fail(new LinearAgentHost.LinearAgentHostError({ message: "no such run" }))
        : Effect.succeed(run);
    },
    threadLinks: (threadId) => Effect.sync(() => state.links.get(threadId) ?? null),
    events: Stream.empty,
    runChanges: () => Stream.empty,
  });

  return {
    /** Everything the handler and the mirror need, over a fresh in-memory database. */
    base: Layer.mergeAll(outbox, oauth, api, host, remoteHost).pipe(
      Layer.provideMerge(LinearAgentStore.layer),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    ),
  };
};

const route = (over: Partial<LinearAgentTeamRoute> = {}): LinearAgentTeamRoute =>
  ({
    organizationId: "org-1",
    teamId: "team-1",
    teamKey: "ENG",
    teamName: "Engineering",
    enabled: true,
    projectId: "project-1",
    defaultPipelineId: null,
    runtimeMode: null,
    allowedUserIds: null,
    accessRemoved: false,
    mirrorLinkedThreads: true,
    ...over,
  }) as LinearAgentTeamRoute;

export const seedOrganization = Effect.fn("LinearAgentFakes.seedOrganization")(function* (
  organizationId: string,
  routeOver: Partial<LinearAgentTeamRoute> = {},
) {
  const store = yield* LinearAgentStore.LinearAgentStore;
  yield* store.upsertInstall({
    organizationId,
    organizationName: `Org ${organizationId}`,
    urlKey: organizationId,
    appUserId: `app-${organizationId}`,
    appUserName: "J4 Code",
    scopes: [],
    status: "connected",
    installedAt: "1970-01-01T00:00:00.000Z",
    updatedAt: "1970-01-01T00:00:00.000Z",
  } as never);
  yield* store.upsertRoute(route({ organizationId, ...routeOver }));
  yield* store.setConfig("enabled", "1");
});

export const createdEvent = (
  over: {
    readonly sessionId?: string;
    readonly organizationId?: string;
    readonly comment?: string;
    readonly creatorId?: string;
    readonly teamId?: string;
  } = {},
): LinearWebhookPayload => ({
  type: "AgentSessionEvent",
  action: "created",
  organizationId: over.organizationId ?? "org-1",
  agentSession: {
    id: over.sessionId ?? "session-1",
    issue: {
      id: "issue-1",
      identifier: "ENG-1",
      url: "https://linear.app/acme/issue/ENG-1",
      title: "Fix the login bug",
      teamId: over.teamId ?? "team-1",
    },
    comment: { body: over.comment ?? "@J4 please fix this" },
    creator: { id: over.creatorId ?? "user-1" },
  },
  promptContext: "<issue>Login fails on Safari</issue>",
});

export const promptedEvent = (
  sessionId: string,
  body: string,
  signal?: string,
  userId = "user-1",
): LinearWebhookPayload => ({
  type: "AgentSessionEvent",
  action: "prompted",
  organizationId: "org-1",
  agentSession: { id: sessionId },
  agentActivity: { body, user: { id: userId }, ...(signal === undefined ? {} : { signal }) },
});
