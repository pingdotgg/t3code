import {
  CommandId,
  isCompactionCommandMessage,
  isListedThreadLineage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { ProcessRunner } from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import { announcedWork } from "./announcedWork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const PUSH_MESSAGE_PREFIX = "message:turn-end-check:";
// Hooks may keep a session working on purpose; this bounds how long they can hold it.
const MAX_CONSECUTIVE_PUSHES = 3;
const HOOKS_ENV = "T3CODE_TURN_END_HOOKS";

/** How many pushes in a row led to this run: 0 when the user or anything else started it. */
export function pushDepth(userMessageId: string | undefined): number {
  if (userMessageId === undefined || !userMessageId.startsWith(PUSH_MESSAGE_PREFIX)) return 0;
  const depth = Number(userMessageId.slice(PUSH_MESSAGE_PREFIX.length).split(":")[0]);
  return Number.isInteger(depth) && depth > 0 ? depth : MAX_CONSECUTIVE_PUSHES;
}

/**
 * A hook's name and version from its command path: a Nix store path gives the hash's first 8
 * characters as the version, so two builds of one hook count apart.
 */
export function hookLabel(command: string): string {
  const base =
    command
      .split("/")
      .filter((part) => part !== "")
      .at(-1) ?? command;
  const store = /^([0-9a-z]{32})-(.+)$/.exec(base);
  const name = (store?.[2] ?? base).replace(/^t3-turn-end-/, "").replace(/[^A-Za-z0-9._-]/g, "_");
  return store === null ? name : `${name}@${store[1]!.slice(0, 8)}`;
}

/** A push message's depth and the checks that wrote it, or null for any other message. */
export function turnCheckOf(
  messageId: string | undefined,
): { readonly depth: number; readonly checks: ReadonlyArray<string> } | null {
  if (messageId === undefined || !messageId.startsWith(PUSH_MESSAGE_PREFIX)) return null;
  const [depth, checks] = messageId.slice(PUSH_MESSAGE_PREFIX.length).split(":");
  // Older pushes carried no check list; their second part is the thread id.
  return {
    depth: Number(depth),
    checks: checks?.startsWith("c=") === true ? checks.slice(2).split("+") : [],
  };
}

/** The run's commands and file edits in order, as a Stop hook reads them for any provider. */
type HookToolCall =
  | { readonly type: "command_execution"; readonly command: string }
  | {
      readonly type: "file_change";
      readonly file: string;
      readonly added: string;
      readonly removed: string;
    }
  | {
      readonly type: "mcp_tool_call";
      readonly server: string;
      readonly tool: string;
      readonly input: string;
    };

// Hooks read calls the way `t3 export turns` clips them.
const HOOK_INPUT_LIMIT = 20_000;
// Bounds a hook's stdin however many edits a turn makes.
const HOOK_INPUT_TOTAL_LIMIT = 200_000;

/** Server and tool of an MCP tool name in any provider's form: `mcp__s__t`, `mcp.s.t` or `s.t`. */
export function mcpToolOf(name: string): { server: string; tool: string } | null {
  const claude = /^mcp__(.+?)__(.+)$/.exec(name);
  if (claude) return { server: claude[1]!, tool: claude[2]! };
  const dotted = /^(?:mcp\.)?([^.\s]+)\.([^.\s]+)$/.exec(name);
  return dotted ? { server: dotted[1]!, tool: dotted[2]! } : null;
}

const inputText = (value: unknown) =>
  (typeof value === "string" ? value : (JSON.stringify(value) ?? "")).slice(0, HOOK_INPUT_LIMIT);

// Diff lines of one side. Only lines before a file's first hunk are headers, so a removed
// `-- comment` or an added `++i` inside a hunk is content.
const diffSide = (diff: string | undefined, sign: "+" | "-") => {
  const lines: Array<string> = [];
  let inHunk = false;
  for (const line of (diff ?? "").split("\n")) {
    if (line.startsWith("diff ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith(sign)) lines.push(line.slice(1));
  }
  return lines.join("\n");
};

/** The run's assistant texts within the hook input limit, the newest kept whole first. */
export function assistantTextsOf(texts: ReadonlyArray<string>): Array<string> {
  const kept: Array<string> = [];
  let room = HOOK_INPUT_LIMIT;
  for (const text of texts.toReversed()) {
    if (room <= 0) break;
    kept.unshift(text.length > room ? text.slice(text.length - room) : text);
    room -= text.length;
  }
  return kept;
}

/** The newest tool calls that fit in `room` characters of hook input, and how many did not. */
export function toolCallsWithin(
  calls: ReadonlyArray<HookToolCall>,
  room: number,
): { kept: Array<HookToolCall>; omitted: number } {
  const kept: Array<HookToolCall> = [];
  for (const call of calls.toReversed()) {
    room -= JSON.stringify(call).length;
    if (room < 0) break;
    kept.unshift(call);
  }
  return { kept, omitted: calls.length - kept.length };
}

export function toolCallsOf(items: ReadonlyArray<OrchestrationV2TurnItem>): Array<HookToolCall> {
  return items.flatMap((item): Array<HookToolCall> => {
    if (item.type === "command_execution") return [{ type: item.type, command: item.input }];
    if (item.type === "file_change") {
      return [
        {
          type: item.type,
          file: item.fileName,
          added: (item.newStr ?? diffSide(item.diffStr, "+")).slice(0, HOOK_INPUT_LIMIT),
          removed: (item.oldStr ?? diffSide(item.diffStr, "-")).slice(0, HOOK_INPUT_LIMIT),
        },
      ];
    }
    if (item.type === "dynamic_tool" && item.toolName !== null) {
      const mcp = mcpToolOf(item.toolName);
      if (mcp) return [{ type: "mcp_tool_call", ...mcp, input: inputText(item.input) }];
    }
    return [];
  });
}

/** A Stop hook's refusal from its stdout, in Claude Code's format, or null when it lets the turn end. */
export function hookRefusal(stdout: string): string | null {
  const text = stdout.trim();
  if (text === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { decision, reason } = parsed as { decision?: unknown; reason?: unknown };
  return decision === "block" && typeof reason === "string" && reason.trim() !== ""
    ? reason.trim()
    : null;
}

/** Hook commands as a colon separated list of absolute paths, like PATH, or null when one is not absolute. */
export function parseHooks(value: string): ReadonlyArray<string> | null {
  const commands = value.split(":").filter((entry) => entry.trim() !== "");
  return commands.every((entry) => entry.startsWith("/")) ? commands : null;
}

const hookInput = (input: Record<string, unknown>): string => JSON.stringify(input);

/**
 * True the first time a run id is seen. A finished run is announced again when its checkpoint
 * lands, so each run is checked once; the newest `limit` ids are kept.
 */
export function firstSighting(limit: number): (runId: string) => boolean {
  const seen = new Set<string>();
  return (runId) => {
    if (seen.has(runId)) return false;
    seen.add(runId);
    if (seen.size > limit) seen.delete(seen.values().next().value!);
    return true;
  };
}

/** The run's check depth: a person's steer starts the count over, as if they opened the turn. */
export function checkDepth(
  userMessageId: string | undefined,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): number {
  const steered = items.some(
    (item) =>
      item.type === "user_message" &&
      item.createdBy === "user" &&
      (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
  );
  return steered ? 0 : pushDepth(userMessageId);
}

/** The run's newest user message, the opening one or a later steer. */
export function lastUserMessage(items: ReadonlyArray<OrchestrationV2TurnItem>) {
  const item = items
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .findLast((candidate) => candidate.type === "user_message");
  return item?.type === "user_message" ? item : undefined;
}

/**
 * What the run wrote after its last user message: the newest non-blank assistant text, "" when
 * it answered nothing, or null when there is nothing to check (a compaction turn, or a run
 * without any message).
 */
export function turnReply(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  messages: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
    readonly streaming: boolean;
  }>,
): string | null {
  const ordered = items.toSorted((a, b) => a.ordinal - b.ordinal);
  const lastUser = ordered.findLastIndex((item) => item.type === "user_message");
  const finished = messages.filter((message) => !message.streaming);
  if (lastUser === -1) return finished.at(-1)?.text ?? null;
  const asked = ordered[lastUser]!;
  if (asked.type === "user_message" && isCompactionCommandMessage({ role: "user", ...asked })) {
    return null;
  }
  const after = new Set(
    ordered
      .slice(lastUser + 1)
      .flatMap((item) => (item.type === "assistant_message" ? [item.messageId as string] : [])),
  );
  return (
    finished.findLast((message) => after.has(message.id) && message.text.trim() !== "")?.text ?? ""
  );
}

export class TurnEndCheckReactor extends Context.Service<
  TurnEndCheckReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/TurnEndCheckReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const processes = yield* ProcessRunner;
  const hooksValue = yield* Config.String(HOOKS_ENV).pipe(Config.option);
  const hooks = yield* Option.match(hooksValue, {
    onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
    onSome: (value) => {
      const parsed = parseHooks(value);
      return parsed === null
        ? Effect.logError(
            `${HOOKS_ENV} must list absolute command paths separated by colons, no turn end hooks run`,
          ).pipe(Effect.as<ReadonlyArray<string>>([]))
        : Effect.succeed(parsed);
    },
  });

  const runHook = Effect.fnUntraced(function* (command: string, input: string, cwd?: string) {
    const output = yield* processes.run({
      command,
      args: [],
      cwd,
      stdin: input,
      timeout: "10 seconds",
    });
    if (output.timedOut || output.code !== 0) {
      yield* Effect.logWarning("turn end hook failed", {
        command,
        code: output.code,
        timedOut: output.timedOut,
        stderr: output.stderr.slice(-400),
      });
      return null;
    }
    return hookRefusal(output.stdout);
  });

  const firstCompletion = firstSighting(1000);

  // Provider-neutral: every provider's turn ends in run.updated, so one check covers them all.
  const handle: TurnEndCheckReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated" || event.payload.status !== "completed") return;
      const run = event.payload;
      if (!firstCompletion(run.id)) return;
      if (run.delegatedTaskId !== undefined || run.outputSchema !== undefined) return;
      const records = yield* projections.getThreadRecords(
        event.threadId,
        ["messages", "runs", "turnItems"],
        { messageRoles: ["assistant"], messageRunIds: [run.id], turnItemRunId: run.id },
      );
      const depth = checkDepth(run.userMessageId, records.turnItems);
      if (depth >= MAX_CONSECUTIVE_PUSHES || (depth > 0 && hooks.length === 0)) return;
      const thread = records.thread;
      if (thread.archivedAt !== null || thread.deletedAt !== null) return;
      if (!isListedThreadLineage(thread.lineage) || thread.lineage.parentThreadId !== null) return;
      // A message already waiting starts the next turn anyway.
      if (records.runs.some((candidate) => candidate.status === "queued")) return;
      const reply = turnReply(records.turnItems, records.messages);
      if (reply === null) return;

      const reasons: Array<string> = [];
      const checks: Array<string> = [];
      // Asks once: the turn that answers a push is let end by this check.
      const sentence = depth === 0 ? announcedWork(reply) : null;
      if (sentence !== null) {
        reasons.push(
          `Your last message announces work and ends the turn: "${sentence.slice(0, 200)}". Start that work now. If it truly needs the user's decision first (a product or UX choice, something outward-facing or irreversible), end with that one question in full instead of announcing.`,
        );
        checks.push("announced-work");
      }
      if (hooks.length > 0) {
        const project = yield* projects.get(thread.projectId);
        const cwd =
          thread.worktreePath ??
          Option.match(project, { onNone: () => undefined, onSome: (row) => row.workspaceRoot });
        const started = yield* projections.getThreadRecords(event.threadId, ["messages"], {
          messageIds: [run.userMessageId],
        });
        const opening = started.messages.at(0);
        const asked = lastUserMessage(records.turnItems);
        const assistantTexts = assistantTextsOf(
          records.messages.filter((message) => !message.streaming).map((message) => message.text),
        );
        const toolCalls = toolCallsWithin(
          toolCallsOf(records.turnItems),
          HOOK_INPUT_TOTAL_LIMIT - assistantTexts.join("").length,
        );
        const input = hookInput({
          hook_event_name: "Stop",
          session_id: thread.id,
          thread_id: thread.id,
          provider: thread.providerInstanceId,
          cwd,
          last_assistant_message: reply,
          assistant_texts: assistantTexts,
          // The newest message the run answers, a steer included; created_by is "user" only when a
          // person typed it.
          user_message:
            asked !== undefined
              ? { text: asked.text, created_by: asked.createdBy }
              : opening === undefined
                ? null
                : { text: opening.text, created_by: opening.createdBy },
          stop_hook_active: depth > 0,
          // This reactor already pushes such an ending, so a hook judging the same need not.
          announced_work_matched: sentence !== null,
          tool_calls: toolCalls.kept,
          // Older calls past the input budget, so a hook knows the list is not the whole turn.
          tool_calls_omitted: toolCalls.omitted,
        });
        for (const command of hooks) {
          const reason = yield* runHook(command, input, cwd).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("turn end hook could not run", { command, cause }).pipe(
                Effect.as(null),
              ),
            ),
          );
          if (reason !== null) {
            reasons.push(reason);
            checks.push(hookLabel(command));
          }
        }
      }
      if (reasons.length === 0) return;

      // The checks ride in the id, so the turn export can say which hook a push came from.
      const key = `${depth + 1}:c=${checks.join("+")}:${event.threadId}:${run.id}`;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:turn-end-check:${key}`),
        threadId: event.threadId,
        messageId: MessageId.make(`${PUSH_MESSAGE_PREFIX}${key}`),
        text: `[T3 Code turn check, not the user]\n\n${reasons.join("\n\n")}`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("turn end check failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  const start: TurnEndCheckReactor["Service"]["start"] = Effect.fn("TurnEndCheckReactor.start")(
    function* () {
      const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          event.type === "run.updated" && event.payload.status === "completed"
            ? threadReactions.run(event.threadId, handle(event))
            : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("turn end check event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies TurnEndCheckReactor["Service"];
});

export const layer = Layer.effect(TurnEndCheckReactor, make);
