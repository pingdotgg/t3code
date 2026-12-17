/**
 * Turns the events read from a Jira issue into J4 work: start, answer, steer, stop. Each person's
 * change is checked in order: managed policy, master switch, a route for the project, allowed people.
 * A project no route of this account names is another account's or nobody's: it is ignored quietly.
 */
import type { JiraAgentProjectRoute } from "@t3tools/contracts";
import { adfToMarkdown } from "@t3tools/issue-tracker-jira/server/adf";
import { JiraApi, type JiraAgentIssue } from "@t3tools/issue-tracker-jira/server/JiraApi";
import { wikiToMarkdown } from "@t3tools/issue-tracker-jira/server/wiki";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { chooseMode, type ModeChoice } from "../issueAgent/modeChoice.ts";
import { frameUntrusted } from "../issueAgent/untrustedText.ts";
import { distinctLabels, matchOption } from "../linearAgent/activityMapping.ts";
import type { IngressActor, IssueEvent } from "./JiraAgentIngress.ts";
import * as JiraAgentHost from "./JiraAgentHost.ts";
import * as JiraAgentOutbox from "./JiraAgentOutbox.ts";
import type { IssueEvents } from "./JiraAgentPoller.ts";
import { JiraAgentSiteLimiter, siteKey } from "./JiraAgentSiteLimiter.ts";
import {
  accountKey,
  ACTIVE_STATES,
  JiraAgentStore,
  type AgentAccountRow,
  type PendingQuestion,
  type SessionRow,
} from "./JiraAgentStore.ts";
import { errorSpec, infoSpec, questionSpec, stoppedSpec } from "./mirrorPlan.ts";
import { patchTestProgress } from "./testProgress.ts";

const REFUSED_ROUTE = (project: string) =>
  `J4 Code isn't enabled for the project ${project}. Ask a J4 Code admin to allow it.`;
const REFUSED_PERSON =
  "You are not on the list of people who may start J4 Code work in this project.";
const REFUSED_SWITCH = "The J4 Code Jira agent is switched off. Ask a J4 Code admin to turn it on.";
const CHAT_INSTEAD = { label: "Chat instead", value: "chat" } as const;
const MAX_SELECT_OPTIONS = 10;
const MAX_PROJECT_OPTIONS = 5;
const HANDLED_KEPT = 100;

export class JiraAgentSessions extends Context.Service<
  JiraAgentSessions,
  {
    /**
     * Applies one issue's new events, oldest first. Returns once they are handled; a defect
     * leaves the poller's cursor where it was, so they come again. Safe to run twice.
     */
    readonly handle: (input: IssueEvents) => Effect.Effect<void>;
    /**
     * Serializes every read-modify-write of one issue's sessions. The poller's handler and the
     * mirror both rewrite a session's `pending` and `meta`, so both take this lock.
     */
    readonly withSessionLock: <A, E, R>(
      session: Pick<SessionRow, "accountId" | "issueKey">,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Stops one session's work and says so on the issue, unless `comment` is false (the issue is
     * gone). Nothing happens when it is not active.
     */
    readonly stopSession: (
      sessionId: string,
      options?: { readonly comment?: boolean },
    ) => Effect.Effect<void>;
    /** Moves on whenever a session changes state, so the mirror looks at it again. */
    readonly revision: Effect.Effect<number>;
  }
>()("t3/jiraAgent/JiraAgentSessions") {}

const isoNow = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** A Jira pipeline label has no spaces: `-` and `_` stand for them. */
const normalizeLabelName = (name: string) => name.replace(/[-_\s]+/gu, " ");

const isActive = (session: SessionRow | null): session is SessionRow =>
  session !== null && ACTIVE_STATES.includes(session.state);

/** What a launch needs from the change that asked for the work. */
interface LaunchContext {
  /** The instruction: the text of a `/j4` comment or mention, empty for a label or assignment. */
  readonly text: string;
  readonly actor: IngressActor;
  readonly eventId: string;
}

/** A choice asked before work starts keeps the change that asked for the work, to launch with it. */
type LaunchPending = PendingQuestion & { readonly launch?: LaunchContext };

interface Override {
  readonly projectId?: string | undefined;
  readonly mode?: ModeChoice | undefined;
}

