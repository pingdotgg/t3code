/** Fakes for the Jira agent's session handler and outbox: a recording outbox, JiraApi and host over a real in-memory store. */
import type { IssueTrackerAccountId, JiraAgentProjectRoute, PipelineRun } from "@t3tools/contracts";
import {
  fail,
  JiraApi,
  type JiraAgentComment,
  type JiraAgentIssue,
  type JiraIssue,
  type JiraUser,
} from "@t3tools/issue-tracker-jira/server/JiraApi";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { IssueEvent, IngressActor } from "../src/jiraAgent/JiraAgentIngress.ts";
import * as JiraAgentHost from "../src/jiraAgent/JiraAgentHost.ts";
import * as JiraAgentOutbox from "../src/jiraAgent/JiraAgentOutbox.ts";
import type { IssueEvents } from "../src/jiraAgent/JiraAgentPoller.ts";
import * as JiraAgentSiteLimiter from "../src/jiraAgent/JiraAgentSiteLimiter.ts";
import * as JiraAgentStore from "../src/jiraAgent/JiraAgentStore.ts";
import { accountRow } from "../src/jiraAgent/testKit.ts";
import type { CommentSpec } from "../src/jiraAgent/mirrorPlan.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";

export interface Sent {
  readonly sessionId: string;
  readonly spec: CommentSpec;
  readonly key: string | undefined;
  readonly edit: boolean;
}

export interface PostedComment {
  readonly id: string;
  readonly body: unknown;
  readonly audience: string | undefined;
  readonly properties: Readonly<Record<string, unknown>>;
  /** Who wrote it; the agent's user (`bot-1`) when unset. */
  readonly author?: JiraUser | null;
}

export interface FakeState {
  /** Rows the recording outbox accepted as new, in order. */
  readonly sent: Sent[];
  readonly calls: Array<{ readonly name: string; readonly input: unknown }>;
  issue: JiraAgentIssue;
  pipelines: Array<{ id: string; name: string }>;
  projects: Array<JiraAgentHost.HostProject>;
  bound: string | null;
  denied: string | undefined;
  interruptedRun: string | null;
  runs: Map<string, PipelineRun>;
  threads: Map<string, JiraAgentHost.HostThreadSnapshot>;
  launchError: string | null;
  publicUrl: string | null;
  dataCenter: boolean;
  /** What the fake Jira holds as comments, newest last. */
  readonly comments: PostedComment[];
  /** Errors the next calls of `addComment` fail with, in order. */
  readonly addCommentFailures: IssueTrackerError[];
  /** The next `addComment` keeps the comment and then reports a failure, as a lost answer does. */
  loseNextAnswer: boolean;
  /** What `transition` fails with; it succeeds while null. */
  transitionFailure: IssueTrackerError | null;
  /** The host's domain events, for a test that runs the mirror's own loop. */
  hostEvents: Stream.Stream<JiraAgentHost.HostEvent>;
  /** Emissions of one pipeline run's changes, keyed by run id. */
  runChanges: Map<string, Stream.Stream<void>>;
}

const person = { accountId: "user-1", displayName: "Ada" } as never;

export const defaultIssue: JiraAgentIssue = {
  id: "10001",
  key: "ENG-1",
  summary: "Fix the login bug",
  projectKey: "ENG",
  projectTypeKey: "software",
  labels: [],
  assignee: null,
  reporter: person,
  creator: person,
  status: { name: "To Do", categoryKey: "new" },
  transitions: [
    { id: "21", name: "Start", to: { name: "In Progress", categoryKey: "indeterminate" } },
  ],
  created: "2026-01-01T00:00:00.000Z",
  updated: "2026-01-01T00:00:00.000Z",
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
  dataCenter: false,
  comments: [],
  addCommentFailures: [],
  loseNextAnswer: false,
  transitionFailure: null,
  hostEvents: Stream.empty,
  runChanges: new Map(),
});

export const texts = (state: FakeState) =>
  state.sent.filter((row) => !row.edit).map((row) => row.spec.markdown);

export const jiraApiLayer = (state: FakeState) => {
  let nextId = 100;
  const record = (name: string, input: unknown) => {
    state.calls.push({ name, input });
  };
  return Layer.succeed(JiraApi, {
    origin: Effect.succeed("https://acme.atlassian.net"),
    dataCenter: Effect.sync(() => state.dataCenter),
    getAgentIssue: () => Effect.sync(() => state.issue),
    getIssue: () =>
      Effect.succeed({
        id: state.issue.id,
        key: state.issue.key,
        fields: {
          summary: state.issue.summary,
          status: { name: state.issue.status.name },
          created: state.issue.created,
          updated: state.issue.updated,
          description: "Login fails on Safari",
        },
      } as unknown as JiraIssue),
    transition: (key: string, id: string) =>
      Effect.suspend(() => {
        record("api.transition", { key, id });
        return state.transitionFailure === null
          ? Effect.void
          : Effect.fail(state.transitionFailure);
      }),
    addComment: (
      key: string,
      body: unknown,
      audience: string | undefined,
      options?: { readonly properties?: ReadonlyArray<{ key: string; value: unknown }> },
    ) =>
      Effect.suspend(() => {
        const failure = state.addCommentFailures.shift();
        if (failure !== undefined) return Effect.fail(failure);
        nextId += 1;
        const comment: PostedComment = {
          id: String(nextId),
          body,
          audience,
          properties: Object.fromEntries(
            (options?.properties ?? []).map((property) => [property.key, property.value]),
          ),
        };
        state.comments.push(comment);
        record("api.addComment", { key, body, audience });
        if (state.loseNextAnswer) {
          state.loseNextAnswer = false;
          return Effect.fail(fail("addComment", "failed", "connection reset"));
        }
        return Effect.succeed({ id: comment.id });
      }),
    editComment: (key: string, commentId: string, body: unknown) => {
      record("api.editComment", { key, commentId, body });
      return Effect.void;
    },
    getRecentComments: () =>
      Effect.sync(
        () =>
          [...state.comments].reverse().map((comment) => ({
            id: comment.id,
            created: "2026-01-01T00:00:00.000Z",
            updated: "2026-01-01T00:00:00.000Z",
            author: comment.author === undefined ? { accountId: "bot-1" } : comment.author,
            body: comment.body,
            text: typeof comment.body === "string" ? comment.body : "",
            internal: false,
            mentions: [],
            properties: comment.properties,
          })) satisfies ReadonlyArray<JiraAgentComment>,
      ),
  } as unknown as JiraApi["Service"]);
};

