import type {
  ProviderTaskAnalyticsSpend,
  ProviderTaskAnalyticsTask,
  ProviderTaskAnalyticsTool,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { ProviderTaskAnalyticsSnapshot } from "@t3tools/provider-core/server/driver";
import { loadProviderModule } from "@t3tools/provider-core/server/lazyAdapter";
import {
  startsWithT3PromptInstructions,
  stripT3PromptInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";

import type { BobSettings } from "../settings.ts";

const BOB_TASK_EXPORT_METHOD = "_bob/task/export";
const BOB_SESSION_LIST_METHOD = "session/list";
/** The newest tasks read; each export carries its whole conversation. */
const MAX_TASKS = 200;
const MAX_LIST_PAGES = 10;
const MAX_TITLE_CHARS = 120;
const HOUR_MS = 3_600_000;

const SessionList = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      sessionId: Schema.String,
      cwd: Schema.optional(Schema.NullOr(Schema.String)),
      title: Schema.optional(Schema.NullOr(Schema.String)),
      updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeSessionList = Schema.decodeUnknownOption(SessionList);
type BobSession = (typeof SessionList.Type)["sessions"][number];

const optionalNumber = Schema.optional(Schema.NullOr(Schema.Number));
const optionalString = Schema.optional(Schema.NullOr(Schema.String));
const TaskExport = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      task: Schema.Struct({
        title: optionalString,
        createdAt: optionalNumber,
        updatedAt: optionalNumber,
        lastError: Schema.optional(Schema.Unknown),
        costs: Schema.optional(
          Schema.NullOr(Schema.Struct({ cost: optionalNumber, contextTokens: optionalNumber })),
        ),
        env: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              modeId: optionalString,
              model: Schema.optional(
                Schema.NullOr(Schema.Struct({ id: optionalString, contextWindow: optionalNumber })),
              ),
            }),
          ),
        ),
      }),
      messages: Schema.Array(
        Schema.Struct({
          role: Schema.String,
          createdAt: optionalNumber,
          data: Schema.optional(Schema.Unknown),
        }),
      ),
    }),
  ),
});
const decodeTaskExport = Schema.decodeUnknownOption(TaskExport);

const decodeReply = Schema.decodeUnknownOption(
  Schema.Struct({
    toolCalls: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
    _meta: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          timestamp: optionalNumber,
          spend: Schema.optional(Schema.NullOr(Schema.Struct({ cost: optionalNumber }))),
        }),
      ),
    ),
  }),
);
const decodeToolResult = Schema.decodeUnknownOption(
  Schema.Struct({
    toolUsage: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          signature: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                name: optionalString,
                isError: Schema.optional(Schema.NullOr(Schema.Boolean)),
              }),
            ),
          ),
        }),
      ),
    ),
    _meta: Schema.optional(Schema.NullOr(Schema.Struct({ durationMs: optionalNumber }))),
  }),
);
const decodeUserText = Schema.decodeUnknownOption(Schema.Struct({ content: Schema.String }));

/** One Bob task, with the spend and tool figures that are summed across tasks. */
export interface BobTaskSummary {
  readonly task: ProviderTaskAnalyticsTask;
  readonly spend: ReadonlyArray<ProviderTaskAnalyticsSpend>;
  readonly tools: ReadonlyArray<ProviderTaskAnalyticsTool>;
}

const SENDER_NOTE = /^\[T3 Code: [^\]\n]*\]\s*/u;

/** The first line of what the user asked, without T3's instructions or sender note. */
function requestTitle(text: string): string {
  const request = stripT3PromptInstructions(text).replace(SENDER_NOTE, "");
  const line = request.split("\n").find((candidate) => candidate.trim().length > 0) ?? "";
  return line.trim().slice(0, MAX_TITLE_CHARS);
}

/**
 * Reduces a `_bob/task/export` result (Bob Shell 2.1.0) to its figures. Each
 * reply carries the Bobcoins it cost and the time it was sent, and each tool
 * result how long the tool ran. No message text is kept beyond a title: a T3
 * task takes the user's request, since Bob names those from T3's instructions.
 */
