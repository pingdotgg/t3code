/**
 * Turns Linear agent webhook events into J4 work: a session starts a chat or a pipeline,
 * replies answer what the session waits on, and a stop signal stops the work. Everything it
 * learns about the work later (progress, answers, results) is the mirror's job.
 */
import {
  LinearAgentApi,
  type LinearAgentIssue,
} from "@t3tools/issue-tracker-linear/server/LinearAgentApi";
import type { LinearAgentTeamRoute } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { chooseMode, type ModeChoice } from "../issueAgent/modeChoice.ts";
import { frameUntrusted } from "../issueAgent/untrustedText.ts";
import {
  distinctLabels,
  errorActivity,
  matchOption,
  repeatQuestion,
  response,
  selectActivity,
  thought,
} from "./activityMapping.ts";
import * as LinearAgentHost from "./LinearAgentHost.ts";
import * as LinearAgentIngress from "./LinearAgentIngress.ts";
import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentOutbox from "./LinearAgentOutbox.ts";
import * as LinearAgentRemoteHost from "./LinearAgentRemoteHost.ts";
import { pickMachine, type Machine } from "./LinearAgentPlacement.ts";
import {
  LinearAgentStore,
  type AttachIntent,
  type PendingElicitation,
  type SessionRow,
} from "./LinearAgentStore.ts";
import { patchTestProgress, readTestProgress } from "./testProgress.ts";
import type { LinearWebhookPayload } from "./webhookEvent.ts";

const DISABLED_TEXT = "J4 Code isn't enabled for this team. Ask a J4 Code admin to allow it.";
const ENDED_TEXT = "This session has ended in J4 Code. Mention me again to start new work.";
const CHAT_INSTEAD = { label: "Chat instead", value: "chat" } as const;
const MAX_SELECT_OPTIONS = 10;
const MAX_PROJECT_OPTIONS = 5;
const CONFIDENT = 0.8;
const ENABLED_CONFIG = "enabled";