export const makeLayers = (state: FakeState) => {
  const record = (name: string, input: unknown) => {
    state.calls.push({ name, input });
  };

  const outbox = Layer.effect(
    JiraAgentOutbox.JiraAgentOutbox,
    Effect.gen(function* () {
      const store = yield* JiraAgentStore.JiraAgentStore;
      const enqueue = (
        sessionId: string,
        spec: CommentSpec,
        key: string | undefined,
        mirrorKey: string | undefined,
        edit: boolean,
      ) =>
        store
          .enqueue({
            sessionId,
            kind: edit ? "edit" : "comment",
            payload: { spec, ...(edit ? { mirrorKey: key } : {}) },
            mirrorKey,
          })
          .pipe(
            Effect.map((seq) => seq !== null),
            Effect.tap((written) =>
              written
                ? Effect.sync(() => state.sent.push({ sessionId, spec, key, edit }))
                : Effect.void,
            ),
          );
      return JiraAgentOutbox.JiraAgentOutbox.of({
        comment: (sessionId, spec, key) => enqueue(sessionId, spec, key, key, false),
        edit: (sessionId, key, spec) => enqueue(sessionId, spec, key, undefined, true),
        settle: () => Effect.void,
        drain: Effect.void,
        start: Effect.void,
      });
    }),
  );

  const failIfBroken = Effect.suspend(() =>
    state.launchError === null
      ? Effect.void
      : Effect.fail(new JiraAgentHost.JiraAgentHostError({ message: state.launchError })),
  );

  const host = Layer.succeed(JiraAgentHost.JiraAgentHost, {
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
    readThread: (threadId) => Effect.sync(() => state.threads.get(threadId) ?? null),
    readRun: (runId) => {
      const run = state.runs.get(runId);
      return run === undefined
        ? Effect.fail(new JiraAgentHost.JiraAgentHostError({ message: "no such run" }))
        : Effect.succeed(run);
    },
    threadLinks: () => Effect.succeed([]),
    events: Stream.suspend(() => state.hostEvents),
    runChanges: (runId) => Stream.suspend(() => state.runChanges.get(runId) ?? Stream.empty),
  });

  return {
    /** Everything the handler and the mirror need, over a fresh in-memory database. */
    base: Layer.mergeAll(outbox, jiraApiLayer(state), host, JiraAgentSiteLimiter.layer).pipe(
      Layer.provideMerge(JiraAgentStore.layer),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    ),
  };
};

const route = (over: Partial<JiraAgentProjectRoute> = {}): JiraAgentProjectRoute =>
  ({
    accountId: null,
    projectKey: "ENG",
    projectName: "Engineering",
    enabled: true,
    projectId: "project-1",
    defaultPipelineId: null,
    runtimeMode: null,
    allowedPeople: [],
    ...over,
  }) as JiraAgentProjectRoute;

export const seedAccount = Effect.fn("JiraAgentFakes.seedAccount")(function* (
  routeOver: Partial<JiraAgentProjectRoute> = {},
  accountId: IssueTrackerAccountId | null = null,
) {
  const store = yield* JiraAgentStore.JiraAgentStore;
  yield* store.upsertAccount(accountRow({ accountId }), "2026-01-01T00:00:00.000Z");
  yield* store.upsertRoute(route({ accountId, ...routeOver }));
  yield* store.setEnabled(true);
});

export const actor = (
  id = "user-1",
  displayName: string | null = "Ada",
  accountType: string | null = "atlassian",
): IngressActor => ({
  id,
  displayName,
  accountType,
});

const AT = "2026-01-01T00:00:00.000Z";

export const events = (
  state: FakeState,
  list: ReadonlyArray<IssueEvent>,
  account = accountRow(),
): IssueEvents => ({ account, issue: state.issue, events: list, via: "poll" });

export const assigned = (historyId: string, by = actor()): IssueEvent => ({
  kind: "assigned",
  historyId,
  actor: by,
  at: AT,
});

export const unassigned = (historyId: string, by = actor()): IssueEvent => ({
  kind: "unassigned",
  historyId,
  actor: by,
  at: AT,
});

export const labelAdded = (historyId: string, label: string, by = actor()): IssueEvent => ({
  kind: "label-added",
  historyId,
  label,
  actor: by,
  at: AT,
});

export const labelRemoved = (
  historyId: string,
  label: string,
  familyRemains = false,
  by = actor(),
): IssueEvent => ({ kind: "label-removed", historyId, label, familyRemains, actor: by, at: AT });

export const commented = (
  commentId: string,
  text: string,
  commentKind: "command" | "stop" | "mention" | "plain" = "plain",
  options: { readonly by?: IngressActor; readonly active?: boolean } = {},
): IssueEvent => ({
  kind: "comment",
  commentKind,
  commentId,
  text,
  instruction: commentKind === "command" ? text.replace(/^\/j4\s*/u, "") : text,
  forActiveSession: options.active ?? false,
  actor: options.by ?? actor(),
  at: AT,
});
