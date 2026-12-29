import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * What sent the prompt that started a run: a scheduled task, a person, or anything else T3 Code
 * or an agent sends on its own. `undefined` when the run or its prompt cannot be read, so each
 * caller decides which way that fails.
 */
export const runPromptOrigin = Effect.fn("runOrigin.runPromptOrigin")(
  function* (threadId: ThreadId, runId: RunId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const run = runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return undefined;
    const prompt = (yield* threads.getMessagesById(threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    if (prompt === undefined) return undefined;
    if (prompt.scheduledTaskId !== undefined) return "scheduled" as const;
    return prompt.createdBy === "user" &&
      prompt.notification === undefined &&
      prompt.delegatedCompletion === undefined
      ? ("person" as const)
      : ("automatic" as const);
  },
  Effect.orElseSucceed(() => undefined),
);

// Longer than any real chain of agents; past it the turn counts as nobody's.
const MAX_HOPS = 16;

type Author =
  | { readonly kind: "person" }
  | { readonly kind: "unattended" }
  /** T3 Code's own prompt, such as a notification: it carries on what the thread was doing. */
  | { readonly kind: "continuation" }
  | { readonly kind: "agent"; readonly threadId: ThreadId };

const agentAuthor = ({ threadId, environmentId }: OrchestrationV2ThreadReference): Author =>
  environmentId === undefined ? { kind: "agent", threadId } : { kind: "unattended" };

const authorOf = (
  message: OrchestrationV2ConversationMessage,
  answeredBy: ReadonlyMap<string, OrchestrationV2ThreadReference>,
): Author => {
  if (message.scheduledTaskId !== undefined || message.linkedSender !== undefined) {
    return { kind: "unattended" };
  }
  if (message.senderThreadId !== undefined) {
    return { kind: "agent", threadId: message.senderThreadId };
  }
  if (message.notification !== undefined || message.delegatedCompletion !== undefined) {
    return { kind: "continuation" };
  }
  if (message.createdBy === "user") {
    // An agent's answer to a question without a waiting call is sent in the user's name.
    const requestId = /^async-answer:(.+)$/s.exec(message.id)?.[1];
    if (requestId === undefined || message.creationSource !== "server") return { kind: "person" };
    const answerer = answeredBy.get(requestId);
    return answerer === undefined ? { kind: "unattended" } : agentAuthor(answerer);
  }
  // Without a thread to name, it came from an MCP client outside T3 Code.
  return message.creationSource === "mcp" ? { kind: "unattended" } : { kind: "continuation" };
};

/** Which of a thread's runs to look at, and as of when if not now. */
interface RunQuestion {
  readonly threadId: ThreadId;
  readonly pick: (runs: ReadonlyArray<OrchestrationV2Run>) => OrchestrationV2Run | undefined;
  readonly runIds?: ReadonlyArray<RunId>;
  readonly at?: DateTime.Utc | undefined;
  readonly hops: number;
}

const latestOf = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
    undefined,
  );

/** The run an agent was in when it wrote something. */
const runningAt = (at: DateTime.Utc) => (runs: ReadonlyArray<OrchestrationV2Run>) =>
  latestOf(
    runs.filter((run) => run.startedAt !== null && DateTime.isLessThanOrEqualTo(run.startedAt, at)),
  );

/** `undefined` when the thread has no such run. */
const askWhetherPersons = Effect.fn("runOrigin.askWhetherPersons")(function* ({
  threadId,
  pick,
  runIds,
  at,
  hops,
}: RunQuestion): Effect.fn.Return<
  boolean | undefined,
  Orchestrator.OrchestratorV2Error,
  ThreadManagementService.ThreadManagementService
> {
  if (hops > MAX_HOPS) return false;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId);
  if (
    shell === null ||
    shell.workflowRun !== undefined ||
    (shell.linkOrigin !== undefined && shell.linkOrigin.adopted !== true)
  ) {
    return false;
  }
  const { runs } = yield* threads.getThreadRecords(
    threadId,
    ["runs"],
    runIds === undefined ? {} : { runIds },
  );
  const run = pick(runs);
  if (run === undefined) return undefined;
  const { messages, turnItems } = yield* threads.getThreadRecords(
    threadId,
    ["messages", "turnItems"],
    {
      messageRunIds: [run.id],
      messageRoles: ["user"],
      turnItemTypes: ["user_input_request"],
    },
  );
  const answers = turnItems.flatMap((item) =>
    item.type === "user_input_request" && item.answeredBy !== undefined
      ? [{ ...item, answeredBy: item.answeredBy }]
      : [],
  );
  const answeredBy = new Map(
    answers.map((answer): [string, OrchestrationV2ThreadReference] => [
      answer.requestId,
      answer.answeredBy,
    ]),
  );
  const said = [
    ...messages.map((message) => ({
      author: authorOf(message, answeredBy),
      at: message.createdAt,
      // A message still in the queue can be added to or rewritten.
      until: message.updatedAt,
    })),
    ...answers.flatMap(({ runId, completedAt, answeredBy: answerer }) =>
      runId === run.id && completedAt !== null
        ? [{ author: agentAuthor(answerer), at: completedAt, until: completedAt }]
        : [],
    ),
  ].filter((entry) => at === undefined || DateTime.isLessThanOrEqualTo(entry.at, at));

  const personAt = Math.max(
    ...said.flatMap((entry) =>
      entry.author.kind === "person" ? [entry.at.epochMilliseconds] : [],
    ),
  );
  let answered = personAt > -Infinity;
  for (const { author, at: from, until } of said) {
    if (author.kind === "person" || author.kind === "continuation") continue;
    if (until.epochMilliseconds < personAt) continue;
    if (author.kind === "unattended") return false;
    const ask = (when: DateTime.Utc) =>
      askWhetherPersons({
        threadId: author.threadId,
        pick: runningAt(when),
        at: when,
        hops: hops + 1,
      });
    if ((yield* ask(until)) !== true) return false;
    if (!DateTime.Equivalence(from, until) && (yield* ask(from)) === false) return false;
    answered = true;
  }
  if (answered) return true;

  const prompt = messages.find((message) => message.id === run.userMessageId);
  if (prompt === undefined) return false;
  const continuedId =
    run.restartContinuationOfRunId ??
    run.manualContinuationOfRunId ??
    run.usageLimitContinuationOfRunId ??
    prompt.delegatedCompletion?.parentRunId ??
    prompt.notification?.sourceRunId;
  return yield* askWhetherPersons({
    threadId,
    pick: (all) => {
      const earlier = all.filter((other) => other.ordinal < run.ordinal);
      return earlier.find((other) => other.id === continuedId) ?? latestOf(earlier);
    },
    at,
    hops: hops + 1,
  });
});

/**
 * Whether a person is behind a run: theirs is the last word in it, or that of an agent whose own
 * run has a person behind it, through however many threads. A scheduled task, a workflow, a linked
 * environment and an outside MCP client are no person's turn, and nor is what their agents start
 * or steer in other threads. False when that cannot be read.
 */
export const hasPersonBehind = Effect.fn("runOrigin.hasPersonBehind")(
  function* (threadId: ThreadId, runId: RunId) {
    const personal = yield* askWhetherPersons({
      threadId,
      pick: (runs) => runs.find((run) => run.id === runId),
      runIds: [runId],
      hops: 0,
    });
    return personal === true;
  },
  Effect.orElseSucceed(() => false),
);
