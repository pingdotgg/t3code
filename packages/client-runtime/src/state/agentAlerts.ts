import {
  AuthOrchestrationOperateScope,
  CommandId,
  type EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadProjection,
  RunId,
  RuntimeRequestId,
  sessionGrantsScope,
  ThreadId,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2, subagentUserWait } from "@t3tools/shared/agentAwareness";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { type M, msg } from "gt-i18n";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  resendAfterSocketLoss,
  respondToThreadApproval,
  respondToThreadUserInput,
} from "../operations/commands.ts";
import { request } from "../rpc/client.ts";
import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import { loadEnvironmentSessionState } from "./environmentSessions.ts";
import type { EnvironmentShellState } from "./environmentShells.ts";
import { buildPendingUserInputAnswers } from "./pendingUserInput.ts";
import { createEnvironmentCommand } from "./runtime.ts";
import {
  approvalTextParts,
  derivePendingThreadRequests,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
  requestResponseFailure,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "./threadRequests.ts";
import { pendingSubagentRequestsByThread } from "./threadShell.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

/**
 * What an Android alert shows and offers beyond the relay's push, which names only the thread.
 * The phone reads the rest from the host, so what an agent asks never passes through the relay.
 */

/** What a button does. The alert keeps it and hands it back unchanged when it is pressed. */
export const AgentAlertAnswer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("approval"),
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    decision: Schema.Literals(["accept", "decline"]),
  }),
  Schema.Struct({
    type: Schema.Literal("question"),
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  }),
  Schema.Struct({ type: Schema.Literal("message"), threadId: ThreadId, runId: RunId }),
]);
export type AgentAlertAnswer = typeof AgentAlertAnswer.Type;

export interface AgentAlertButton {
  readonly label: string;
  readonly kind: "approve" | "deny" | "reply";
  readonly answer: AgentAlertAnswer;
  /** Answers offered beside the text field. */
  readonly choices?: ReadonlyArray<string>;
  readonly choicesOnly?: boolean;
}

export interface AgentAlertDetails {
  /** The request or run the alert is about, to tell it from a newer one. */
  readonly subject: string;
  readonly text: string;
  /** Whether `text` leaves nothing out. An approval may only be offered under a whole text. */
  readonly whole: boolean;
  readonly buttons: ReadonlyArray<AgentAlertButton>;
}

export interface AgentAlertContent {
  /** Whether the thread waits for the user. */
  readonly waiting: boolean;
  /** Null when only the app can show what it waits for, or a finished thread has no reply. */
  readonly details: AgentAlertDetails | null;
}

const NOTHING_LEFT: AgentAlertContent = { waiting: false, details: null };
const ONLY_IN_APP: AgentAlertContent = { waiting: true, details: null };

function describeApproval(
  threadId: ThreadId,
  approval: ThreadPendingApproval,
  m: M,
): AgentAlertDetails {
  const { pushHooks } = approval;
  const lines = pushHooks
    ? [
        m(PUSH_HOOKS_APPROVAL_QUESTION),
        ...pushHooksApprovalRows(pushHooks, m).map(
          (row) => `${row.label}: ${row.name ? `${row.name}  ` : ""}${row.code}`,
        ),
      ]
    : [approval.appName, approval.detail];
  const warning = approval.options?.find((option) => option.warning)?.warning;
  const scan = approvalTextParts(
    [...lines, approval.reason, warning].filter((line) => line !== undefined).join("\n"),
  );
  const options = approval.options ?? [
    { decision: "accept" as const, label: m(msg("Approve")) },
    {
      decision: "decline" as const,
      label: m(msg({ context: "verb, rejects the approval request" })`Decline`),
    },
  ];
  return {
    subject: approval.requestId,
    text: scan.parts.map((part) => part.text).join(""),
    // The card tints a character it had to name; an alert can't, so that text is not enough.
    whole:
      (pushHooks !== undefined || approval.detailIsComplete === true) &&
      scan.hiddenLength === 0 &&
      !scan.parts.some((part) => part.named),
    buttons:
      approval.responseCapability !== "live"
        ? []
        : options.flatMap(({ decision, label }): AgentAlertButton[] =>
            decision === "accept" || decision === "decline"
              ? [
                  {
                    label,
                    kind: decision === "accept" ? "approve" : "deny",
                    answer: {
                      type: "approval",
                      threadId,
                      requestId: approval.requestId,
                      decision,
                    },
                  },
                ]
              : [],
          ),
  };
}

