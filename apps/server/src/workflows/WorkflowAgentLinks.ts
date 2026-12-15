// Agent steps in a linked environment: the same three operations, as that environment's T3 tools.
import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts";
import {
  fileBasename,
  isWindowsDrivePath,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Schema from "effect/Schema";

import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import {
  type AgentResult,
  type AgentTurn,
  isProjectPath,
  launchOnContinue,
  WorkflowAgentError,
  type WorkflowAgents,
} from "./WorkflowAgents.ts";

// A run acts for whoever owns this environment, not for an agent with modes of its own, so the
// only ceiling on what it starts there is the access the link was paired with.
const LIMITS = { runtimeMode: "full-access", interactionMode: "default" } as const;

// T3 Connect's edge drops a request that is idle for about 100 s, and t3_thread_wait caps at 45 s.
const WAIT_PIECE = Duration.seconds(45);
const DETAIL_MS = 2_000;
const MAX_REASON_CHARS = 500;
const MAX_LAST_SAID_CHARS = 300;
const MAX_LAST_SAID_LINES = 3;

function lastReplyLines(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-MAX_LAST_SAID_LINES)
    .join("\n");
  return lines.slice(-MAX_LAST_SAID_CHARS);
}

function formatEndedDetail(
  status: string,
  reason: string | undefined,
  lastReply: string | undefined,
): string {
  const boundedReason = reason?.trim().slice(0, MAX_REASON_CHARS);
  const said = lastReply ? lastReplyLines(lastReply) : "";
  const base = boundedReason ? `${status}: ${boundedReason}` : status;
  return said.length > 0 ? `${base} (last said: ${said})` : base;
}

/** The link is gone or the thread is: asking again cannot help. */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found" ||
  error.code === "invalid_request";

// The other machine asleep or a dropped route is worth a few more tries before the run pauses.
const retried = {
  schedule: Schedule.exponential("2 seconds"),
  times: 5,
  while: (error: OrchestratorMcpFailure) => !isFinal(error),
};

type Service = WorkflowAgents["Service"];