export class LinearAgentSessions extends Context.Service<
  LinearAgentSessions,
  {
    /**
     * Serializes every read-modify-write of one session's row. The webhook handler and the
     * mirror both rewrite `pending`, so both take this lock.
     */
    readonly withSessionLock: <A, E, R>(
      sessionId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Moves on whenever work starts, so the mirror knows a new thread is worth watching. */
    readonly revision: Effect.Effect<number>;
    /**
     * Makes a session that J4 created for an existing thread: the row, the opening thought, the
     * link marker and the issue update. Safe to run twice for one session, whichever of the
     * `createSessionOnIssue` answer and the `created` webhook comes first. Null when the session
     * id already belongs to other work.
     */
    readonly adoptThread: (input: {
      readonly sessionId: string;
      readonly intent: AttachIntent;
      readonly teamId: string | null;
      readonly issueUrl: string;
      /** Known when the caller has just read the issue; otherwise it is read for the update. */
      readonly issue?: LinearAgentIssue | undefined;
    }) => Effect.Effect<SessionRow | null>;
    /** A finished session whose thread started another run is active again, and watched again. */
    readonly activate: (sessionId: string) => Effect.Effect<void>;
    /**
     * Whether the session's work may still reach Linear: no policy denial, the master switch, a
     * connected install and an open route. The allowed people do not apply: nobody in Linear asked.
     */
    readonly mayMirror: (session: SessionRow) => Effect.Effect<boolean>;
  }
>()("t3/linearAgent/LinearAgentSessions") {}

const isoNow = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** The opening thought's mirror key. Missing on a finished session means its keys were pruned. */
export const OPENING_KEY = "created:thought";
/** The lock key that orders placements; session ids never take this form. */
const PLACEMENT_LOCK = "linear-agent:placement";

const routeOpen = (route: LinearAgentTeamRoute | null): route is LinearAgentTeamRoute =>
  route !== null && route.enabled && !route.accessRemoved;

type Override = {
  readonly projectId?: string | undefined;
  readonly mode?: ModeChoice | undefined;
};

/** What a launch needs from the event that started it. */
interface LaunchContext {
  readonly comment: string;
  readonly promptContext: string;
  readonly guidance: ReadonlyArray<string>;
  readonly previousComments: ReadonlyArray<string>;
  /** The session's creator; null when an automation delegated the issue. */
  readonly creatorId: string | null;
  /** Who asked for this launch, checked against the team's allowed users. */
  readonly actorId: string | null;
}

/** A choice asked before work starts keeps the event that asked for the work, to launch with it. */
type LaunchPending = PendingElicitation & { readonly launch?: LaunchContext };

const launchContext = (
  payload: LinearWebhookPayload,
  comment: string,
  actorId: string | null,
): LaunchContext => ({
  comment,
  promptContext: payload.promptContext ?? "",
  guidance: (payload.guidance ?? []).flatMap((rule) => (rule.body ? [rule.body] : [])),
  previousComments: (payload.previousComments ?? []).flatMap((c) => (c.body ? [c.body] : [])),
  creatorId: payload.agentSession?.creator?.id ?? null,
  actorId,
});

interface Work {
  readonly kind: "thread" | "pipeline";
  readonly threadId: string;
  readonly runId: string | null;
  /** The linked environment the work runs on; null is this machine. */
  readonly environmentId: string | null;
}

const make = Effect.gen(function* () {
  const store = yield* LinearAgentStore;
  const outbox = yield* LinearAgentOutbox.LinearAgentOutbox;
  const oauth = yield* LinearAgentOAuth.LinearAgentOAuth;
  const api = yield* LinearAgentApi;
  const host = yield* LinearAgentHost.LinearAgentHost;
  const remote = yield* LinearAgentRemoteHost.LinearAgentRemoteHost;
  const locks = yield* KeyedLock.make<string>();
  let revision = 0;

  const now = Effect.map(Clock.currentTimeMillis, isoNow);

  const setSession = Effect.fn("LinearAgentSessions.setSession")(function* (
    sessionId: string,
    patch: Parameters<LinearAgentStore["Service"]["updateSession"]>[1],
  ) {
    yield* store.updateSession(sessionId, patch, yield* now);
    // The mirror drops sessions that ended; a session that is active again must be watched again.
    if (patch.state === "working" || patch.state === "awaiting-input") revision += 1;
  });

  const fail = Effect.fn("LinearAgentSessions.fail")(function* (
    session: SessionRow,
    message: string,
  ) {
    yield* outbox.activity(session.sessionId, errorActivity(message));
    yield* setSession(session.sessionId, { state: "error" });
    yield* patchTestProgress(store, session.sessionId, { error: message });
  });

  const ask = Effect.fn("LinearAgentSessions.ask")(function* (
    session: SessionRow,
    body: string,
    pending: LaunchPending,
  ) {
    yield* outbox.activity(session.sessionId, selectActivity(body, pending.options));
    yield* setSession(session.sessionId, { state: "awaiting-input", pending: [pending] });
  });

  /** The actions of the session's own machine: a chat stays where it started. */
  const hostFor = (session: SessionRow): LinearAgentRemoteHost.SessionHost =>
    session.environmentId === null ? host : remote.forEnvironment(session.environmentId);

  const frame = (sections: ReadonlyArray<string>) => frameUntrusted(sections, "Linear");

  /** The master switch, a connected install, an allowed team and, when listed, an allowed person. */
  const admission = Effect.fn("LinearAgentSessions.admission")(function* (
    organizationId: string,
    teamId: string | null,
    actorId: string | null,
  ) {
    const install = yield* store.getInstall(organizationId);
    if (install === null || install.status !== "connected") return "not-installed" as const;
    if ((yield* store.getConfig(ENABLED_CONFIG)) !== "1") return "refused" as const;
    const route = teamId === null ? null : yield* store.getRoute(organizationId, teamId);
    const allowed =
      routeOpen(route) &&
      (route.allowedUserIds === null ||
        (actorId !== null && route.allowedUserIds.includes(actorId)));
    if (!allowed) return "refused" as const;
    return "admitted" as const;
  });

  const mayMirror: LinearAgentSessions["Service"]["mayMirror"] = Effect.fn(
    "LinearAgentSessions.mayMirror",
  )(function* (session) {
    if ((yield* host.policyDenied) !== undefined) return false;
    const install = yield* store.getInstall(session.organizationId);
    if (install === null || install.status !== "connected") return false;
    if ((yield* store.getConfig(ENABLED_CONFIG)) !== "1") return false;
    const route =
      session.teamId === null
        ? null
        : yield* store.getRoute(session.organizationId, session.teamId);
    return routeOpen(route);
  });

  const refuse = Effect.fn("LinearAgentSessions.refuse")(function* (
    sessionId: string,
    key?: string,
  ) {
    yield* outbox.activity(sessionId, response(DISABLED_TEXT), key);
    yield* setSession(sessionId, { state: "ended", pending: [] });
  });

  const buildPrompt = Effect.fn("LinearAgentSessions.buildPrompt")(function* (
    issue: LinearAgentIssue,
    context: LaunchContext,
  ) {
    const body = context.promptContext === "" ? context.comment : context.promptContext;
    const framed = yield* frame([
      issue.title,
      body,
      ...context.previousComments.map((comment) => `Earlier comment on the issue:\n${comment}`),
      ...context.guidance.map((rule) => `Guidance for agents in this workspace:\n${rule}`),
    ]);
    return [
      `You were asked to work on the Linear issue ${issue.identifier} (${issue.url}).`,
      "Your messages and final answer are shown to the person in Linear.",
      framed,
    ].join("\n\n");
  });

  const projectOptions = (projects: ReadonlyArray<LinearAgentHost.HostProject>) =>
    distinctLabels(
      projects
        .slice(0, MAX_PROJECT_OPTIONS)
        .map((p) => ({ label: p.name, value: p.id, detail: p.folder })),
    );

  /** The project to run in, or null after the session was told what to do about it. */
  const resolveProject = Effect.fn("LinearAgentSessions.resolveProject")(function* (
    session: SessionRow,
    issue: LinearAgentIssue,
    route: LinearAgentTeamRoute | null,
    pipelineId: string | null,
    context: LaunchContext,
  ) {
    if (route?.projectId != null) return route.projectId as string;
    const bound = yield* host.boundProject(issue.team.key);
    if (bound !== null) return bound;
    const projects = yield* host.listProjects;
    const candidates = projects.flatMap((project) =>
      project.repository !== null && project.hostname !== null
        ? [{ hostname: project.hostname, repositoryFullName: project.repository }]
        : [],
    );
    const suggestions =
      candidates.length === 0
        ? []
        : yield* oauth
            .withAccessToken(session.organizationId, (token) =>
              api.repositorySuggestions(token, {
                issueId: issue.id,
                agentSessionId: session.sessionId,
                candidates,
              }),
            )
            .pipe(Effect.orElseSucceed(() => []));
    const suggested = suggestions.flatMap((suggestion) =>
      projects.filter(
        (project) =>
          project.repository?.toLowerCase() === suggestion.repositoryFullName.toLowerCase(),
      ),
    );
    const only = suggestions.length === 1 ? suggestions[0] : undefined;
    if (only !== undefined && only.confidence >= CONFIDENT && suggested[0] !== undefined) {
      return suggested[0].id;
    }
    const ordered = [...suggested, ...projects.filter((p) => !suggested.includes(p))];
    if (ordered.length === 0) {
      yield* fail(
        session,
        `I couldn't tell which J4 Code project ${issue.identifier} belongs to. Bind the ${issue.team.key} team to a project in the J4 Code Linear agent settings, then mention me again.`,
      );
      return null;
    }
    const options = projectOptions(ordered);
    yield* ask(session, `Which project should I work in for ${issue.identifier}?`, {
      kind: "project",
      options,
      projectIds: options.map((option) => option.value),
      pipelineIds: pipelineId === null ? [] : [pipelineId],
      launch: context,
    });
    return null;
  });

  /** Moves the issue to the first started state and delegates it to the app, where nobody did. */
  const updateIssueStarted = Effect.fn("LinearAgentSessions.updateIssueStarted")(function* (
    session: SessionRow,
    issue: LinearAgentIssue,
  ) {
    const install = yield* store.getInstall(session.organizationId);
    const started = [...issue.startedStates].toSorted((a, b) => a.position - b.position)[0];
    const moves =
      started !== undefined &&
      !["started", "completed", "canceled"].includes(issue.stateType ?? "");
    const delegate = issue.delegateId === null && install !== null;
    if (!moves && !delegate) return;
    yield* oauth
      .withAccessToken(session.organizationId, (token) =>
        api.updateIssue(token, issue.id, {
          ...(moves ? { stateId: started.id } : {}),
          ...(delegate ? { delegateId: install.appUserId } : {}),
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not update the Linear issue", { cause: error.message }),
        ),
      );
  });

  const markStarted = Effect.fn("LinearAgentSessions.markStarted")(function* (
    session: SessionRow,
    issue: LinearAgentIssue,
    context: LaunchContext,
  ) {
    // An automation delegated the issue: it owns triage, state and assignment.
    if (context.creatorId === null) return;
    yield* updateIssueStarted(session, issue);
  });

  /**
   * A chat starts on the machine with the fewest active sessions, or here when none is better.
   * The machine is pinned before the launch, so a crash, a redelivery or a reply after a lost
   * answer launches there again, with the same request id, rather than somewhere new.
   */
  const launchChatPlaced = Effect.fn("LinearAgentSessions.launchChatPlaced")(function* (
    session: SessionRow,
    request: LinearAgentHost.HostLaunchRequest,
  ) {
    const here = (): Effect.Effect<Work, LinearAgentHost.LinearAgentHostError> =>
      host.launchChat(request).pipe(
        Effect.map((result): Work => ({
          kind: "thread",
          threadId: result.threadId,
          runId: null,
          environmentId: null,
        })),
      );
    // The wizard's test always runs here: it checks this machine's own setup.
    if (session.origin === "test") return yield* here();
    const pinned = session.environmentId;
    const selected = pinned === null ? yield* remote.selected : [pinned];
    if (selected.length === 0) return yield* here();
    // Only the machines that could win are worth a look: each costs a probe.
    const quieter =
      pinned === null
        ? yield* store
            .activeSessionCounts(session.sessionId)
            .pipe(
              Effect.map((counts) =>
                selected.filter((id) => (counts.get(id) ?? 0) < (counts.get(null) ?? 0)),
              ),
            )
        : selected;
    if (quieter.length === 0) return yield* here();
    const project = (yield* host.listProjects).find(
      (candidate) => candidate.id === request.projectId,
    );
    const repository = project === undefined ? null : yield* remote.repositoryOf(project.folder);
    if (project === undefined || repository === null) {
      if (pinned === null) return yield* here();
      return yield* new LinearAgentHost.LinearAgentHostError({
        message: `Project ${project?.name ?? request.projectId} has no repository to run on another machine.`,
      });
    }
    // Resolved before the pin: a failure here sent nothing anywhere.
    const runtimeMode = yield* host.resolveRuntimeMode({
      projectId: request.projectId,
      requested: request.runtimeMode,
    });

    let machine: Machine | null;
    if (pinned === null) {
      const machines = yield* remote.candidates(quieter);
      if (machines.length === 0) return yield* here();
      // Picked and pinned in one step, so chats placed at once see each other.
      machine = yield* locks.withLock(
        PLACEMENT_LOCK,
        Effect.gen(function* () {
          const picked = pickMachine({
            machines,
            counts: yield* store.activeSessionCounts(session.sessionId),
          });
          if (picked !== null) {
            yield* setSession(session.sessionId, { environmentId: picked.environmentId });
          }
          return picked;
        }),
      );
      if (machine === null) return yield* here();
    } else {
      machine = { environmentId: pinned, label: (yield* remote.label(pinned)) ?? pinned };
    }

    const launched = yield* remote
      .launchChat({ machine, request, project, repository, runtimeMode, resumed: pinned !== null })
      .pipe(Effect.result);
    if (launched._tag === "Success") {
      return {
        kind: "thread",
        threadId: launched.success.threadId,
        runId: null,
        environmentId: machine.environmentId,
      } satisfies Work;
    }
    // Only a launch that ran nothing there may run here: an unknown outcome could start it twice.
    if (launched.failure.outcome === "unknown") {
      return yield* new LinearAgentHost.LinearAgentHostError({ message: launched.failure.message });
    }
    yield* setSession(session.sessionId, { environmentId: null });
    yield* Effect.logWarning("A machine could not start a Linear chat; running it here", {
      machine: machine.label,
      reason: launched.failure.message,
    });
    yield* outbox.activity(
      session.sessionId,
      thought(
        `Running on the main J4 Code machine because ${machine.label} could not start it.`,
        true,
      ),
    );
    return yield* here();
  });

  const startWork = (
    session: SessionRow,
    mode: ModeChoice,
    request: LinearAgentHost.HostLaunchRequest,
  ): Effect.Effect<Work, LinearAgentHost.LinearAgentHostError> =>
    mode.kind === "pipeline"
      ? host.startPipeline({ ...request, pipelineId: mode.pipelineId }).pipe(
          Effect.map((result): Work => ({
            kind: "pipeline",
            threadId: result.parentThreadId,
            runId: result.runId,
            environmentId: null,
          })),
        )
      : launchChatPlaced(session, request);

  const launchWork = Effect.fn("LinearAgentSessions.launchWork")(function* (
    session: SessionRow,
    context: LaunchContext,
    override: Override,
  ) {
    const fetched = yield* oauth
      .withAccessToken(session.organizationId, (token) => api.issue(token, session.issueId))
      .pipe(Effect.result);
    if (fetched._tag === "Failure") {
      return yield* fail(session, `Linear did not answer: ${fetched.failure.message}`);
    }
    const issue = fetched.success;
    if (issue === null) {
      return yield* fail(session, `Linear no longer has the issue ${session.issueIdentifier}.`);
    }
    // The issue may have moved to another team since the session started.
    const admitted = yield* admission(session.organizationId, issue.team.id, context.actorId);
    if (admitted !== "admitted") return yield* refuse(session.sessionId);
    const route = yield* store.getRoute(session.organizationId, issue.team.id);

    // A chat whose launch may have reached its pinned machine is launched there again, as a chat.
    let mode: ModeChoice | undefined =
      session.environmentId === null ? override.mode : { kind: "chat" };
    if (mode === undefined) {
      const pipelines = yield* host.listPipelines;
      const projectDefault =
        issue.project === null
          ? null
          : yield* store.getProjectDefault(session.organizationId, issue.project.id);
      mode = chooseMode({
        labels: issue.labels,
        text: context.comment,
        pipelines,
        projectPipelineId: projectDefault?.defaultPipelineId ?? null,
        defaultPipelineId: route?.defaultPipelineId ?? null,
      });
      if (mode.kind === "unknown") {
        const options = [
          ...distinctLabels(
            pipelines.slice(0, MAX_SELECT_OPTIONS - 1).map((p) => ({ label: p.name, value: p.id })),
            [CHAT_INSTEAD.label],
          ),
          CHAT_INSTEAD,
        ];
        return yield* ask(
          session,
          `There is no pipeline named "${mode.name}". What should I run?`,
          {
            kind: "pipeline",
            options,
            pipelineIds: pipelines.map((p) => p.id),
            launch: context,
          },
        );
      }
    }

    const pipelineId = mode.kind === "pipeline" ? mode.pipelineId : null;
    const projectId =
      override.projectId ?? (yield* resolveProject(session, issue, route, pipelineId, context));
    if (projectId === null) return;

    const request = {
      sessionId: session.sessionId,
      projectId,
      issue: {
        identifier: issue.identifier,
        url: issue.url,
        title: issue.title,
        branchName: issue.branchName,
        teamKey: issue.team.key,
      },
      prompt: yield* buildPrompt(issue, context),
      runtimeMode: route?.runtimeMode ?? null,
    } as const;

    const launched = yield* startWork(session, mode, request).pipe(Effect.result);
    if (launched._tag === "Failure") {
      return yield* fail(session, `I couldn't start the work: ${launched.failure.message}`);
    }
    const work = launched.success;
    yield* setSession(session.sessionId, {
      kind: work.kind,
      threadId: work.threadId,
      pipelineRunId: work.runId,
      environmentId: work.environmentId,
      state: "working",
      pending: [],
    });
    yield* patchTestProgress(store, session.sessionId, {
      workLaunched: true,
      threadId: work.threadId as never,
      pipelineRunId: work.runId as never,
    });

    // The machine a chat runs on has no Linear credentials: its thread is not linked to the
    // issue there, and the session counts as linked here.
    const linked =
      work.environmentId === null
        ? yield* host
            .linkThread({
              threadId: work.threadId,
              issue: {
                identifier: issue.identifier,
                url: issue.url,
                title: issue.title,
                teamKey: issue.team.key,
              },
            })
            .pipe(Effect.result)
        : ({ _tag: "Success" } as const);
    if (linked._tag === "Success") yield* store.markMirrored(session.sessionId, "linked");
    else yield* Effect.logWarning("Could not link the thread to its Linear issue", linked.failure);
    // "Open in J4 Code" is the mirror's: it follows the public address while the session runs.
    yield* markStarted(session, issue, context);
  });

  // A failed lookup must not leave the session working with only "Looking at…" posted.
  const launch = Effect.fn("LinearAgentSessions.launch")(function* (
    session: SessionRow,
    context: LaunchContext,
    override: Override,
  ) {
    yield* launchWork(session, context, override).pipe(
      Effect.catch((error) => fail(session, `I couldn't start the work: ${error.message}`)),
    );
  });

  const activate = Effect.fn("LinearAgentSessions.activate")(function* (sessionId: string) {
    yield* setSession(sessionId, { state: "working" });
  });

  const adoptThread: LinearAgentSessions["Service"]["adoptThread"] = Effect.fn(
    "LinearAgentSessions.adoptThread",
  )(function* (input) {
    const { intent } = input;
    const stamp = yield* now;
    // A thread without runs has nothing to post or to end on: it waits, done, for its first run.
    const thread = yield* host
      .readThread(intent.threadId, intent.issueIdentifier, () => false)
      .pipe(Effect.orElseSucceed(() => null));
    yield* store.insertSession({
      sessionId: input.sessionId,
      organizationId: intent.organizationId,
      issueId: intent.issueId,
      issueIdentifier: intent.issueIdentifier,
      issueUrl: input.issueUrl,
      teamId: input.teamId,
      kind: "thread",
      threadId: intent.threadId,
      pipelineRunId: null,
      environmentId: null,
      // Otherwise the mirror posts the history, then ends the session if the thread is idle.
      state: thread !== null && thread.runs.length === 0 ? "done" : "working",
      origin: "attached",
      pending: [],
      prUrls: [],
      lastActivityAt: stamp,
      createdAt: stamp,
      updatedAt: stamp,
    });
    const session = yield* store.getSession(input.sessionId);
    if (session === null || session.threadId !== intent.threadId) return null;
    yield* outbox.activity(
      session.sessionId,
      thought(`Mirroring the J4 Code thread on ${intent.issueIdentifier}…`),
      OPENING_KEY,
    );
    if (session.state === "done") {
      // Nothing to post yet: Linear shows the session as finished until the first run.
      yield* outbox.activity(
        session.sessionId,
        response("The thread has no messages yet. New activity will show up here."),
        "attached:idle",
      );
    }
    yield* store.markMirrored(session.sessionId, "linked");
    yield* store.claimAttachedLink({
      threadId: intent.threadId,
      issueIdentifier: intent.issueIdentifier,
      linkedAt: intent.linkedAt,
      sessionId: session.sessionId,
    });
    revision += 1;
    if (yield* store.markMirrored(session.sessionId, "started")) {
      const issue =
        input.issue ??
        (yield* oauth
          .withAccessToken(intent.organizationId, (token) => api.issue(token, intent.issueId))
          .pipe(Effect.orElseSucceed(() => null)));
      if (issue !== null) yield* updateIssueStarted(session, issue);
    }
    return session;
  });

  /** `prompter` is set when a prompt arrives for a session this host never saw created. */
  const created = Effect.fn("LinearAgentSessions.created")(function* (
    payload: LinearWebhookPayload,
    prompter?: { readonly actorId: string | null; readonly body: string },
  ) {
    if ((yield* host.policyDenied) !== undefined) return;
    const linear = payload.agentSession;
    const organizationId = payload.organizationId;
    const issue = linear?.issue;
    if (!linear || !organizationId || !issue) return;
    // A session J4 made for an existing thread: the thread is the work, nothing is launched, and
    // whichever of this webhook and the creating call ran first has already made the row.
    if ((yield* store.getSession(linear.id))?.origin === "attached") return;
    // Only a session without a comment can be the one J4 is creating: a mention made meanwhile
    // on the same issue is launched as usual.
    const intent =
      prompter === undefined && (linear.comment?.body ?? "").trim() === ""
        ? yield* store.takeAttachIntent(organizationId, issue.id, yield* Clock.currentTimeMillis)
        : null;
    if (intent !== null) {
      yield* adoptThread({
        sessionId: linear.id,
        intent,
        teamId: issue.team?.id ?? issue.teamId ?? null,
        issueUrl: issue.url ?? "",
      });
      return;
    }
    const stamp = yield* now;
    const progress = yield* readTestProgress(store);
    const armed =
      (yield* store.getConfig("test_progress")) !== null &&
      (progress.sessionId === null || progress.sessionId === linear.id);
    yield* store.insertSession({
      sessionId: linear.id,
      organizationId,
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      issueUrl: issue.url ?? "",
      teamId: issue.team?.id ?? issue.teamId ?? null,
      kind: "thread",
      threadId: null,
      pipelineRunId: null,
      environmentId: null,
      state: "working",
      origin: armed ? "test" : "mention",
      pending: [],
      prUrls: [],
      lastActivityAt: stamp,
      createdAt: stamp,
      updatedAt: stamp,
    });
    const session = yield* store.getSession(linear.id);
    // Linear wants a first activity within ten seconds, so this goes before any slow work.
    yield* outbox.activity(linear.id, thought(`Looking at ${issue.identifier}…`), OPENING_KEY);
    yield* patchTestProgress(store, linear.id, { webhookReceived: true, signatureOk: true }, true);
    // A redelivery after a crash resumes only sessions that never started.
    if (
      session === null ||
      session.state !== "working" ||
      session.threadId !== null ||
      session.pipelineRunId !== null ||
      session.pending.length > 0
    ) {
      return;
    }

    // The person who asked is admitted: the creator, or whoever prompted an unknown session.
    const actorId = prompter === undefined ? (linear.creator?.id ?? null) : prompter.actorId;
    const admitted = yield* admission(organizationId, session.teamId, actorId);
    if (admitted === "not-installed") {
      // "Looking at…" would otherwise post long after, once the workspace is reconnected.
      yield* store.dropOutbox(linear.id);
      return yield* setSession(linear.id, { state: "ended" });
    }
    if (admitted === "refused") return yield* refuse(linear.id, "created:disabled");
    const comment = prompter?.body ?? linear.comment?.body ?? "";
    yield* launch(session, launchContext(payload, comment, actorId), {});
  });

  const act = (effect: Effect.Effect<void, LinearAgentHost.LinearAgentHostError>) =>
    effect.pipe(Effect.result);

  /** Applies the reply to the pending choice. Returns false when the reply was no answer. */
  const resolvePending = Effect.fn("LinearAgentSessions.resolvePending")(function* (
    session: SessionRow,
    pending: LaunchPending,
    reply: string,
    context: LaunchContext,
  ) {
    const choice = matchOption(pending, reply);
    const clear = setSession(session.sessionId, {
      state: "working",
      pending: session.pending.filter((entry) => entry !== pending),
    });
    if (choice === null && pending.kind !== "input") {
      yield* outbox.activity(
        session.sessionId,
        selectActivity(repeatQuestion(pending.options), pending.options),
      );
      return;
    }
    const answer = choice ?? reply.trim();
    // A typed answer reaches the agent like any other Linear text: framed as untrusted.
    const typed = choice === null && pending.kind === "input" ? yield* frame([answer]) : null;
    const delivered = (() => {
      switch (pending.kind) {
        case "approval":
          return act(
            hostFor(session).respondApproval({
              threadId: pending.threadId ?? "",
              requestId: pending.requestId ?? "",
              decision: answer,
            }),
          );
        case "input":
          return act(
            hostFor(session).respondInput({
              threadId: pending.threadId ?? "",
              requestId: pending.requestId ?? "",
              questionId: pending.questionId,
              answer: typed ?? answer,
            }),
          );
        case "gate":
        case "escalation": {
          const runId = pending.runId ?? session.pipelineRunId ?? "";
          if (answer === "cancel") return stop(session).pipe(Effect.result);
          return act(
            host.pipelineAction({
              runId,
              stepIndex: pending.stepIndex ?? 0,
              action: answer === "continue" ? "continue" : answer === "retry" ? "retry" : "skip",
            }),
          );
        }
        default:
          return null;
      }
    })();
    yield* clear;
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
      // Launch with the event that asked for the work, not with the reply that picked an option.
      const asked = pending.launch ?? context;
      yield* launch({ ...session, pending: [] }, { ...asked, actorId: context.actorId }, override);
      return;
    }
    const result = yield* delivered;
    if (result._tag === "Failure") {
      yield* outbox.activity(
        session.sessionId,
        thought(`I couldn't deliver your answer: ${result.failure.message}`),
      );
    }
  });

  const stop = Effect.fn("LinearAgentSessions.stop")(function* (session: SessionRow) {
    // A refused or unlinked session stays ended, so a later prompt cannot reach its thread.
    if (session.state === "ended") {
      yield* outbox.activity(session.sessionId, response("Stopped. Nothing was running."));
      return;
    }
    // Marking the session first keeps the mirror from reporting this stop a second time.
    yield* setSession(session.sessionId, { state: "stopped", pending: [] });
    let summary = "Nothing was running.";
    // A chat on another machine that cannot be reached may well still be running.
    let unreached: string | null = null;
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
      const stopped = yield* hostFor(session).interrupt(session.threadId).pipe(Effect.result);
      if (stopped._tag === "Success" && stopped.success.runId !== null) {
        yield* store.markMirrored(session.sessionId, `stopped:${stopped.success.runId}`);
        summary = "The run was interrupted.";
      } else if (stopped._tag === "Failure" && session.environmentId !== null) {
        // A machine that is no longer linked never answers again: the session stops here.
        if ((yield* remote.label(session.environmentId)) === null) {
          summary = "The machine it ran on is no longer linked, so the chat may still run there.";
        } else {
          unreached = stopped.failure.message;
          yield* setSession(session.sessionId, { state: session.state, pending: session.pending });
        }
      }
    } else if (session.environmentId !== null) {
      const label = (yield* remote.label(session.environmentId)) ?? session.environmentId;
      summary = `${label} may have started the chat before its answer was lost; check J4 Code there.`;
    }
    yield* outbox.activity(
      session.sessionId,
      response(unreached === null ? `Stopped. ${summary}` : `I couldn't stop it: ${unreached}`),
    );
  });

  const prompted = Effect.fn("LinearAgentSessions.prompted")(function* (
    payload: LinearWebhookPayload,
  ) {
    if ((yield* host.policyDenied) !== undefined) return;
    const id = payload.agentSession?.id;
    if (!id) return;
    const activity = payload.agentActivity;
    const actorId = activity?.user?.id ?? activity?.userId ?? null;
    const reply = activity?.body ?? activity?.content?.body ?? "";
    const session = yield* store.getSession(id);
    if (activity?.signal === "stop") return session === null ? undefined : yield* stop(session);
    if (session === null) return yield* created(payload, { actorId, body: reply });
    // Every prompt is a fresh request: follow-ups and answers are held to the same rules, for
    // the team the issue is in now.
    const issue = payload.agentSession?.issue;
    const teamId = issue?.team?.id ?? issue?.teamId ?? session.teamId;
    if (teamId !== null && teamId !== session.teamId) {
      yield* store.updateSession(session.sessionId, { teamId }, yield* now);
    }
    const admitted = yield* admission(session.organizationId, teamId, actorId);
    if (admitted === "not-installed") return;
    if (admitted === "refused") {
      yield* outbox.activity(session.sessionId, response(DISABLED_TEXT));
      return;
    }
    // A finished session whose mirror keys were pruned would mirror its whole thread again.
    const pruned =
      (session.state === "done" || session.state === "stopped" || session.state === "error") &&
      !(yield* store.isMirrored(session.sessionId, OPENING_KEY));
    if (session.state === "ended" || pruned) {
      yield* outbox.activity(session.sessionId, response(ENDED_TEXT));
      return;
    }
    const context = launchContext(payload, reply, actorId);
    const pending = session.pending.at(-1);
    if (pending !== undefined) return yield* resolvePending(session, pending, reply, context);
    if (session.threadId === null) return yield* launch(session, context, {});
    yield* setSession(session.sessionId, { state: "working" });
    const text = yield* frame([reply]);
    const sent = yield* act(
      hostFor(session).sendMessage({
        threadId: session.threadId,
        text: `Follow-up from Linear on ${session.issueIdentifier}:\n\n${text}`,
      }),
    );
    if (sent._tag === "Failure") {
      yield* outbox.activity(
        session.sessionId,
        thought(`I couldn't pass your message on: ${sent.failure.message}`),
      );
    }
  });

  const revoked = Effect.fn("LinearAgentSessions.revoked")(function* (organizationId: string) {
    yield* store.setInstallStatus(organizationId, "revoked", yield* now);
    const active = yield* store.listSessions({ activeOnly: true, organizationId });
    for (const session of active) {
      yield* store.dropOutbox(session.sessionId);
      yield* setSession(session.sessionId, { state: "ended", pending: [] });
    }
  });

  const permissionChange = Effect.fn("LinearAgentSessions.permissionChange")(function* (
    payload: LinearWebhookPayload,
  ) {
    const organizationId = payload.organizationId;
    if (!organizationId) return;
    const removed = new Set(payload.removedTeamIds ?? []);
    const routes = (yield* store.listRoutes).filter((r) => r.organizationId === organizationId);
    for (const route of routes) {
      if (removed.has(route.teamId)) {
        yield* store.upsertRoute({ ...route, enabled: false, accessRemoved: true });
      }
    }
    const teams = yield* oauth
      .withAccessToken(organizationId, (token) => api.teams(token))
      .pipe(Effect.orElseSucceed(() => null));
    if (teams === null) return;
    const known = new Map(routes.map((route) => [route.teamId, route]));
    for (const team of teams) {
      const route = known.get(team.id);
      if (route === undefined) {
        yield* store.upsertRoute({
          organizationId,
          teamId: team.id,
          teamKey: team.key,
          teamName: team.name,
          enabled: false,
          projectId: null,
          defaultPipelineId: null,
          runtimeMode: null,
          allowedUserIds: null,
          accessRemoved: false,
          mirrorLinkedThreads: true,
        } as LinearAgentTeamRoute);
      } else if (route.accessRemoved && !removed.has(team.id)) {
        yield* store.upsertRoute({ ...route, accessRemoved: false });
      }
    }
    const present = new Set(teams.map((team) => team.id));
    for (const route of routes) {
      if (!present.has(route.teamId) && !route.accessRemoved) {
        yield* store.upsertRoute({ ...route, enabled: false, accessRemoved: true });
      }
    }
  });

  const handle: LinearAgentIngress.LinearAgentEventSink["Service"]["handle"] = (payload) => {
    const run = (() => {
      switch (payload.type) {
        case "AgentSessionEvent":
          return payload.action === "created"
            ? created(payload)
            : payload.action === "prompted"
              ? prompted(payload)
              : Effect.void;
        case "OAuthApp":
          return payload.action === "revoked" && payload.organizationId
            ? revoked(payload.organizationId)
            : Effect.void;
        case "PermissionChange":
          return permissionChange(payload);
        case "AppUserNotification":
          return Effect.logDebug("Linear app user notification", { action: payload.action });
        default:
          return Effect.void;
      }
    })();
    const sessionId = payload.agentSession?.id;
    return (sessionId ? locks.withLock(sessionId, run) : run).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Linear agent event failed", { type: payload.type, cause }),
      ),
    );
  };

  return {
    sink: LinearAgentIngress.LinearAgentEventSink.of({ handle }),
    sessions: LinearAgentSessions.of({
      withSessionLock: locks.withLock,
      revision: Effect.sync(() => revision),
      adoptThread,
      activate,
      mayMirror,
    }),
  };
});

/**
 * Provides the event sink and the sessions service. Needs LinearAgentStore, LinearAgentOutbox,
 * LinearAgentOAuth, LinearAgentApi and LinearAgentHost.
 */
export const layer = Layer.effectContext(
  Effect.map(make, ({ sink, sessions }) =>
    Context.make(LinearAgentIngress.LinearAgentEventSink, sink).pipe(
      Context.add(LinearAgentSessions, sessions),
    ),
  ),
);
