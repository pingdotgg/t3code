import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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

// An ordinary turn takes three. Past this many the turn counts as nobody's, which keeps a check
// that runs on every preview call from reading its way through a whole history.
const MAX_READS = 200;

class TooManyReads extends Schema.TaggedError<TooManyReads>()("TooManyReads", {}) {}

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
  // An agent's answer to a question says who gave it only on the question. Without a waiting call
  // the answer is even sent in the user's name.
  const requestId =
    message.creationSource === "server" || message.creationSource === "mcp"
      ? /^async-answer:(.+)$/s.exec(message.id)?.[1]
      : undefined;
  const answerer = requestId === undefined ? undefined : answeredBy.get(requestId);
  if (answerer !== undefined) return agentAuthor(answerer);
  if (message.createdBy === "user" && message.creationSource !== "mcp") {
    return requestId === undefined ? { kind: "person" } : { kind: "unattended" };
  }
  // Without a thread to name, an MCP client outside T3 Code sent it, or rewrote the user's.
  return message.creationSource === "mcp" ? { kind: "unattended" } : { kind: "continuation" };
};

const latestOf = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
    undefined,
  );

/** What was said in a run, by whom. `until` is later where a queued message was rewritten. */
interface Said {
  readonly author: Author;
  readonly at: DateTime.Utc;
  readonly until: DateTime.Utc;
}

/**
 * Whether a person is behind a run: theirs is the last word in it, or that of an agent whose own
 * run has a person behind it, through however many threads. A scheduled task, a workflow, a linked
 * environment and an outside MCP client are no person's turn, and nor is what their agents start
 * or steer in other threads. False when that cannot be read.
 */
export const hasPersonBehind = Effect.fn("runOrigin.hasPersonBehind")(
  function* (threadId: ThreadId, runId: RunId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    let reads = 0;
    /** Reads each thing once in this check, however many messages lead to it. */
    const readOnce = <K, A>(
      load: (key: K) => Effect.Effect<A, Orchestrator.OrchestratorV2Error>,
      idOf: (key: K) => string = String,
    ) => {
      const loaded = new Map<string, A>();
      return Effect.fnUntraced(function* (key: K) {
        const known = loaded.get(idOf(key));
        if (known !== undefined) return known;
        reads += 1;
        if (reads > MAX_READS) return yield* new TooManyReads();
        const value = yield* load(key);
        loaded.set(idOf(key), value);
        return value;
      });
    };

    const isAttended = readOnce((id: ThreadId) =>
      Effect.map(
        threads.getThreadShell(id),
        (shell) =>
          shell !== null &&
          shell.workflowRun === undefined &&
          (shell.linkOrigin === undefined || shell.linkOrigin.adopted === true),
      ),
    );
    const runsOf = readOnce((id: ThreadId) =>
      Effect.map(threads.getThreadRecords(id, ["runs"]), ({ runs }) => runs),
    );
    const saidIn = readOnce(
      (run: OrchestrationV2Run) =>
        Effect.map(
          threads.getThreadRecords(run.threadId, ["messages", "turnItems"], {
            messageRunIds: [run.id],
            messageRoles: ["user"],
            turnItemTypes: ["user_input_request"],
          }),
          ({ messages, turnItems }) => {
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
            const said: ReadonlyArray<Said> = [
              ...messages.map((message) => ({
                author: authorOf(message, answeredBy),
                at: message.createdAt,
                until: message.updatedAt,
              })),
              ...answers.flatMap((answer) =>
                answer.runId === run.id && answer.completedAt !== null
                  ? [
                      {
                        author: agentAuthor(answer.answeredBy),
                        at: answer.completedAt,
                        until: answer.completedAt,
                      },
                    ]
                  : [],
              ),
            ];
            return { said, prompt: messages.find((message) => message.id === run.userMessageId) };
          },
        ),
      (run) => run.id,
    );

    // By run and moment, since what a run was doing for changes as it is written to. False while
    // being worked out, so messages that lead back to themselves have no person behind them.
    const verdicts = new Map<string, boolean>();
    const isPersons = Effect.fnUntraced(function* (
      run: OrchestrationV2Run,
      at: DateTime.Utc | undefined,
    ): Effect.fn.Return<boolean, Orchestrator.OrchestratorV2Error | TooManyReads> {
      const key = `${at?.epochMilliseconds ?? "now"} ${run.id}`;
      const known = verdicts.get(key);
      if (known !== undefined) return known;
      verdicts.set(key, false);
      const verdict = yield* judge(run, at);
      verdicts.set(key, verdict);
      return verdict;
    });

    /** Asks about the run an agent was in at some moment; `undefined` when it was in none. */
    const wasPersons = Effect.fnUntraced(function* (id: ThreadId, at: DateTime.Utc) {
      if (!(yield* isAttended(id))) return false;
      const run = latestOf(
        (yield* runsOf(id)).filter(
          ({ startedAt }) => startedAt !== null && DateTime.isLessThanOrEqualTo(startedAt, at),
        ),
      );
      return run === undefined ? undefined : yield* isPersons(run, at);
    });

    const judge = Effect.fnUntraced(function* (
      run: OrchestrationV2Run,
      at: DateTime.Utc | undefined,
    ): Effect.fn.Return<boolean, Orchestrator.OrchestratorV2Error | TooManyReads> {
      const { said, prompt } = yield* saidIn(run);
      const heard = said.filter(
        (entry) => at === undefined || DateTime.isLessThanOrEqualTo(entry.at, at),
      );
      const personAt = Math.max(
        ...heard.flatMap((entry) =>
          entry.author.kind === "person" ? [entry.at.epochMilliseconds] : [],
        ),
      );
      const since = heard.filter(({ until }) => until.epochMilliseconds >= personAt);
      if (since.some(({ author }) => author.kind === "unattended")) return false;
      let answered = personAt > -Infinity;
      for (const { author, at: from, until } of since) {
        if (author.kind !== "agent") continue;
        if ((yield* wasPersons(author.threadId, until)) !== true) return false;
        if (
          !DateTime.Equivalence(from, until) &&
          (yield* wasPersons(author.threadId, from)) === false
        ) {
          return false;
        }
        answered = true;
      }
      if (answered) return true;

      if (prompt === undefined) return false;
      const continuedId =
        run.restartContinuationOfRunId ??
        run.manualContinuationOfRunId ??
        run.usageLimitContinuationOfRunId ??
        prompt.delegatedCompletion?.parentRunId ??
        prompt.notification?.sourceRunId;
      const earlier = (yield* runsOf(run.threadId)).filter((other) => other.ordinal < run.ordinal);
      const continued = earlier.find((other) => other.id === continuedId) ?? latestOf(earlier);
      return continued === undefined ? false : yield* isPersons(continued, at);
    });

    if (!(yield* isAttended(threadId))) return false;
    reads += 1;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const run = runs.find((candidate) => candidate.id === runId);
    return run === undefined ? false : yield* isPersons(run, undefined);
  },
  Effect.orElseSucceed(() => false),
);