export const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;

  const callPeer = <S extends Schema.Decoder<unknown>>(
    environment: string,
    tool: string,
    success: S,
    args: Record<string, unknown>,
  ) =>
    peers.call({
      environmentId: environment as EnvironmentId,
      tool,
      arguments: args,
      limits: LIMITS,
      success,
    });

  const refused = (environment: string, tool: string, error: OrchestratorMcpFailure) =>
    `Environment ${environment} refused ${tool}: ${error.message}`;

  const call = <S extends Schema.Decoder<unknown>>(
    environment: string,
    tool: string,
    success: S,
    args: Record<string, unknown>,
  ) =>
    callPeer(environment, tool, success, args).pipe(
      Effect.retry(retried),
      Effect.mapError(
        (error) => new WorkflowAgentError({ reason: refused(environment, tool, error) }),
      ),
    );

  const listed = Effect.fn("WorkflowAgentLinks.listed")(function* (
    environment: string,
    path: string,
  ) {
    const target = normalizeProjectPathForComparison(path);
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: typeof ProjectToolkit.tools.t3_project_list.successSchema.Type = yield* call(
        environment,
        "t3_project_list",
        ProjectToolkit.tools.t3_project_list.successSchema,
        { cursor, limit: 100 },
      );
      const found = page.projects.find(
        (project) => normalizeProjectPathForComparison(project.workspaceRoot) === target,
      );
      if (found !== undefined) return found.id;
      cursor = page.nextCursor;
    }
    return undefined;
  });

  /**
   * The project at a folder there. A machine made for one run has the folder and no project yet,
   * so a folder that is not one is registered. Two steps may do that at once; the one that is
   * refused finds the other's.
   */
  const projectAt = Effect.fn("WorkflowAgentLinks.projectAt")(function* (
    environment: string,
    path: string,
  ) {
    const known = yield* listed(environment, path);
    if (known !== undefined) return known;
    const title = isWindowsDrivePath(path)
      ? fileBasename(path)
      : (path.split("/").findLast((part) => part.length > 0) ?? path);
    const created = yield* call(
      environment,
      "t3_project_create",
      ProjectToolkit.tools.t3_project_create.successSchema,
      { title, workspaceRoot: path },
    ).pipe(Effect.result);
    if (Result.isSuccess(created)) return created.success.id;
    return (yield* listed(environment, path)) ?? (yield* created.failure);
  });

  /** An item's text with the parts a read cut off. */
  const wholeText = Effect.fn("WorkflowAgentLinks.wholeText")(function* (
    threadId: string,
    item: OrchestratorMcpThreadReadResult["items"][number],
    environment: string,
  ) {
    let text = item.text ?? "";
    let textOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* call(environment, "t3_thread_read", OrchestratorMcpThreadReadResult, {
        threadId,
        itemId: item.itemId,
        textOffset,
        maxCharsPerItem: 50_000,
        runLimit: 1,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return text;
  });

  /** The whole text of the run's last assistant message. */
  const reply = Effect.fn("WorkflowAgentLinks.reply")(function* (
    turn: AgentTurn,
    environment: string,
  ) {
    let last: OrchestratorMcpThreadReadResult["items"][number] | undefined;
    let cursor: { beforePosition?: number; afterPosition?: number } = {};
    while (true) {
      const read = yield* call(environment, "t3_thread_read", OrchestratorMcpThreadReadResult, {
        threadId: turn.threadId,
        view: "messages",
        limit: 100,
        ...cursor,
      });
      last =
        read.items.findLast(
          (item) => item.type === "assistant_message" && item.runId === turn.turnId,
        ) ?? last;
      const { earlierPosition, nextPosition, hasMore } = read;
      // Backward pages are chronological too, and hasMore points toward newer items.
      if (cursor.afterPosition === undefined && earlierPosition != null) {
        if (last !== undefined || earlierPosition >= (cursor.beforePosition ?? Infinity)) break;
        cursor = { beforePosition: earlierPosition };
        continue;
      }
      if (
        cursor.beforePosition !== undefined ||
        !hasMore ||
        nextPosition === null ||
        nextPosition <= (cursor.afterPosition ?? -1)
      )
        break;
      cursor = { afterPosition: nextPosition };
    }
    return last === undefined ? "" : yield* wholeText(turn.threadId, last, environment);
  });

  const start = Effect.fn("WorkflowAgentLinks.start")(function* (
    input: Parameters<Service["start"]>[0],
    environment: string,
    requestId: string,
    here: EnvironmentId,
  ) {
    if (links.disabled !== undefined) {
      return yield* new WorkflowAgentError({ reason: links.disabled });
    }
    const outputSchema =
      input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema };
    if (input.thread !== undefined) {
      if (input.launch !== undefined) return yield* launchOnContinue;
      const sent = yield* call(environment, "t3_thread_send", OrchestratorMcpThreadSendResult, {
        threadId: input.thread,
        message: input.prompt,
        mode: "queue",
        ...outputSchema,
        clientRequestId: requestId,
      });
      return { threadId: sent.threadId, turnId: sent.runId, environment };
    }
    if (input.project === undefined) {
      return yield* new WorkflowAgentError({
        reason: "An agent step needs a `project` to start in, or a `thread` to continue.",
      });
    }
    const projectId = isProjectPath(input.project)
      ? yield* projectAt(environment, input.project)
      : input.project;
    const launched = yield* call(
      environment,
      "t3_thread_launch",
      ProjectToolkit.tools.t3_thread_launch.successSchema,
      {
        projectId,
        title: input.title,
        ...(input.model === undefined ? {} : { modelSelection: input.model }),
        ...(input.launch?.runtimeMode === undefined
          ? {}
          : { runtimeMode: input.launch.runtimeMode }),
        ...(input.launch?.interactionMode === undefined
          ? {}
          : { interactionMode: input.launch.interactionMode }),
        ...(input.launch?.workspace === undefined
          ? {}
          : { workspaceStrategy: input.launch.workspace }),
        message: input.prompt,
        ...outputSchema,
        clientRequestId: requestId,
        // The thread there says which run it is a step of, and where that run lives.
        workflowRun: { environmentId: here, ...input.origin },
      },
    );
    if (launched.runId === null) {
      return yield* new WorkflowAgentError({
        reason: `Thread ${launched.threadId} in ${environment} started without a turn for its first message.`,
      });
    }
    return { threadId: launched.threadId, turnId: launched.runId, environment };
  });

  const endedDetail = Effect.fn("WorkflowAgentLinks.endedDetail")(function* (
    threadId: string,
    turnId: string,
    status: string,
    environment: string,
  ) {
    const read = yield* call(environment, "t3_thread_read", OrchestratorMcpThreadReadResult, {
      threadId,
      view: "activity",
      limit: 100,
      runLimit: 1,
      maxCharsPerItem: 2_000,
    });
    const itemOf = (types: ReadonlyArray<string>) =>
      read.items.findLast(
        (item) =>
          item.runId === turnId && types.includes(item.type) && (item.text ?? "").trim() !== "",
      );
    const errorText = itemOf(["error"])?.text ?? undefined;
    const interruptText =
      itemOf(["run_interrupt_result", "run_interrupt_request"])?.text ?? undefined;
    const reason =
      status === "failed" ? (errorText ?? interruptText) : (interruptText ?? errorText);
    const said = itemOf(["assistant_message"]);
    // The last lines are at the end of a reply the read cut off.
    const lastReply =
      said === undefined ? undefined : yield* wholeText(threadId, said, environment);
    return formatEndedDetail(status, reason, lastReply);
  });

  const result = Effect.fn("WorkflowAgentLinks.result")(function* (
    turn: AgentTurn,
    environment: string,
    options?: Parameters<Service["result"]>[1],
  ): Effect.fn.Return<AgentResult, WorkflowAgentError> {
    const ended = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);
    /** The result a later turn submits, or nothing once the thread has been quiet. */
    const owed = Effect.fn("WorkflowAgentLinks.owed")(function* (
      turnId: string,
      quiet: Duration.Duration,
    ) {
      let left = Duration.toMillis(quiet);
      // The newest turn already seen to end without the result, so quiet is not restarted by it.
      let counted = turnId;
      while (true) {
        const piece = Math.min(left, Duration.toMillis(WAIT_PIECE));
        const waited = yield* call(environment, "t3_thread_wait", OrchestratorMcpThreadWaitResult, {
          threadId: turn.threadId,
          runId: turnId,
          untilOutput: true,
          timeoutMs: piece,
        });
        if (waited.output !== undefined) return Option.some(waited.output);
        // An environment that does not know `untilOutput` answers at once: nothing to wait on.
        if (!waited.timedOut) return Option.none<Schema.Json>();
        left -= piece;
        if (left > 0) continue;
        const read = yield* call(environment, "t3_thread_read", OrchestratorMcpThreadReadResult, {
          threadId: turn.threadId,
          limit: 1,
          runLimit: 1,
        });
        const latest = read.recentRuns[0];
        if (latest === undefined || latest.runId === counted) return Option.none<Schema.Json>();
        // Quiet is counted from the thread's last turn: one under way, or one not yet counted.
        if (ended.has(latest.status)) counted = latest.runId;
        left = Duration.toMillis(quiet);
      }
    });
    while (true) {
      const waited = yield* call(environment, "t3_thread_wait", OrchestratorMcpThreadWaitResult, {
        threadId: turn.threadId,
        runId: turn.turnId,
        timeoutMs: Duration.toMillis(WAIT_PIECE),
      });
      if (waited.timedOut) continue;
      // The wait follows restart continuations, so the run it names may be a later one.
      const turnId = waited.runId ?? turn.turnId;
      const read = yield* call(environment, "t3_thread_read", OrchestratorMcpThreadReadResult, {
        threadId: turn.threadId,
        limit: 1,
        runLimit: 50,
      });
      // The read lists only the newest runs; an older turn's status is the one the wait gave.
      const status = read.recentRuns.find((run) => run.runId === turnId)?.status ?? waited.status;
      if (status === "completed") {
        const output =
          waited.output !== undefined || options?.quiet === undefined
            ? Option.fromUndefinedOr(waited.output)
            : yield* owed(turnId, options.quiet);
        return {
          ending: "completed",
          detail: "",
          reply: yield* reply({ ...turn, turnId }, environment),
          ...(Option.isNone(output) ? {} : { output: output.value }),
        };
      }
      if (
        status === "failed" ||
        status === "interrupted" ||
        status === "cancelled" ||
        status === "rolled_back"
      ) {
        // The reason is a hint: reading it must not hold the failure past the caller's deadline,
        // which would turn it into a timeout and skip the step's second attempt. Half of what is
        // left keeps the read clear of that deadline.
        const left = (options?.deadline ?? Infinity) - (yield* Clock.currentTimeMillis);
        const budget = Math.max(0, Math.min(DETAIL_MS, left / 2));
        const detail = yield* endedDetail(turn.threadId, turnId, status, environment).pipe(
          Effect.timeoutOption(Duration.millis(budget)),
          Effect.map(Option.getOrElse(() => status)),
          Effect.orElseSucceed(() => status),
        );
        return { ending: status === "failed" ? "failed" : "stopped", detail, reply: "" };
      }
      // The wait answered for a turn that has not ended. Asking again at once would spin.
      yield* Effect.sleep("5 seconds");
    }
  });

  const interrupt = (
    threadId: string,
    environment: string,
    runId?: string,
    options?: Parameters<Service["interrupt"]>[1],
  ) => {
    const tool = "t3_thread_interrupt";
    const request = callPeer(environment, tool, OrchestratorMcpThreadInterruptResult, {
      threadId,
      ...(runId === undefined ? {} : { runId }),
      reason: "Its workflow run was cancelled",
    });
    return (options?.once ? request : request.pipe(Effect.retry(retried))).pipe(
      Effect.map((stopped): "stopped" | "ended" =>
        stopped.status === "interrupt_requested" ? "stopped" : "ended",
      ),
      Effect.catch((error) =>
        error.code === "thread_not_found" || error.code === "run_not_found"
          ? Effect.succeed("ended" as const)
          : Effect.fail(
              new WorkflowAgentError({
                reason: refused(environment, tool, error),
                final: isFinal(error),
              }),
            ),
      ),
    );
  };

  return { start, result, interrupt };
});