export function summarizeBobTask(
  session: BobSession,
  exported: unknown,
): BobTaskSummary | undefined {
  const entry = Option.getOrUndefined(decodeTaskExport(exported))?.tasks[0];
  if (entry === undefined) return undefined;
  const { task, messages } = entry;
  const spend = new Map<number, { cost: number; replies: number }>();
  const tools = new Map<string, { calls: number; failures: number; ms: number }>();
  let turns = 0;
  let replies = 0;
  let toolCalls = 0;
  let toolMs = 0;
  let firstRequest: string | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      turns += 1;
      firstRequest ??= Option.getOrUndefined(decodeUserText(message.data))?.content;
    } else if (message.role === "assistant") {
      const reply = Option.getOrUndefined(decodeReply(message.data));
      replies += 1;
      toolCalls += reply?.toolCalls?.length ?? 0;
      const sentAt = reply?._meta?.timestamp ?? message.createdAt;
      const cost = reply?._meta?.spend?.cost;
      if (typeof sentAt === "number" && typeof cost === "number") {
        const hour = Math.floor(sentAt / HOUR_MS) * HOUR_MS;
        const bucket = spend.get(hour) ?? { cost: 0, replies: 0 };
        spend.set(hour, { cost: bucket.cost + cost, replies: bucket.replies + 1 });
      }
    } else if (message.role === "tool") {
      const result = Option.getOrUndefined(decodeToolResult(message.data));
      const name = result?.toolUsage?.signature?.name?.trim();
      if (!name) continue;
      const ms = Math.max(0, result?._meta?.durationMs ?? 0);
      const tool = tools.get(name) ?? { calls: 0, failures: 0, ms: 0 };
      tools.set(name, {
        calls: tool.calls + 1,
        failures: tool.failures + (result?.toolUsage?.signature?.isError === true ? 1 : 0),
        ms: tool.ms + ms,
      });
      toolMs += ms;
    }
  }
  const fromT3 = firstRequest !== undefined && startsWithT3PromptInstructions(firstRequest);
  const listedAt = session.updatedAt ? Date.parse(session.updatedAt) : Number.NaN;
  const updatedAt = task.updatedAt ?? (Number.isFinite(listedAt) ? listedAt : 0);
  const ownTitle = (task.title ?? session.title ?? "").trim().slice(0, MAX_TITLE_CHARS);
  return {
    task: {
      id: session.sessionId,
      title: (fromT3 && firstRequest !== undefined ? requestTitle(firstRequest) : "") || ownTitle,
      workspace: session.cwd ?? "",
      mode: task.env?.modeId ?? null,
      model: task.env?.model?.id ?? null,
      origin: fromT3 ? "t3" : "provider",
      createdAt: task.createdAt ?? updatedAt,
      updatedAt,
      cost: task.costs?.cost ?? 0,
      contextTokens: task.costs?.contextTokens ?? 0,
      contextWindow: task.env?.model?.contextWindow ?? null,
      turns,
      replies,
      toolCalls,
      toolMs,
      failed: task.lastError !== undefined && task.lastError !== null,
    },
    spend: [...spend].map(([hour, bucket]) => ({ hour, ...bucket })),
    tools: [...tools].map(([name, tool]) => ({ name, ...tool })),
  };
}

