// What a bot's task saw through MCP servers (fork/workflows/BOTS.md, "The owner's memory"): its thread's calls to a
// server it could reach, as `seen` items. A call counts only when its tool's name is such a server's as the agent writes
// it (Claude `mcp__<server>__<tool>`, Codex and ACP `<server>.<tool>`), never T3's own. Its sources are the task's reach,
// its wall or `ANY_SERVER`, never the parsed name: that is only the label in its text, so a misread name can't leak.
import { ThreadId } from "@t3tools/contracts";
import { claudeMcpToolPrefix } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { ANY_SERVER } from "../../../../fork/workflows/lib/bot.mjs";
import type * as BotMemory from "./botMemory.ts";
import * as ServerSettings from "../serverSettings.ts";
import { WorkflowThreadError } from "../workflows/WorkflowThreads.ts";

/** T3's own MCP server, whose tools are the orchestrator's, not what a bot saw. */
const T3_SERVER = "t3-code";
/** The most seen items one task leaves, its latest calls. */
export const SEEN_PER_TASK = 20;
const ARGS_CHARS = 200;
const RESULT_CHARS = 2_000;

export interface ToolCall {
  readonly toolName: string | null;
  readonly input: unknown;
  readonly output?: unknown;
}

/** The servers among `servers` a call's name could be a call to (more than one only when names overlap), and its tool. */
export function mcpCallOf(
  toolName: string | null,
  servers: ReadonlyArray<string>,
): { readonly servers: ReadonlyArray<string>; readonly tool: string } | null {
  if (toolName === null) return null;
  const matched = servers.flatMap((server) => {
    if (server === T3_SERVER) return [];
    const prefix = [claudeMcpToolPrefix(server), `${server}.`].find(
      (one) => toolName.length > one.length && toolName.startsWith(one),
    );
    return prefix === undefined ? [] : [{ server, tool: toolName.slice(prefix.length) }];
  });
  if (matched.length === 0) return null;
  // The longest name is the one shown; every one that matched is a source.
  const shown = matched.reduce((a, b) => (b.server.length > a.server.length ? b : a));
  return {
    servers: [shown.server, ...matched.map((one) => one.server).filter((s) => s !== shown.server)],
    tool: shown.tool,
  };
}

const oneLine = (value: unknown, max: number) => {
  const text = (typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
    // Line breaks inside JSON's strings too.
    .replace(/\\[nrt]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

const resultText = (output: unknown) => {
  if (output === undefined || output === null) return "(no result)";
  const text = typeof output === "string" ? output : (JSON.stringify(output, null, 1) ?? "");
  return text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}…` : text;
};

/**
 * A task's calls to `servers` as text, each sourced to `reach` (the task's wall, or `ANY_SERVER`), the latest
 * `SEEN_PER_TASK` of them, oldest first.
 */
export function seenOf(
  calls: ReadonlyArray<ToolCall>,
  servers: ReadonlyArray<string>,
  reach: ReadonlyArray<string>,
): ReadonlyArray<{ readonly sources: ReadonlyArray<string>; readonly text: string }> {
  const seen = calls.flatMap((call) => {
    const mcp = mcpCallOf(call.toolName, servers);
    return mcp === null
      ? []
      : [
          {
            sources: [...reach],
            text: `${mcp.servers[0]} · ${mcp.tool}(${oneLine(call.input, ARGS_CHARS)}): ${resultText(call.output)}`,
          },
        ];
  });
  return seen.slice(-SEEN_PER_TASK);
}

/** Where a task's calls are read from, and which servers it could reach (its wall; null when unwalled). */
export interface SeenIn {
  readonly thread: { readonly threadId: string; readonly environment?: string | undefined };
  readonly wall: ReadonlyArray<string> | null;
}

const unreadable = (why: string) =>
  new WorkflowThreadError({ reason: `What the task saw can't be read: ${why}` });

/** Reads a task's tool calls from its thread's own items, here; a task on a linked machine leaves none yet. */
export const makeReader = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;

  const local = (threadId: string) =>
    threads
      .getThreadRecords(ThreadId.make(threadId), ["turnItems"], { turnItemTypes: ["dynamic_tool"] })
      .pipe(
        Effect.map(({ turnItems }) =>
          turnItems.flatMap((item): Array<ToolCall> =>
            item.type === "dynamic_tool"
              ? [{ toolName: item.toolName, input: item.input, output: item.output }]
              : [],
          ),
        ),
        Effect.mapError((error) => unreadable(error.message)),
      );

  return Effect.fn("botSeen.read")(function* (seenIn: SeenIn) {
    const { threadId, environment } = seenIn.thread;
    const servers =
      seenIn.wall ??
      (environment === undefined
        ? Object.keys(
            (yield* settings.getSettings.pipe(Effect.mapError((e) => unreadable(e.message))))
              .mcpServers,
          )
        : null);
    if (servers === null) return [];
    // A task on a linked machine keeps its calls there; reading them through the link comes next.
    if (environment !== undefined) return [];
    return seenOf(yield* local(threadId), servers, seenIn.wall ?? [ANY_SERVER]);
  });
});

/** What a task saw, asked for with its record: where its calls are, and whose task it was. */
export interface SeenRequest extends SeenIn {
  readonly bot: string;
  readonly project: string;
  readonly run: string;
}

type Recorded = Effect.Success<ReturnType<typeof BotMemory.record>>;

/**
 * A run's `record` that also keeps what the task saw, read first and recorded with the rest in one write. A read that
 * fails leaves the rest recorded and says why (`unseen`); only counts come back.
 */
export const withSeen =
  <E>(
    record: (items: ReadonlyArray<BotMemory.NewItem>) => Effect.Effect<Recorded, E>,
    read: (seenIn: SeenIn) => Effect.Effect<ReturnType<typeof seenOf>, WorkflowThreadError>,
  ) =>
  (items: ReadonlyArray<BotMemory.NewItem>, seen?: SeenRequest) =>
    (seen === undefined
      ? Effect.succeed({ found: [] as ReturnType<typeof seenOf>, unseen: null })
      : read(seen).pipe(
          Effect.map((found) => ({ found, unseen: null })),
          Effect.catch((error) => Effect.succeed({ found: [], unseen: error.reason })),
        )
    ).pipe(
      Effect.flatMap(({ found, unseen }) =>
        record([
          ...items,
          ...(seen === undefined
            ? []
            : found.map((one) => ({
                kind: "seen" as const,
                bot: seen.bot,
                project: seen.project,
                run: seen.run,
                sources: one.sources,
                text: one.text,
              }))),
        ]).pipe(Effect.map((recorded) => ({ ...recorded, seen: found.length, unseen }))),
      ),
    );