function describeQuestion(
  threadId: ThreadId,
  request: ThreadPendingUserInput,
  m: M,
): AgentAlertDetails {
  const { questions } = request;
  const only = questions.length === 1 ? questions[0] : undefined;
  const answerable =
    only !== undefined &&
    request.responseCapability !== "not_resumable" &&
    // Several choices at once need the card.
    (only.allowCustomAnswer !== false || (only.options.length > 0 && !only.multiSelect));
  return {
    subject: request.requestId,
    text: questions
      .flatMap((question) => [
        question.question,
        ...question.options.map((option) => `• ${option.label}`),
      ])
      .join("\n"),
    whole: true,
    buttons: answerable
      ? [
          {
            label: m(msg("Reply")),
            kind: "reply",
            answer: { type: "question", threadId, requestId: request.requestId },
            ...(only.multiSelect || only.options.length === 0
              ? {}
              : { choices: only.options.map((option) => option.label) }),
            ...(only.allowCustomAnswer === false ? { choicesOnly: true } : {}),
          },
        ]
      : [],
  };
}

// An expanded alert shows about this much.
const REPLY_PREVIEW_LENGTH = 600;

/** The start of a reply without the Markdown marks an alert would show as they are. */
function replyPreview(markdown: string): string {
  const text = markdown
    .slice(0, REPLY_PREVIEW_LENGTH * 2)
    .replace(/^\s*(?:```|~~~).*$/gm, "")
    .replace(/^\s{0,3}(?:#{1,6}|>)\s+/gm, "")
    .replace(/^(\s*)[-*+]\s+(?:\[[ xX]\]\s+)?/gm, "$1• ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`+)(.+?)\1/g, "$2")
    .replace(/\n\s*\n/g, "\n")
    .trim();
  if (text.length <= REPLY_PREVIEW_LENGTH) return text;
  return `${text.slice(0, REPLY_PREVIEW_LENGTH).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function finishedRun(projection: OrchestrationV2ThreadProjection) {
  const run = latestExecutedRun(projection.runs);
  return run?.status === "completed" ? run : null;
}

/** The first thing `projection` waits for, else its finished reply. */
export function describeAgentAlert(
  projection: OrchestrationV2ThreadProjection,
  m: M,
): AgentAlertContent {
  const threadId = projection.thread.id;
  const { approvals, userInputs } = derivePendingThreadRequests(projection);
  if (approvals[0]) return { waiting: true, details: describeApproval(threadId, approvals[0], m) };
  if (userInputs[0]) {
    return { waiting: true, details: describeQuestion(threadId, userInputs[0], m) };
  }
  // A secret or a link has a card of its own that an alert can't stand in for.
  if (
    projection.runtimeRequests.some(
      (pending) => pending.status === "pending" && pending.kind !== "auth_refresh",
    )
  ) {
    return ONLY_IN_APP;
  }
  const run = finishedRun(projection);
  const reply = projection.messages.findLast(
    (message) => message.role === "assistant" && message.text.trim() !== "",
  );
  return {
    waiting: false,
    details:
      run === null || reply === undefined
        ? null
        : {
            subject: run.id,
            text: replyPreview(reply.text),
            whole: false,
            buttons: [
              {
                label: m(msg("Reply")),
                kind: "reply",
                answer: { type: "message", threadId, runId: run.id },
              },
            ],
          },
  };
}

/** The host did not answer over the route in use; another attempt may take a different one. */
class AgentAlertUnavailable extends Schema.TaggedError<AgentAlertUnavailable>()(
  "AgentAlertUnavailable",
  { threadId: ThreadId },
) {}

/**
 * The thread as the host has it now, or null when it is gone. Over HTTP: the host counts a
 * subscriber as a viewer and keeps the thread's agent loaded for it.
 */
const readThread = Effect.fn("AgentAlerts.readThread")(
  function* (threadId: ThreadId) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const loader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
    const prepared = yield* SubscriptionRef.changes(supervisor.prepared).pipe(
      Stream.filter(Option.isSome),
      Stream.runHead,
      Effect.map(Option.flatten),
    );
    if (Option.isNone(prepared)) return yield* new AgentAlertUnavailable({ threadId });
    const [result, session] = yield* Effect.all(
      [
        loader.load(prepared.value, threadId),
        Effect.option(loadEnvironmentSessionState(prepared.value)),
      ],
      { concurrency: "unbounded" },
    );
    if (result._tag === "unavailable") return yield* new AgentAlertUnavailable({ threadId });
    return {
      projection: result._tag === "present" ? result.snapshot.projection : null,
      canOperate: Option.exists(session, (state) =>
        sessionGrantsScope(state, AuthOrchestrationOperateScope),
      ),
    };
  },
  // Each attempt can take its own time to fail, so the commands below also have a time limit.
  Effect.retry({ schedule: Schedule.spaced("1 second"), times: 20 }),
);

/** What the thread, or a subagent below it, waits for. */
const describeThread = Effect.fn("AgentAlerts.describeThread")(function* (
  threadId: ThreadId,
  m: M,
) {
  const { environmentId } = (yield* EnvironmentSupervisor.EnvironmentSupervisor).target;
  const { projection, canOperate } = yield* readThread(threadId);
  // The buttons need a permission the text does not.
  const permitted = (content: AgentAlertContent): AgentAlertContent =>
    canOperate || content.details === null
      ? content
      : { ...content, details: { ...content.details, buttons: [] } };
  if (projection === null) return NOTHING_LEFT;
  const own = describeAgentAlert(projection, m);
  if (own.waiting) return permitted(own);
  // An alert about a thread can come from a subagent's request, which only the family names.
  const family = yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, { threadId }).pipe(
    Effect.option,
  );
  if (Option.isNone(family)) return permitted(own);
  for (const child of family.value.threads) {
    if (child.id === threadId || subagentUserWait(child) === null) continue;
    const asked = yield* readThread(child.id);
    const content = asked.projection && describeAgentAlert(asked.projection, m);
    return permitted(content?.waiting ? content : ONLY_IN_APP);
  }
  const shell = family.value.threads.find((thread) => thread.id === threadId);
  const phase =
    shell && projectThreadAwarenessV2({ environmentId, project: { title: "" }, thread: shell });
  return phase?.phase === "waiting_for_input" ? ONLY_IN_APP : permitted(own);
});

export type AgentAlertOutcome =
  | { readonly type: "sent"; readonly next: AgentAlertContent }
  /** The request was answered or replaced before this answer, so nothing was sent. */
  | { readonly type: "stale" }
  | { readonly type: "failed"; readonly message: string };

export interface AgentAlertReply {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly commandId: CommandId;
  readonly messageId: MessageId;
}

// Android can hold a press back until there is a network. An answer that goes out long after it
// was given would surprise whoever gave it.
const ANSWER_MAX_AGE_MS = 2 * 60_000;

function replyAnswers(request: ThreadPendingUserInput, text: string) {
  const question = request.questions[0];
  if (question === undefined) return null;
  const chosen = question.options.find((option) => option.label.trim() === text.trim());
  return buildPendingUserInputAnswers(request.questions, {
    [question.id]: chosen
      ? { selectedOptionValues: [chosen.value ?? chosen.label.trim()] }
      : { customAnswer: text },
  });
}

/**
 * Sends one answer for exactly the request it was given under. It reads the request first, so an
 * old button says so instead of leaving the host to refuse it, and so it can never reach a newer one.
 */
const answerAlert = Effect.fn("AgentAlerts.answer")(function* (input: {
  readonly alertThreadId: ThreadId;
  readonly answer: AgentAlertAnswer;
  readonly text: string;
  readonly commandId: CommandId;
  readonly pressedAt: number;
  readonly sendReply: (reply: AgentAlertReply) => Promise<string | null>;
  readonly m: M;
}) {
  const { answer, commandId, m } = input;
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const { environmentId } = supervisor.target;
  const { threadId } = answer;
  if ((yield* Clock.currentTimeMillis) - input.pressedAt > ANSWER_MAX_AGE_MS) {
    return {
      type: "failed",
      message: m(msg("Not sent. Open the thread to try again.")),
    } satisfies AgentAlertOutcome;
  }
  const { projection } = yield* readThread(threadId);
  const stale: AgentAlertOutcome = { type: "stale" };
  if (projection === null) return stale;
  // The read above needs no socket, so on a cold start it can be ahead of it.
  const connected = SubscriptionRef.changes(supervisor.session).pipe(
    Stream.filter(Option.isSome),
    Stream.runHead,
  );
  if (answer.type === "message") {
    if (describeAgentAlert(projection, m).waiting) return stale;
    if (finishedRun(projection)?.id !== answer.runId) return stale;
    // Without one, the app decides what becomes of the message.
    yield* Effect.timeoutOption(connected, "10 seconds");
    const failure = yield* Effect.promise(() =>
      input.sendReply({
        environmentId,
        threadId,
        text: input.text,
        commandId,
        messageId: MessageId.make(`alert-reply:${commandId}`),
      }),
    );
    const outcome: AgentAlertOutcome =
      failure === null
        ? { type: "sent", next: NOTHING_LEFT }
        : { type: "failed", message: failure };
    return outcome;
  }

  const { approvals, userInputs } = derivePendingThreadRequests(projection);
  let respond;
  if (answer.type === "approval") {
    if (!approvals.some((approval) => approval.requestId === answer.requestId)) return stale;
    respond = respondToThreadApproval({
      threadId,
      commandId,
      requestId: answer.requestId,
      decision: answer.decision,
    });
  } else {
    const question = userInputs.find((pending) => pending.requestId === answer.requestId);
    if (question === undefined) return stale;
    const answers = replyAnswers(question, input.text);
    if (answers === null) {
      return {
        type: "failed",
        message: m(msg("Not sent. Open the thread to try again.")),
      } satisfies AgentAlertOutcome;
    }
    respond = respondToThreadUserInput({
      threadId,
      commandId,
      requestId: answer.requestId,
      answers,
    });
  }
  yield* connected;
  const exit = yield* Effect.exit(resendAfterSocketLoss(respond));
  if (Exit.isSuccess(exit)) {
    // The thread can wait for more than one thing.
    const next = yield* describeThread(input.alertThreadId, m);
    return { type: "sent", next } satisfies AgentAlertOutcome;
  }
  // Another device can answer between the read above and this command.
  const after = yield* readThread(threadId);
  const pending = after.projection?.runtimeRequests.some(
    (candidate) => candidate.id === answer.requestId && candidate.status === "pending",
  );
  if (!pending) return stale;
  return {
    type: "failed",
    message:
      requestResponseFailure(AsyncResult.failure(exit.cause as Cause.Cause<unknown>), m) ??
      m(msg("Not sent. Open the thread to try again.")),
  } satisfies AgentAlertOutcome;
});

export function createAgentAlertCommands<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | ThreadSnapshotLoader.ThreadSnapshotLoader
    | SecureRandom.SecureRandom
    | R,
    E
  >,
) {
  return {
    describe: createEnvironmentCommand(runtime, {
      label: "environment-data:agent-alerts:describe",
      execute: (input: { readonly threadId: ThreadId; readonly m: M }) =>
        describeThread(input.threadId, input.m).pipe(Effect.timeout("20 seconds")),
    }),
    answer: createEnvironmentCommand(runtime, {
      label: "environment-data:agent-alerts:answer",
      execute: (input: Parameters<typeof answerAlert>[0]) =>
        answerAlert(input).pipe(
          Effect.timeoutOrElse({
            duration: "25 seconds",
            orElse: () =>
              Effect.succeed<AgentAlertOutcome>({
                type: "failed",
                message: input.m(
                  msg("The host did not confirm this in time. Open the thread to check."),
                ),
              }),
          }),
        ),
    }),
  };
}

/**
 * Tells the device which threads wait for the user, for each environment whose thread list is live,
 * so an alert goes away once its request is answered here or on another device. A wait with no
 * request of the thread's own, such as a subagent's, is reported as "".
 */
export function startAgentAlertSync(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly sync: (environmentId: EnvironmentId, waits: Record<string, string>) => void;
}): () => void {
  const waitsAtom = Atom.make((get) => {
    const waits = new Map<EnvironmentId, Record<string, string>>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      // Status and rows from one value: the app's own thread lists follow it a moment later.
      const { status, snapshot } = get(input.shellStateAtom(environmentId));
      if (status !== "live" || Option.isNone(snapshot)) continue;
      const { threads } = snapshot.value;
      const subagentRequests = pendingSubagentRequestsByThread(threads);
      const found: Record<string, string> = {};
      for (const thread of threads) {
        const pending = thread.pendingRuntimeRequest;
        const own = pending !== null && pending.kind !== "auth_refresh";
        if (
          own ||
          subagentRequests.has(thread.id) ||
          backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])
        ) {
          found[JSON.stringify([environmentId, thread.id])] = own ? pending.id : "";
        }
      }
      waits.set(environmentId, found);
    }
    return waits;
  });
  const synced = new Map<EnvironmentId, string>();
  return input.registry.subscribe(
    waitsAtom,
    (waits) => {
      for (const environmentId of synced.keys()) {
        if (!waits.has(environmentId)) synced.delete(environmentId);
      }
      for (const [environmentId, threads] of waits) {
        const encoded = JSON.stringify(threads);
        if (synced.get(environmentId) === encoded) continue;
        synced.set(environmentId, encoded);
        input.sync(environmentId, threads);
      }
    },
    { immediate: true },
  );
}