/** Sums the tasks' hourly spend and tool figures into one report. */
export function bobAnalyticsSnapshot(
  summaries: ReadonlyArray<BobTaskSummary>,
  omittedTasks: number,
): ProviderTaskAnalyticsSnapshot {
  const spend = new Map<number, { cost: number; replies: number }>();
  const tools = new Map<string, { calls: number; failures: number; ms: number }>();
  for (const summary of summaries) {
    for (const bucket of summary.spend) {
      const total = spend.get(bucket.hour) ?? { cost: 0, replies: 0 };
      spend.set(bucket.hour, {
        cost: total.cost + bucket.cost,
        replies: total.replies + bucket.replies,
      });
    }
    for (const tool of summary.tools) {
      const total = tools.get(tool.name) ?? { calls: 0, failures: 0, ms: 0 };
      tools.set(tool.name, {
        calls: total.calls + tool.calls,
        failures: total.failures + tool.failures,
        ms: total.ms + tool.ms,
      });
    }
  }
  return {
    costUnit: "Bobcoins",
    omittedTasks,
    tasks: summaries
      .map((summary) => summary.task)
      .toSorted((left, right) => right.updatedAt - left.updatedAt),
    spend: [...spend]
      .map(([hour, bucket]) => ({ hour, ...bucket }))
      .toSorted((left, right) => left.hour - right.hour),
    tools: [...tools]
      .map(([name, tool]) => ({ name, ...tool }))
      .toSorted((left, right) => right.calls - left.calls),
  };
}

type CachedSummaries = ReadonlyMap<
  string,
  { readonly updatedAt: string; readonly summary: BobTaskSummary }
>;

/** A task's summary, kept until Bob lists the task with a later `updatedAt`. */
export type BobAnalyticsCache = Ref.Ref<CachedSummaries>;

export const makeBobAnalyticsCache = Ref.make<CachedSummaries>(new Map());

/**
 * Reads Bob's saved tasks with `initialize`, `session/list` and Bob's documented
 * `_bob/task/export`, and nothing more: no session opens, so no MCP server
 * starts and no prompt is sent. Only tasks changed since the last read are
 * exported again.
 */
export const readBobAnalytics = Effect.fn("BobAnalytics.readBobAnalytics")(function* (
  settings: Pick<BobSettings, "binaryPath">,
  environment: NodeJS.ProcessEnv,
  cache: BobAnalyticsCache,
) {
  const { makeBobAcpRuntime } = yield* loadProviderModule(() => import("./acpSupport.ts"));
  const runtime = yield* makeBobAcpRuntime({
    settings,
    environment,
    autoApprove: false,
    cwd: yield* HostProcess.WorkingDirectory,
    clientInfo: { name: "t3-code-task-analytics", version: "0.0.0" },
  });
  yield* runtime.initialize();

  const sessions: Array<BobSession> = [];
  let cursor: string | undefined;
  let more = false;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const listed = Option.getOrUndefined(
      decodeSessionList(
        yield* runtime.request(BOB_SESSION_LIST_METHOD, cursor === undefined ? {} : { cursor }),
      ),
    );
    if (listed === undefined) break;
    sessions.push(...listed.sessions);
    cursor = listed.nextCursor ?? undefined;
    more = cursor !== undefined;
    if (!more || sessions.length >= MAX_TASKS) break;
  }
  const newest = sessions
    .toSorted((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
    .slice(0, MAX_TASKS);

  const known = yield* Ref.get(cache);
  const next = new Map<string, { readonly updatedAt: string; readonly summary: BobTaskSummary }>();
  for (const session of newest) {
    const updatedAt = session.updatedAt ?? "";
    const cached = known.get(session.sessionId);
    if (cached !== undefined && cached.updatedAt === updatedAt && updatedAt !== "") {
      next.set(session.sessionId, cached);
      continue;
    }
    // A task Bob can no longer export is left out instead of failing the whole report.
    const exported = yield* runtime
      .request(BOB_TASK_EXPORT_METHOD, { sessionId: session.sessionId })
      .pipe(Effect.option);
    const summary = Option.isSome(exported) ? summarizeBobTask(session, exported.value) : undefined;
    if (summary !== undefined) next.set(session.sessionId, { updatedAt, summary });
  }
  yield* Ref.set(cache, next);
  return bobAnalyticsSnapshot(
    [...next.values()].map((entry) => entry.summary),
    // A further page means older tasks exist; their number is not listed.
    Math.max(0, sessions.length - newest.length) + (more ? 1 : 0),
  );
}, Effect.scoped);