type Admission =
  | { readonly _tag: "admitted"; readonly route: JiraAgentProjectRoute }
  | { readonly _tag: "refused"; readonly text: string }
  | { readonly _tag: "unrouted" };

/** Service Management portal customers and apps never direct the agent, whatever the list says. */
const UNTRUSTED_ACCOUNT_TYPES: ReadonlyArray<string | null> = ["customer", "app"];

const eventIdOf = (event: IssueEvent) =>
  event.kind === "comment" ? `c:${event.commentId}` : `h:${event.historyId}`;

const handledOf = (session: SessionRow): ReadonlyArray<string> =>
  Array.isArray(session.meta["handled"]) ? (session.meta["handled"] as Array<string>) : [];

/** `1`, `2.` or `#3` picks that option; otherwise an option's label or value. */
function matchReply(pending: Pick<PendingQuestion, "options">, reply: string): string | null {
  const number = /^\s*#?(\d{1,2})\s*[.)]?\s*$/u.exec(reply)?.[1];
  if (number !== undefined) return pending.options[Number(number) - 1]?.value ?? null;
  return matchOption(pending, reply);
}

const make = Effect.gen(function* () {
  const store = yield* JiraAgentStore;
  const outbox = yield* JiraAgentOutbox.JiraAgentOutbox;
  const api = yield* JiraApi;
  const limiter = yield* JiraAgentSiteLimiter;
  const host = yield* JiraAgentHost.JiraAgentHost;
  const locks = yield* KeyedLock.make<string>();
  let revision = 0;

  const now = Effect.map(Clock.currentTimeMillis, isoNow);
  const lockKey = (session: Pick<SessionRow, "accountId" | "issueKey">) =>
    `${accountKey(session.accountId)}\u0000${session.issueKey}`;

  /** A Jira call as the agent's account, under the site's request budget. */
  const jira = <A, R>(
    account: Pick<AgentAccountRow, "accountId" | "site">,
    operation: Effect.Effect<A, IssueTrackerError, R>,
  ) =>
    limiter
      .call(siteKey(account.site), operation)
      .pipe(Effect.provideService(IssueTrackerAccount, account.accountId));

  const patchMeta = Effect.fn("JiraAgentSessions.patchMeta")(function* (
    sessionId: string,
    change: (meta: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
  ) {
    const row = yield* store.getSession(sessionId);
    if (row === null) return;
    yield* store.updateSession(sessionId, { meta: change(row.meta) }, yield* now);
  });

  const markHandled = (sessionId: string, eventId: string) =>
    patchMeta(sessionId, (meta) => {
      const handled = Array.isArray(meta["handled"]) ? (meta["handled"] as Array<string>) : [];
      return { ...meta, handled: [...handled, eventId].slice(-HANDLED_KEPT) };
    });

  const setSession = Effect.fn("JiraAgentSessions.setSession")(function* (
    sessionId: string,
    patch: Parameters<JiraAgentStore["Service"]["updateSession"]>[1],
  ) {
    const stamp = yield* now;
    const before = patch.state === undefined ? null : yield* store.getSession(sessionId);
    const nextState = patch.state;
    const ending =
      before !== null &&
      nextState !== undefined &&
      isActive(before) &&
      !ACTIVE_STATES.includes(nextState);
    // The mirror edits the status comment one last time, even though the session is over.
    yield* store.updateSession(
      sessionId,
      ending ? { ...patch, meta: { ...before.meta, ...patch.meta, flush: true } } : patch,
      stamp,
    );
    // The mirror drops sessions that ended; one that is active again must be watched again.
    if (patch.state !== undefined) revision += 1;
  });

  const frame = (sections: ReadonlyArray<string>) => frameUntrusted(sections, "Jira");

  const say = (session: SessionRow, text: string, key?: string) =>
    outbox.comment(session.sessionId, infoSpec(text, { mention: true }), key);

  const fail = Effect.fn("JiraAgentSessions.fail")(function* (
    session: SessionRow,
    message: string,
  ) {
    yield* outbox.comment(session.sessionId, errorSpec(message, null));
    yield* setSession(session.sessionId, { state: "error", pending: [] });
    yield* patchTestProgress(store, session.sessionId, { error: message });
  });

  const ask = Effect.fn("JiraAgentSessions.ask")(function* (
    session: SessionRow,
    body: string,
    pending: LaunchPending,
  ) {
    yield* outbox.comment(
      session.sessionId,
      questionSpec({ body, options: pending.options, openUrl: null }),
    );
    yield* setSession(session.sessionId, { state: "awaiting-input", pending: [pending] });
  });

  const admission = Effect.fn("JiraAgentSessions.admission")(function* (
    account: AgentAccountRow,
    projectKey: string,
    actor: IngressActor,
    options: { readonly ignoreSwitch?: boolean } = {},
  ) {
    if (options.ignoreSwitch !== true && !(yield* store.isEnabled)) {
      return { _tag: "refused", text: REFUSED_SWITCH } as const satisfies Admission;
    }
    const route = yield* store.getRoute(account.accountId, projectKey);
    // A project with no route, or a switched-off one, may belong to another agent account or
    // reach the webhook only because the filter keeps it: its events are ignored quietly.
    if (route === null || !route.enabled) {
      return { _tag: "unrouted" } as const satisfies Admission;
    }
    const allowed = route.allowedPeople;
    if (
      actor.id === "" ||
      UNTRUSTED_ACCOUNT_TYPES.includes(actor.accountType) ||
      (allowed.length > 0 && !allowed.some((person) => person.accountId === actor.id))
    ) {
      return { _tag: "refused", text: REFUSED_PERSON } as const satisfies Admission;
    }
    return { _tag: "admitted", route } as const satisfies Admission;
  });

  const projectKeyOf = (issue: JiraAgentIssue) =>
    issue.projectKey ?? issue.key.split("-")[0] ?? issue.key;

  const newSession = Effect.fn("JiraAgentSessions.newSession")(function* (input: {
    readonly account: AgentAccountRow;
    readonly issue: JiraAgentIssue;
    readonly startedBy: SessionRow["startedBy"];
    readonly actor: IngressActor;
    readonly eventId: string;
    readonly state: SessionRow["state"];
  }) {
    const stamp = yield* now;
    const sessionId = `${accountKey(input.account.accountId)}:${input.issue.key}:${input.eventId}`;
    const inserted = yield* store.insertSession({
      sessionId,
      accountId: input.account.accountId,
      issueKey: input.issue.key,
      issueId: input.issue.id,
      projectKey: projectKeyOf(input.issue),
      kind: "thread",
      threadId: null,
      pipelineRunId: null,
      state: input.state,
      startedBy: input.startedBy,
      triggerPersonId: input.actor.id === "" ? null : input.actor.id,
      triggerPersonName: input.actor.displayName,
      pending: [],
      meta: { epoch: 0, serviceDesk: input.issue.projectTypeKey === "service_desk" },
      lastActivityAt: stamp,
      createdAt: stamp,
      updatedAt: stamp,
    });
    const session = yield* store.getSession(sessionId);
    if (session === null) return null;
    revision += 1;
    return { session, inserted } as const;
  });

  /** A session that was refused: it never starts and stays ended; the person is told once. */
  const refuse = Effect.fn("JiraAgentSessions.refuse")(function* (
    session: SessionRow,
    text: string,
    eventId: string,
    options: { readonly end: boolean },
  ) {
    yield* say(session, text, `refused:${eventId}`);
    if (options.end) yield* setSession(session.sessionId, { state: "ended", pending: [] });
  });

  const describe = (description: unknown, dataCenter: boolean): string => {
    if (description === undefined || description === null) return "";
    if (typeof description === "string")
      return dataCenter ? wikiToMarkdown(description) : description;
    return adfToMarkdown(description);
  };

  const buildPrompt = Effect.fn("JiraAgentSessions.buildPrompt")(function* (input: {
    readonly key: string;
    readonly url: string;
    readonly summary: string;
    readonly description: string;
    readonly text: string;
  }) {
    const framed = yield* frame([
      input.summary,
      input.description,
      ...(input.text === "" ? [] : [`Request on the issue:\n${input.text}`]),
    ]);
    return [
      `You were asked to work on the Jira issue ${input.key} (${input.url}).`,
      "Your messages and final answer are shown to the person in Jira as comments.",
      framed,
    ].join("\n\n");
  });

  const projectOptions = (projects: ReadonlyArray<JiraAgentHost.HostProject>) =>
    distinctLabels(
      projects
        .slice(0, MAX_PROJECT_OPTIONS)
        .map((project) => ({ label: project.name, value: project.id, detail: project.folder })),
    );

  const decideMode = Effect.fn("JiraAgentSessions.decideMode")(function* (
    labels: ReadonlyArray<string>,
    text: string,
    route: JiraAgentProjectRoute | null,
  ) {
    const pipelines = yield* host.listPipelines;
    return {
      pipelines,
      mode: chooseMode({
        labels,
        text,
        pipelines,
        defaultPipelineId: route?.defaultPipelineId ?? null,
        normalizeLabelName,
      }),
    };
  });

  /** The project to run in, or null after the session was told what to do about it. */
  const resolveProject = Effect.fn("JiraAgentSessions.resolveProject")(function* (
    session: SessionRow,
    route: JiraAgentProjectRoute | null,
    pipelineId: string | null,
    context: LaunchContext,
  ) {
    if (route?.projectId != null) return route.projectId as string;
    const bound = yield* host.boundProject(session.projectKey);
    if (bound !== null) return bound;
    const projects = yield* host.listProjects;
    if (projects.length === 0) {
      yield* fail(
        session,
        `I couldn't tell which J4 Code project ${session.issueKey} belongs to. Pick a J4 Code project for ${session.projectKey} in the Jira agent settings, then ask me again.`,
      );
      return null;
    }
    const options = projectOptions(projects);
    yield* ask(session, `Which project should I work in for ${session.issueKey}?`, {
      kind: "project",
      options,
      projectIds: options.map((option) => option.value),
      pipelineIds: pipelineId === null ? [] : [pipelineId],
      launch: context,
    });
    return null;
  });

  /** Moves the issue to its first "in progress" status, once, when the account is allowed to. */
  const markStarted = Effect.fn("JiraAgentSessions.markStarted")(function* (
    session: SessionRow,
    account: AgentAccountRow,
    issue: JiraAgentIssue,
  ) {
    if (session.meta["transitioned"] === true) return;
    yield* patchMeta(session.sessionId, (meta) => ({ ...meta, transitioned: true }));
    if (issue.status.categoryKey === "indeterminate" || issue.status.categoryKey === "done") return;
    const next = issue.transitions.find(
      (transition) => transition.to.categoryKey === "indeterminate",
    );
    if (next === undefined) return;
    yield* jira(account, api.transition(issue.key, next.id)).pipe(
      Effect.catch((error) =>
        Effect.logDebug("The Jira agent could not move the issue", { reason: error.reason }),
      ),
    );
  });

  interface Work {
    readonly kind: "thread" | "pipeline";
    readonly threadId: string;
    readonly runId: string | null;
  }

  const startWork = (
    mode: ModeChoice,
    request: JiraAgentHost.HostLaunchRequest,
  ): Effect.Effect<Work, JiraAgentHost.JiraAgentHostError> =>
    mode.kind === "pipeline"
      ? host.startPipeline({ ...request, pipelineId: mode.pipelineId }).pipe(
          Effect.map((result): Work => ({
            kind: "pipeline",
            threadId: result.parentThreadId,
            runId: result.runId,
          })),
        )
      : host.launchChat(request).pipe(
          Effect.map((result): Work => ({
            kind: "thread",
            threadId: result.threadId,
            runId: null,
          })),
        );

  const launchWork = Effect.fn("JiraAgentSessions.launchWork")(function* (
    session: SessionRow,
    context: LaunchContext,
    override: Override,
  ) {
    const account = yield* store.getAccount(session.accountId);
    if (account === null)
      return yield* fail(session, "The Jira account of this agent was removed.");
    const read = yield* Effect.all(
      {
        issue: jira(account, api.getAgentIssue(session.issueKey)),
        full: jira(account, api.getIssue(session.issueKey)),
        origin: jira(account, api.origin),
        dataCenter: jira(account, api.dataCenter),
      },
      { concurrency: 2 },
    ).pipe(Effect.result);
    if (read._tag === "Failure") {
      return yield* fail(session, `Jira did not answer: ${read.failure.detail}`);
    }
    const { issue, full, origin, dataCenter } = read.success;
    // The issue may have moved to another project since the session started. The switch was
    // checked when this session started; an active session may finish while it is off.
    const projectKey = projectKeyOf(issue);
    const admitted = yield* admission(account, projectKey, context.actor, { ignoreSwitch: true });
    if (admitted._tag !== "admitted") {
      const text = admitted._tag === "refused" ? admitted.text : REFUSED_ROUTE(projectKey);
      return yield* refuse(session, text, context.eventId, { end: true });
    }
    const route = admitted.route;

    let mode = override.mode;
    if (mode === undefined) {
      const decided = yield* decideMode(issue.labels, context.text, route);
      mode = decided.mode;
      if (mode.kind === "unknown") {
        const options = [
          ...distinctLabels(
            decided.pipelines
              .slice(0, MAX_SELECT_OPTIONS - 1)
              .map((pipeline) => ({ label: pipeline.name, value: pipeline.id })),
            [CHAT_INSTEAD.label],
          ),
          CHAT_INSTEAD,
        ];
        const known = decided.pipelines.map((pipeline) => pipeline.name).join(", ");
        return yield* ask(
          session,
          `There is no pipeline named "${mode.name}". Known pipelines: ${known === "" ? "none" : known}. What should I run?`,
          {
            kind: "pipeline",
            options,
            pipelineIds: decided.pipelines.map((pipeline) => pipeline.id),
            launch: context,
          },
        );
      }
    }

    const pipelineId = mode.kind === "pipeline" ? mode.pipelineId : null;
    const projectId =
      override.projectId ?? (yield* resolveProject(session, route, pipelineId, context));
    if (projectId === null) return;

    const url = `${origin}/browse/${issue.key}`;
    const request = {
      sessionId: session.sessionId,
      projectId,
      issue: {
        identifier: issue.key,
        url,
        title: issue.summary,
        branchName: "",
        teamKey: projectKeyOf(issue),
        host: new URL(origin).host,
      },
      prompt: yield* buildPrompt({
        key: issue.key,
        url,
        summary: issue.summary,
        description: describe(full.fields.description, dataCenter),
        text: context.text,
      }),
      runtimeMode: route.runtimeMode,
    } as const;

    const launched = yield* startWork(mode, request).pipe(Effect.result);
    if (launched._tag === "Failure") {
      return yield* fail(session, `I couldn't start the work: ${launched.failure.message}`);
    }
    const work = launched.success;
    yield* setSession(session.sessionId, {
      kind: work.kind,
      threadId: work.threadId,
      pipelineRunId: work.runId,
      state: "working",
      pending: [],
    });
    yield* patchMeta(session.sessionId, (meta) => ({
      ...meta,
      issueUrl: url,
      issueTitle: issue.summary,
      issueHost: new URL(origin).host,
    }));
    yield* patchTestProgress(store, session.sessionId, {
      workStarted: true,
      threadId: work.threadId as never,
      pipelineRunId: work.runId as never,
    });
    const linked = yield* host
      .linkThread({
        threadId: work.threadId,
        issue: {
          identifier: issue.key,
          url,
          title: issue.summary,
          teamKey: projectKeyOf(issue),
          host: new URL(origin).host,
        },
      })
      .pipe(Effect.result);
    if (linked._tag === "Success") yield* store.markMirrored(session.sessionId, "linked");
    else yield* Effect.logWarning("Could not link the thread to its Jira issue", linked.failure);
    yield* markStarted(session, account, issue);
  });

  // A failed lookup must not leave the session working with nothing posted.
  const launch = Effect.fn("JiraAgentSessions.launch")(function* (
    session: SessionRow,
    context: LaunchContext,
    override: Override,
  ) {
    yield* launchWork(session, context, override).pipe(
      Effect.catch((error) => fail(session, `I couldn't start the work: ${error.message}`)),
    );
  });

  const act = (effect: Effect.Effect<void, JiraAgentHost.JiraAgentHostError>) =>
    effect.pipe(Effect.result);

  const stop = Effect.fn("JiraAgentSessions.stop")(function* (
    session: SessionRow,
    options: { readonly comment?: boolean } = {},
  ) {
    if (!isActive(session)) return;
    // Marking the session first keeps the mirror from reporting this stop a second time.
    yield* setSession(session.sessionId, { state: "stopped", pending: [] });
    let summary = "Nothing was running.";
    if (session.kind === "pipeline" && session.pipelineRunId !== null) {
      const run = yield* host.readRun(session.pipelineRunId).pipe(Effect.option);
      if (
        run._tag === "Some" &&
        (run.value.status === "running" || run.value.status === "paused")
      ) {
        const step = run.value.definition.steps[run.value.currentStepIndex]?.name;
        yield* store.markMirrored(session.sessionId, `stopped:run:${session.pipelineRunId}`);
        yield* act(host.cancelPipeline(session.pipelineRunId));
        summary = `The pipeline run was cancelled${step === undefined ? "" : ` at "${step}"`}.`;
      }
    } else if (session.threadId !== null) {
      const stopped = yield* host.interrupt(session.threadId).pipe(Effect.result);
      if (stopped._tag === "Success" && stopped.success.runId !== null) {
        yield* store.markMirrored(session.sessionId, `stopped:${stopped.success.runId}`);
        summary = "The run was interrupted.";
      }
    }
    if (options.comment === false) return;
    yield* outbox.comment(session.sessionId, stoppedSpec(`Stopped. ${summary}`));
  });

  const repeat = (pending: PendingQuestion) =>
    infoSpec(
      `Please pick one of the options by its number or name:\n\n${pending.options
        .map((option, index) => `${index + 1}. ${option.label}`)
        .join("\n")}`,
      { mention: true },
    );

  /**
   * Applies the reply to the pending question. False when the reply was no answer and should be
   * read as a follow-up instead.
   */
  const resolvePending = Effect.fn("JiraAgentSessions.resolvePending")(function* (
    session: SessionRow,
    pending: LaunchPending,
    reply: string,
    context: LaunchContext,
  ) {
    const choice = matchReply(pending, reply);
    if (choice === null && pending.kind !== "input") {
      if (pending.kind === "project" || pending.kind === "pipeline") {
        yield* outbox.comment(session.sessionId, repeat(pending));
        return true;
      }
      return false;
    }
    const answer = choice ?? reply.trim();
    const typed = choice === null && pending.kind === "input" ? yield* frame([answer]) : null;
    const remaining = session.pending.filter((entry) => entry !== pending);
    const delivered = (() => {
      switch (pending.kind) {
        case "approval":
          return act(
            host.respondApproval({
              threadId: pending.threadId ?? "",
              requestId: pending.requestId ?? "",
              decision: answer,
            }),
          );
        case "input":
          return act(
            host.respondInput({
              threadId: pending.threadId ?? "",
              requestId: pending.requestId ?? "",
              questionId: pending.questionId,
              answer: typed ?? answer,
            }),
          );
        case "gate":
        case "escalation": {
          if (answer === "cancel") return null;
          return act(
            host.pipelineAction({
              runId: pending.runId ?? session.pipelineRunId ?? "",
              stepIndex: pending.stepIndex ?? 0,
              action: answer === "continue" ? "continue" : answer === "retry" ? "retry" : "skip",
            }),
          );
        }
        default:
          return null;
      }
    })();
    if (pending.kind === "gate" || pending.kind === "escalation") {
      if (answer === "cancel") {
        yield* stop(session);
        return true;
      }
    }
    yield* setSession(session.sessionId, { state: "working", pending: remaining });
    if (delivered === null) {
      const override: Override =
        pending.kind === "project"
          ? {
              projectId: answer,
              mode:
                (pending.pipelineIds?.[0] ?? null) === null
                  ? { kind: "chat" }
                  : { kind: "pipeline", pipelineId: pending.pipelineIds![0]! },
            }
          : {
              mode: answer === "chat" ? { kind: "chat" } : { kind: "pipeline", pipelineId: answer },
            };
      // Launch with the change that asked for the work, not with the reply that picked an option.
      yield* launch({ ...session, pending: [] }, pending.launch ?? context, override);
      return true;
    }
    const result = yield* delivered;
    if (result._tag === "Failure") {
      yield* say(session, `I couldn't deliver your answer: ${result.failure.message}`);
    }
    return true;
  });

  /** Another comment on an active session: an answer, or a message to the running work. */
  const follow = Effect.fn("JiraAgentSessions.follow")(function* (
    session: SessionRow,
    text: string,
    context: LaunchContext,
  ) {
    const pending = session.pending.at(-1);
    if (pending !== undefined && (yield* resolvePending(session, pending, text, context))) return;
    if (session.threadId === null) {
      if (pending === undefined) yield* launch(session, context, {});
      return;
    }
    yield* setSession(session.sessionId, { state: "working" });
    const framed = yield* frame([text]);
    const sent = yield* act(
      host.sendMessage({
        threadId: session.threadId,
        text: `Follow-up from Jira on ${session.issueKey}:\n\n${framed}`,
      }),
    );
    if (sent._tag === "Failure") {
      yield* say(session, `I couldn't pass your message on: ${sent.failure.message}`);
    }
  });

  /** A finished chat the same trigger may continue: the thread is still there to talk to. */
  const continuable = Effect.fn("JiraAgentSessions.continuable")(function* (
    latest: SessionRow | null,
  ) {
    return (
      latest !== null &&
      latest.kind === "thread" &&
      latest.threadId !== null &&
      (latest.state === "done" || latest.state === "stopped" || latest.state === "error") &&
      // A session whose mirror keys were pruned would mirror its whole thread again.
      (yield* store.isMirrored(latest.sessionId, "linked"))
    );
  });

  const startFrom = Effect.fn("JiraAgentSessions.startFrom")(function* (input: {
    readonly account: AgentAccountRow;
    readonly issue: JiraAgentIssue;
    readonly latest: SessionRow | null;
    readonly startedBy: SessionRow["startedBy"];
    readonly context: LaunchContext;
    readonly via: "webhook" | "poll";
  }) {
    const { account, issue, latest, context } = input;
    const admitted = yield* admission(account, projectKeyOf(issue), context.actor);
    if (admitted._tag === "unrouted") return;
    if (admitted._tag === "refused") {
      // The person is told once, on the session the issue already has or on a new ended one.
      const target =
        latest ??
        (yield* newSession({
          account,
          issue,
          startedBy: input.startedBy,
          actor: context.actor,
          eventId: context.eventId,
          state: "ended",
        }))?.session ??
        null;
      if (target === null) return;
      yield* refuse(target, admitted.text, context.eventId, { end: false });
      yield* markHandled(target.sessionId, context.eventId);
      return;
    }
    const decided = yield* decideMode(issue.labels, context.text, admitted.route);
    if (decided.mode.kind === "chat" && (yield* continuable(latest))) {
      const session = latest!;
      const epoch = (typeof session.meta["epoch"] === "number" ? session.meta["epoch"] : 0) + 1;
      yield* setSession(session.sessionId, {
        state: "working",
        pending: [],
        startedBy: input.startedBy,
        triggerPerson:
          context.actor.id === ""
            ? null
            : { id: context.actor.id, name: context.actor.displayName },
        meta: { ...session.meta, epoch, flush: false },
      });
      yield* patchTestProgress(
        store,
        session.sessionId,
        { eventReceived: true, via: input.via },
        true,
      );
      const framed = yield* frame([
        context.text === "" ? `Work on ${issue.key} again.` : context.text,
      ]);
      const sent = yield* act(
        host.sendMessage({
          threadId: session.threadId!,
          text: `Follow-up from Jira on ${issue.key}:\n\n${framed}`,
        }),
      );
      if (sent._tag === "Failure") {
        yield* fail(session, `I couldn't pass your message on: ${sent.failure.message}`);
        return;
      }
      yield* patchTestProgress(store, session.sessionId, { workStarted: true });
      yield* markHandled(session.sessionId, context.eventId);
      return;
    }
    const created = yield* newSession({
      account,
      issue,
      startedBy: input.startedBy,
      actor: context.actor,
      eventId: context.eventId,
      state: "working",
    });
    if (created === null) return;
    const { session } = created;
    yield* patchTestProgress(
      store,
      session.sessionId,
      { eventReceived: true, via: input.via },
      true,
    );
    // A redelivery after a crash resumes only sessions that never started.
    if (
      !created.inserted &&
      (session.state !== "working" ||
        session.threadId !== null ||
        session.pipelineRunId !== null ||
        session.pending.length > 0)
    ) {
      return;
    }
    yield* launch(session, context, decided.mode.kind === "unknown" ? {} : { mode: decided.mode });
    // A replay of this change (a batch retried, a restart before the cursor moved) is no follow-up.
    yield* markHandled(session.sessionId, context.eventId);
  });

  const processEvent = Effect.fn("JiraAgentSessions.processEvent")(function* (
    input: IssueEvents,
    event: IssueEvent,
  ) {
    const { account, issue } = input;
    const eventId = eventIdOf(event);
    const latest = yield* store.latestForIssue(account.accountId, issue.key);
    if (latest !== null && handledOf(latest).includes(eventId)) return;
    const active = isActive(latest) ? latest : null;
    const context = (text: string): LaunchContext => ({ text, actor: event.actor, eventId });
    const done = (session: SessionRow | null) =>
      session === null ? Effect.void : markHandled(session.sessionId, eventId);

    const stopIfAllowed = Effect.gen(function* () {
      if (active === null) return;
      // Stopping works while the agent is switched off; only the route's people may do it.
      const admitted = yield* admission(account, active.projectKey, event.actor, {
        ignoreSwitch: true,
      });
      if (admitted._tag !== "admitted") return;
      yield* stop(active);
      yield* done(active);
    });

    switch (event.kind) {
      case "assigned":
      case "label-added":
        if (active !== null) return;
        return yield* startFrom({
          account,
          issue,
          latest,
          startedBy: event.kind === "assigned" ? "assignment" : "label",
          context: context(""),
          via: input.via,
        });
      case "unassigned":
        if (active?.startedBy !== "assignment") return;
        return yield* stopIfAllowed;
      case "label-removed":
        if (event.familyRemains) return;
        return yield* stopIfAllowed;
      case "comment": {
        switch (event.commentKind) {
          case "stop":
            return yield* stopIfAllowed;
          case "command":
          case "mention":
            if (active === null) {
              return yield* startFrom({
                account,
                issue,
                latest,
                startedBy: "comment",
                context: context(event.instruction),
                via: input.via,
              });
            }
            break;
          case "plain":
            // Plain comments steer running work and answer questions; on a finished session they are talk.
            if (active === null) return;
            break;
        }
        if (active === null) return;
        // Answers and follow-ups keep an active session going while the agent is switched off.
        const admitted = yield* admission(account, active.projectKey, event.actor, {
          ignoreSwitch: true,
        });
        if (admitted._tag !== "admitted") {
          if (admitted._tag === "refused" && event.commentKind !== "plain") {
            yield* refuse(active, admitted.text, eventId, { end: false });
          }
          return yield* done(active);
        }
        const text = event.commentKind === "plain" ? event.text : event.instruction;
        if (text.trim() !== "") yield* follow(active, text, context(text));
        return yield* done(active);
      }
    }
  });

  const handle: JiraAgentSessions["Service"]["handle"] = Effect.fn("JiraAgentSessions.handle")(
    function* (input) {
      if ((yield* host.policyDenied) !== undefined) return;
      const commentIds = input.events.flatMap((event) =>
        event.kind === "comment" ? [event.commentId] : [],
      );
      // A comment the agent posted that the poller saw before its row was marked sent is its own.
      if (commentIds.length > 0) yield* outbox.settle(input.account.accountId, input.issue.key);
      const own = yield* store.ownCommentIds(input.account.accountId, commentIds);
      for (const event of input.events) {
        if (event.kind === "comment" && own.has(event.commentId)) continue;
        yield* locks.withLock(
          lockKey({ accountId: input.account.accountId, issueKey: input.issue.key }),
          processEvent(input, event),
        );
      }
    },
    // A failure the handler could not answer for (Jira or the host down) leaves the cursor.
    Effect.orDie,
  );

  const stopSession: JiraAgentSessions["Service"]["stopSession"] = Effect.fn(
    "JiraAgentSessions.stopSession",
  )(function* (sessionId, options) {
    const row = yield* store.getSession(sessionId);
    if (row === null) return;
    yield* locks.withLock(
      lockKey(row),
      Effect.gen(function* () {
        const session = yield* store.getSession(sessionId);
        if (session !== null) yield* stop(session, options);
      }),
    );
  });

  return JiraAgentSessions.of({
    handle,
    stopSession,
    // oxlint-disable-next-line effecttsgo/effect-fn-opportunity -- A generic passthrough to the lock.
    withSessionLock: (session, effect) => locks.withLock(lockKey(session), effect),
    revision: Effect.sync(() => revision),
  });
});

/** Needs JiraAgentStore, JiraAgentOutbox, JiraApi, JiraAgentSiteLimiter and JiraAgentHost. */
export const layer = Layer.effect(JiraAgentSessions, make);
