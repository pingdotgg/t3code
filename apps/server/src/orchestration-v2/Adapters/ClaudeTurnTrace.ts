import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/**
 * An interrupted Claude process stays open for a correction only while nothing from the
 * interrupted turn can still act: Claude's interrupt ends its foreground tools and subagents, but
 * not background commands, scheduled prompts or jobs a command detached.
 */

// Both outlive an interrupt and start a turn later, and neither is listed as a task.
const SCHEDULING_TOOLS: ReadonlySet<string> = new Set(["CronCreate", "ScheduleWakeup"]);

interface TurnIds {
  readonly toolUses: Set<string>;
  readonly tasks: Map<string, string | undefined>;
}

const turnIds = (): TurnIds => ({ toolUses: new Set(), tasks: new Map() });

export function claudePromptLifecycle(
  message: SDKMessage,
): { readonly uuid: string; readonly state: string } | null {
  const type: unknown = Reflect.get(message, "type");
  if (type !== "command_lifecycle") return null;
  const uuid: unknown = Reflect.get(message, "command_uuid");
  const state: unknown = Reflect.get(message, "state");
  return typeof uuid === "string" && typeof state === "string" ? { uuid, state } : null;
}

/** Follows one process: what it still runs, and which ids belong to a turn that was interrupted. */
export const makeClaudeTurnTrace = () => {
  let turn = turnIds();
  const interrupted = turnIds();
  let interrupting: Deferred.Deferred<void> | undefined;
  let schedules = false;
  const openTasks = new Set<string>();
  let backgroundTasks = 0;
  const queuedPrompts = new Set<string>();
  let promptsLeft = false;

  const isLeftover = (message: SDKMessage): boolean => {
    if (message.type === "system") {
      if (!("task_id" in message) || typeof message.task_id !== "string") return false;
      if (!interrupted.tasks.has(message.task_id)) {
        return (
          "tool_use_id" in message &&
          typeof message.tool_use_id === "string" &&
          interrupted.toolUses.has(message.tool_use_id)
        );
      }
      // The corrected turn can resume a stopped agent, which keeps its task id.
      if (
        message.subtype === "task_started" &&
        message.tool_use_id !== undefined &&
        !interrupted.toolUses.has(message.tool_use_id)
      ) {
        const launch = interrupted.tasks.get(message.task_id);
        if (launch !== undefined) interrupted.toolUses.delete(launch);
        interrupted.tasks.delete(message.task_id);
        return false;
      }
      return true;
    }
    if (
      "parent_tool_use_id" in message &&
      typeof message.parent_tool_use_id === "string" &&
      interrupted.toolUses.has(message.parent_tool_use_id)
    ) {
      return true;
    }
    if (message.type !== "user" || typeof message.message.content === "string") return false;
    return message.message.content.some(
      (block) => block.type === "tool_result" && interrupted.toolUses.has(block.tool_use_id),
    );
  };

  const record = (message: SDKMessage, owner: TurnIds) => {
    const prompt = claudePromptLifecycle(message);
    if (prompt !== null) {
      if (prompt.state === "queued") queuedPrompts.add(prompt.uuid);
      else queuedPrompts.delete(prompt.uuid);
    }
    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue;
        owner.toolUses.add(block.id);
        if (SCHEDULING_TOOLS.has(block.name)) schedules = true;
      }
    } else if (message.type === "system") {
      if (message.subtype === "task_started") {
        owner.tasks.set(message.task_id, message.tool_use_id);
        openTasks.add(message.task_id);
      } else if (message.subtype === "task_notification") {
        openTasks.delete(message.task_id);
      } else if (message.subtype === "background_tasks_changed") {
        backgroundTasks = message.tasks.length;
      }
    }
  };

  return {
    /** Records the message and says whether an interrupted turn sent it after it had ended. */
    observe: (message: SDKMessage): boolean => {
      const leftover = isLeftover(message);
      record(message, leftover ? interrupted : turn);
      if (message.type === "result") {
        if (interrupting !== undefined) {
          // Claude starts a steer it had not read yet as a turn of its own.
          promptsLeft = queuedPrompts.size > 0;
          for (const id of turn.toolUses) interrupted.toolUses.add(id);
          for (const [id, launch] of turn.tasks) interrupted.tasks.set(id, launch);
          Deferred.doneUnsafe(interrupting, Effect.void);
          interrupting = undefined;
        }
        // A background agent outlives its turn, and a later interrupt ends it.
        const carried = turnIds();
        for (const [id, launch] of turn.tasks) {
          if (!openTasks.has(id)) continue;
          carried.tasks.set(id, launch);
          if (launch !== undefined) carried.toolUses.add(launch);
        }
        turn = carried;
      }
      return leftover;
    },
    /** Call before the interrupt is sent. Completes once the interrupted turn's result arrives. */
    interrupting: (): Effect.Effect<void> => {
      const ended = (interrupting ??= Deferred.makeUnsafe<void>());
      return Deferred.await(ended);
    },
    runsNothing: () => openTasks.size === 0 && backgroundTasks === 0 && !schedules && !promptsLeft,
  };
};

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
}

/**
 * Whether the process table shows work the CLI started. Claude runs each command in a process
 * group of its own; its MCP servers and helpers share the CLI's group. Undefined when the table
 * cannot tell.
 */
export const claudeRunsCommands = (input: {
  readonly cliPid: number;
  /** MCP servers the server started for this CLI, which lead groups of their own. */
  readonly mcpPids: ReadonlySet<number>;
  readonly rows: ReadonlyMap<number, ProcessRow>;
  readonly tracked: Iterable<ProcessRow>;
  readonly startedSince: Iterable<ProcessRow>;
}): boolean | undefined => {
  const cli = input.rows.get(input.cliPid);
  if (cli === undefined) return undefined;
  const ambientGroups = new Set([cli.pgid]);
  for (const pid of input.mcpPids) {
    const row = input.rows.get(pid);
    if (row !== undefined) ambientGroups.add(row.pgid);
  }
  for (const row of input.tracked) if (!ambientGroups.has(row.pgid)) return true;
  // A detached job whose shell has exited: launchd's own children always lead their group. macOS
  // hides the environment of system binaries, so it may be another program's job.
  for (const row of input.startedSince) {
    if (row.ppid === 1 && row.pgid !== row.pid && !input.rows.has(row.pgid)) return undefined;
  }
  return false;
};
