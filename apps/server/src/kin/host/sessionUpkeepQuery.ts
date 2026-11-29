// @effect-diagnostics-next-line nodeBuiltinImport:off -- the provider uses independent native UUIDs.
import * as NodeCrypto from "node:crypto";
import {
  query,
  type HookCallback,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";

import type { ClaudeAgentSdkQueryOptions } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import type { KinCacheSessions, LeadingBlock } from "./cacheSessions.ts";
import { COMPACT_INSTRUCTIONS, SESSION_CONTEXT_CHARS } from "../lead/LeadPrompt.ts";
import {
  growthOf,
  hasUsage,
  readCounts,
  sdkCostOf,
  sum,
  totalsOf,
  zero,
  type SessionUsage,
} from "./sessionUsage.ts";

const UPKEEP_LINE = "Reply with one word: Ready.";

export const PingUsage = Schema.Struct({
  read: Schema.Number,
  written: Schema.Number,
  input: Schema.Number,
  output: Schema.Number,
  cost: Schema.NullOr(Schema.Number),
});
type PingUsage = typeof PingUsage.Type;
export type Ping =
  | { readonly status: "completed" | "failed"; readonly usage: PingUsage | null }
  | { readonly status: "skipped" };

const denyTool: HookCallback = async () => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
});

export const makePingRequest = (
  input: {
    readonly block: LeadingBlock;
    readonly options: ClaudeAgentSdkQueryOptions;
  },
  sessionId: string,
) => {
  const {
    resume: _resume,
    resumeSessionAt: _resumeAt,
    sessionId: _session,
    mcpServers: _servers,
    hooks: _hooks,
    abortController: _abort,
    stderr: _stderr,
    spawnClaudeCodeProcess: _spawn,
    ...options
  } = input.options;
  return {
    message: {
      type: "user",
      message: {
        role: "user",
        content: [input.block, { type: "text", text: UPKEEP_LINE }],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
    } satisfies SDKUserMessage,
    options: {
      ...options,
      sessionId,
      persistSession: false,
      maxTurns: 1,
      includePartialMessages: true,
      forkSession: false,
      promptSuggestions: false,
      supportedDialogKinds: [],
      canUseTool: async () => ({ behavior: "deny", message: "" }),
      onElicitation: async () => ({ action: "cancel" }),
      onUserDialog: async () => ({ behavior: "cancelled" }),
      hooks: { PreToolUse: [{ onFailure: "block", hooks: [denyTool] }] },
    } satisfies Options,
  };
};

export const makeCompactionRequest = (
  input: Parameters<typeof makePingRequest>[0],
  nativeSessionId: string,
  receive: (summary: string) => void,
) => {
  const ping = makePingRequest(input, nativeSessionId);
  const { sessionId: _id, maxTurns: _maxTurns, ...options } = ping.options;
  const readSummary: HookCallback = async (event) => {
    if (
      event.hook_event_name === "PostCompact" &&
      event.session_id === nativeSessionId &&
      event.compact_summary.trim() !== "" &&
      event.compact_summary.length <= SESSION_CONTEXT_CHARS
    )
      receive(event.compact_summary);
    return {};
  };
  return {
    message: {
      ...ping.message,
      message: { role: "user" as const, content: `/compact ${COMPACT_INSTRUCTIONS}` },
    } satisfies SDKUserMessage,
    options: {
      ...options,
      resume: nativeSessionId,
      hooks: { ...options.hooks, PostCompact: [{ hooks: [readSummary], onFailure: "continue" }] },
    } satisfies Options,
  };
};

const safeOptions = (options: ClaudeAgentSdkQueryOptions) =>
  options.settingSources?.length === 0 &&
  options.strictMcpConfig === true &&
  typeof options.settings === "object" &&
  options.settings.hooks === undefined &&
  options.settings.enabledPlugins === undefined &&
  options.managedSettings === undefined &&
  (options.plugins?.length ?? 0) === 0 &&
  options.agent === undefined &&
  options.agents === undefined &&
  Object.keys(options.extraArgs ?? {}).every((name) => name === "thinking-display");

export const collectPing = Effect.fn("KinSessionUpkeep.collectPing")(function* (
  messages: AsyncIterable<SDKMessage>,
  beforeResume?: SessionUsage,
) {
  const frames = new Map<string, SessionUsage["counts"]>();
  let current: string | undefined;
  const record = (id: string, usage: Parameters<typeof readCounts>[0]) =>
    frames.set(id, readCounts(usage, frames.get(id)));
  const observed = () => [...frames.values()].reduce(sum, zero);
  const result = yield* Effect.tryPromise({
    try: async (signal) => {
      for await (const message of messages) {
        if (signal.aborted) return undefined;
        if (message.type === "result") {
          const total = totalsOf(message);
          const reported = readCounts(message.usage ?? {});
          // Manual /compact emits no token frames on some SDK versions. Its per-model ledger
          // is cumulative across resume; subtract the last result from this exact session.
          const reportedCounts =
            beforeResume === undefined
              ? hasUsage(total)
                ? total
                : reported
              : (growthOf(total, beforeResume.counts) ?? reported);
          const hasResultUsage = hasUsage(reportedCounts);
          const counts = hasResultUsage ? reportedCounts : observed();
          const totalCost = sdkCostOf(message.total_cost_usd);
          const cost =
            beforeResume === undefined
              ? totalCost
              : totalCost === null || beforeResume.cost === null
                ? null
                : sdkCostOf(totalCost - beforeResume.cost);
          const completed =
            (message.subtype === "success" && !message.is_error) ||
            (message.subtype === "error_max_turns" && hasResultUsage);
          return {
            status: completed ? "completed" : "failed",
            usage: hasUsage(counts) ? { ...counts, cost: hasResultUsage ? cost : null } : null,
          } as const;
        }
        if (
          message.type === "assistant" &&
          message.parent_tool_use_id === null &&
          message.message?.usage
        ) {
          record(message.message.id, message.message.usage);
        } else if (message.type === "stream_event" && message.parent_tool_use_id === null) {
          const event = message.event;
          if (event?.type === "message_start") {
            current = event.message?.id;
            if (current !== undefined && event.message.usage) record(current, event.message.usage);
          } else if (event?.type === "message_delta" && current !== undefined && event.usage) {
            record(current, event.usage);
          }
        }
      }
      return undefined;
    },
    catch: () => "result",
  }).pipe(
    Effect.timeout("90 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  if (result !== undefined) return result;
  const partial = observed();
  return {
    status: "failed",
    usage: hasUsage(partial) ? { ...partial, cost: null } : null,
  } as const;
});

export const send = Effect.fn("KinSessionUpkeep.send")(function* (
  cache: KinCacheSessions["Service"],
  session: NonNullable<ReturnType<KinCacheSessions["Service"]["current"]>>,
  stillDue: Effect.Effect<boolean>,
  compact?: { readonly nativeSessionId: string; readonly receive: (summary: string) => void },
) {
  const source = session.options.mcpServers?.["t3-code"];
  const baseline =
    session.totals?.sessionId === compact?.nativeSessionId ? session.totals : undefined;
  if (
    (compact !== undefined && (baseline === undefined || !hasUsage(baseline.counts))) ||
    session.block.cache_control.ttl !== "1h" ||
    !safeOptions(session.options) ||
    source?.type !== "http" ||
    !URL.canParse(source.url)
  )
    return { status: "skipped" } as const;
  const url = new URL(source.url);
  if (url.pathname !== "/kin/mcp" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    return { status: "skipped" } as const;
  const lease = yield* cache.lease(session);
  const request =
    compact === undefined
      ? makePingRequest(session, NodeCrypto.randomUUID())
      : makeCompactionRequest(session, compact.nativeSessionId, compact.receive);
  const answer = Promise.withResolvers<SDKUserMessage | undefined>();
  async function* prompt() {
    const message = await answer.promise;
    if (message !== undefined) yield message;
  }
  const closeMcp = Effect.suspend(() => {
    if (lease.sessionId === undefined) return Effect.void;
    return HttpClient.del(url, {
      headers: { Authorization: `Bearer ${lease.token}`, "mcp-session-id": lease.sessionId },
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.filterOrFail(
        (response) => response.status === 204 || response.status === 404,
        () => "mcp-close",
      ),
      Effect.timeout("5 seconds"),
      Effect.asVoid,
      Effect.catch(() => Effect.logWarning("Kin could not close its upkeep MCP session")),
      Effect.interruptible,
    );
  });
  yield* Effect.addFinalizer(() => closeMcp);
  const runtime = yield* Effect.acquireRelease(
    Effect.try({
      try: () => query({ prompt: prompt(), options: request.options }),
      catch: () => "query",
    }),
    (runtime) =>
      Effect.sync(() => {
        answer.resolve(undefined);
        runtime.close();
      }),
  );
  const setup = yield* Effect.tryPromise({
    try: async () => {
      await runtime.initializationResult();
      const registration = await runtime.setMcpServers({
        "t3-code": { ...source, headers: { Authorization: `Bearer ${lease.token}` } },
      });
      return Object.keys(registration.errors).length === 0;
    },
    catch: () => "setup",
  }).pipe(Effect.timeoutOption("90 seconds"));
  if (Option.getOrUndefined(setup) !== true) return { status: "failed", usage: null } as const;
  const rosterMatches = yield* Deferred.await(lease.ready).pipe(Effect.timeoutOption("5 seconds"));
  if (Option.getOrUndefined(rosterMatches) !== true || !(yield* stillDue))
    return { status: "skipped" } as const;
  answer.resolve(request.message);
  return yield* collectPing(runtime, compact === undefined ? undefined : baseline);
});
