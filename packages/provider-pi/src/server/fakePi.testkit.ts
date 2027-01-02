import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makePiAdapter, PI_PROVIDER, PiAdapterDriver, type PiAdapterOptions } from "./adapter.ts";
import {
  PI_T3_COMPACTION_POINT_COMMAND,
  PI_T3_PREPARED_COMPACTION_COMMAND,
  PI_T3_INLINE_CONTEXT_COMMAND,
  PI_T3_RELAYED_PROMPT_COMMAND,
  PI_T3_SERVICE_TIER_COMMAND,
} from "./mcpExtensionSource.ts";
import type { PiRpcRecord } from "./rpc.ts";

const decodeJsonLine = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const PI_INSTANCE_ID = ProviderInstanceId.make("pi");
export const FAKE_SESSION_FILE = "/fake/.pi/agent/sessions/--workspace--/0001_abc.jsonl";
/** Deliberately outside the valid pid range so a group-kill can never land. */
const FAKE_PID = 999_999_999;
/** Pi 1.4.0 rejects every prompt while compaction runs, including steers. */
export const PI_COMPACTING_PROMPT_ERROR =
  "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";

export const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1000);

export const piRef = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
  driver: PI_PROVIDER,
  nativeId,
  strength,
});

export interface FakePiSessionEntry {
  readonly type: string;
  readonly id: string;
  readonly parentId: string | null;
  readonly timestamp?: string;
  readonly message?: unknown;
}

export const sessionMessage = (
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  seconds: number,
): FakePiSessionEntry => ({
  type: "message",
  id,
  parentId,
  timestamp: DateTime.formatIso(at(seconds)),
  message: { role, content: [] },
});

export const recordedIdleState = (sessionFile: string) => ({
  thinkingLevel: "high",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  sessionFile,
  sessionId: "00000000-0000-4000-8000-000000000002",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
});

export const makeFakeChildHandle = (
  overrides: Partial<Parameters<typeof ChildProcessSpawner.makeHandle>[0]> = {},
) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(FAKE_PID),
    exitCode: Effect.never,
    exitStatus: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    ...overrides,
  });

const defined = (r: PiRpcRecord): PiRpcRecord =>
  Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));

export const textResult = (text: string, extra?: PiRpcRecord) => ({
  content: [{ type: "text", text }],
  ...extra,
});

const ui = (method: string, extra: PiRpcRecord): PiRpcRecord =>
  defined({ type: "extension_ui_request", method, ...extra });

const msgUpdate = (ev: PiRpcRecord): PiRpcRecord => ({
  type: "message_update",
  assistantMessageEvent: ev,
});

export const pi = {
  agentStart: { type: "agent_start" } as PiRpcRecord,
  agentEnd: (willRetry = false): PiRpcRecord => ({ type: "agent_end", messages: [], willRetry }),
  settled: (aborted?: boolean) => defined({ type: "agent_settled", aborted }),
  assistantStart: {
    type: "message_start",
    message: { role: "assistant", content: [] },
  } as PiRpcRecord,
  textDelta: (delta: string) => msgUpdate({ type: "text_delta", contentIndex: 0, delta }),
  textEnd: (content: string) => msgUpdate({ type: "text_end", contentIndex: 0, content }),
  assistantEnd: (text?: string): PiRpcRecord => ({
    type: "message_end",
    message:
      text === undefined
        ? { role: "assistant" }
        : { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
  }),
  assistantError: (errorMessage: string): PiRpcRecord => ({
    type: "message_end",
    message: { role: "assistant", content: [], stopReason: "error", errorMessage },
  }),
  promptAck: (extra?: PiRpcRecord): PiRpcRecord => ({
    type: "response",
    command: "prompt",
    success: true,
    ...extra,
  }),
  confirm: (id: string, title: string, message?: string) => ui("confirm", { id, title, message }),
  input: (id: string, title: string, placeholder?: string) =>
    ui("input", { id, title, placeholder }),
  select: (id: string, title: string, options: ReadonlyArray<string>) =>
    ui("select", { id, title, options }),
  notify: (message: string, opts?: { id?: string; notifyType?: string }) =>
    ui("notify", { message, ...opts }),
  status: (statusKey: string, statusText?: string, id?: string) =>
    ui("setStatus", { id, statusKey, statusText }),
  toolStart: (id: string, name: string, args?: unknown, extra?: PiRpcRecord) =>
    defined({ type: "tool_execution_start", toolCallId: id, toolName: name, args, ...extra }),
  toolUpdate: (
    id: string,
    name: string,
    partialResult: unknown,
    extra?: PiRpcRecord,
  ): PiRpcRecord => ({
    type: "tool_execution_update",
    toolCallId: id,
    toolName: name,
    partialResult,
    ...extra,
  }),
  toolEnd: (id: string, name: string, result: unknown, extra?: PiRpcRecord): PiRpcRecord => ({
    type: "tool_execution_end",
    toolCallId: id,
    toolName: name,
    isError: false,
    result,
    ...extra,
  }),
  compactStart: (reason = "manual"): PiRpcRecord => ({ type: "compaction_start", reason }),
  compactEnd: (extra?: PiRpcRecord): PiRpcRecord => ({
    type: "compaction_end",
    reason: "manual",
    result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
    aborted: false,
    willRetry: false,
    ...extra,
  }),
  retryStart: (
    attempt: number,
    maxAttempts: number,
    delayMs: number,
    errorMessage: string,
  ): PiRpcRecord => ({
    type: "auto_retry_start",
    attempt,
    maxAttempts,
    delayMs,
    errorMessage,
  }),
  retryEnd: (attempt: number, opts?: { success?: boolean; finalError?: string }) =>
    defined({
      type: "auto_retry_end",
      success: opts?.success ?? true,
      attempt,
      finalError: opts?.finalError,
    }),
};

type EmitFn = (event: PiRpcRecord, chunkBytes?: number) => Effect.Effect<void>;

export interface FakePiOptions {
  readonly override?: (request: PiRpcRecord, response: PiRpcRecord) => Effect.Effect<PiRpcRecord>;
  readonly autoCompletePrompt?: boolean;
  readonly killExitsProcess?: boolean;
  readonly hangGetState?: Deferred.Deferred<void>;
  readonly initialSessionFile?: string;
  readonly onPrompt?: (record: PiRpcRecord, emit: EmitFn) => Effect.Effect<void>;
  readonly onSteer?: (record: PiRpcRecord, emit: EmitFn) => Effect.Effect<void>;
  readonly onAbort?: (emit: EmitFn) => Effect.Effect<void>;
  readonly onExtensionUiResponse?: (record: PiRpcRecord, emit: EmitFn) => Effect.Effect<void>;
}

const SERVICE_TIER_CMD = `/${PI_T3_SERVICE_TIER_COMMAND}`;
const EXTENSION_CMDS = [
  SERVICE_TIER_CMD,
  `/${PI_T3_INLINE_CONTEXT_COMMAND}`,
  `/${PI_T3_RELAYED_PROMPT_COMMAND}`,
  `/${PI_T3_PREPARED_COMPACTION_COMMAND}`,
  `/${PI_T3_COMPACTION_POINT_COMMAND}`,
];

export const makeFakePi = Effect.fn("FakePi.make")(function* (options: FakePiOptions = {}) {
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const requests = yield* Queue.unbounded<PiRpcRecord>();
  const exitCode = options.killExitsProcess
    ? yield* Deferred.make<ChildProcessSpawner.ExitCode>()
    : undefined;
  const queues = {
    entries: [] as Array<unknown>,
    messages: [] as Array<unknown>,
    state: [] as Array<Record<string, unknown>>,
    stats: [] as Array<unknown>,
  };
  const allRequests: Array<PiRpcRecord> = [];
  const promptThinkingLevels: Array<string> = [];
  const promptModels: Array<string> = [];
  const promptServiceTiers: Array<string | null> = [];
  const s = {
    sessionEntries: undefined as ReadonlyArray<FakePiSessionEntry> | undefined,
    forkFile: undefined as string | undefined,
    deferState: false,
    deferredStateStarted: undefined as Deferred.Deferred<void> | undefined,
    deferredStateRequest: undefined as PiRpcRecord | undefined,
    failThinking: false,
    vetoSwitch: false,
    deferredLifecycle: undefined as string | undefined,
    sessionFile: options.initialSessionFile ?? FAKE_SESSION_FILE,
    sessionGeneration: 0,
    models: [] as ReadonlyArray<unknown>,
    isStreaming: null as boolean | null,
    isCompacting: false,
    clearQueue: { steering: [], followUp: [] } as
      | { readonly steering: ReadonlyArray<string>; readonly followUp: ReadonlyArray<string> }
      | "unknown_command",
    stdinBuffer: "",
    thinkingLevel: "high",
    serviceTier: null as string | null,
    promptDisposition: true,
    currentModel: "default",
    lastSpawn: {
      args: [] as ReadonlyArray<string>,
      env: {} as NonNullable<ChildProcess.CommandOptions["env"]>,
    },
  };
  const isExtCmd = (m: unknown) => EXTENSION_CMDS.some((c) => String(m).startsWith(c));
  const scripted = Boolean(options.autoCompletePrompt || options.onPrompt || options.onSteer);

  const emit: EmitFn = Effect.fn("FakePi.emit")(function* (
    record: PiRpcRecord,
    chunkBytes?: number,
  ) {
    const bytes = new TextEncoder().encode(`${encodeJsonLine(record)}\n`);
    const size = chunkBytes ?? bytes.byteLength;
    for (let i = 0; i < bytes.byteLength; i += size)
      yield* Queue.offer(stdout, bytes.subarray(i, i + size));
  });

  const emitAll = Effect.fn("FakePi.emitAll")(function* (...records: ReadonlyArray<PiRpcRecord>) {
    for (const r of records) yield* emit(r);
  });

  const emitTurnEnd = Effect.fn("FakePi.emitTurnEnd")(function* (text?: string) {
    yield* emit(pi.agentStart);
    if (text !== undefined)
      yield* emitAll(pi.assistantStart, pi.textDelta(text), pi.assistantEnd(text));
    yield* emitAll(pi.agentEnd(), pi.settled());
  });

  const respondTo = (record: PiRpcRecord): PiRpcRecord | null => {
    const type = String(record["type"]);
    if (
      typeof record["id"] !== "string" &&
      !(type === "prompt" && (s.isStreaming !== null || s.isCompacting || scripted))
    )
      return null;
    const base: PiRpcRecord = { type: "response", id: record["id"], command: type, success: true };
    switch (type) {
      case "get_state": {
        const slash = s.currentModel.indexOf("/");
        return {
          ...base,
          data: {
            ...recordedIdleState(s.sessionFile),
            thinkingLevel: s.thinkingLevel,
            ...(s.currentModel === "default"
              ? {}
              : {
                  model: {
                    provider: s.currentModel.slice(0, slash),
                    id: s.currentModel.slice(slash + 1),
                  },
                }),
            isStreaming: s.isStreaming ?? false,
            ...queues.state.shift(),
          },
        };
      }
      case "set_model":
        s.thinkingLevel = "low";
        s.currentModel = `${String(record["provider"])}/${String(record["modelId"])}`;
        return base;
      case "set_thinking_level":
        if (s.failThinking) {
          s.failThinking = false;
          return { ...base, success: false, error: "thinking unavailable" };
        }
        s.thinkingLevel = String(record["level"]);
        return base;
      case "prompt": {
        const msg = String(record["message"] ?? "");
        if (msg.startsWith(SERVICE_TIER_CMD)) {
          s.serviceTier = msg.slice(SERVICE_TIER_CMD.length).trim() || null;
          return s.promptDisposition ? { ...base, data: { disposition: "handled" } } : base;
        }
        if (isExtCmd(msg) || (scripted && msg.startsWith("/")))
          return { ...base, data: { disposition: "handled" } };
        if (s.isCompacting) return { ...base, success: false, error: PI_COMPACTING_PROMPT_ERROR };
        if (s.isStreaming && record["streamingBehavior"] === undefined) {
          return {
            ...base,
            success: false,
            error:
              "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
          };
        }
        return s.promptDisposition && s.isStreaming
          ? { ...base, data: { disposition: "queued" } }
          : base;
      }
      case "get_available_models":
        return { ...base, data: { models: s.models } };
      case "get_commands":
        return {
          ...base,
          data: {
            commands: EXTENSION_CMDS.map((c) => ({ name: c.slice(1), source: "extension" })),
          },
        };
      case "new_session":
        s.sessionFile = `/fake/new-${++s.sessionGeneration}.jsonl`;
        s.serviceTier = null;
        return { ...base, data: { cancelled: false } };
      case "switch_session": {
        const cancelled = s.vetoSwitch;
        s.vetoSwitch = false;
        if (!cancelled) s.serviceTier = null;
        return { ...base, data: { cancelled } };
      }
      case "get_entries":
        return {
          ...base,
          data: queues.entries.shift() ?? {
            entries: s.sessionEntries ?? [],
            leafId: s.sessionEntries?.at(-1)?.id ?? null,
          },
        };
      case "get_messages":
        return { ...base, data: queues.messages.shift() ?? { messages: [] } };
      case "get_session_stats":
        return { ...base, data: queues.stats.shift() ?? {} };
      case "fork":
        if (s.sessionEntries !== undefined && s.forkFile !== undefined) {
          const i = s.sessionEntries.findIndex((e) => e.id === record["entryId"]);
          if (i === -1) return { ...base, success: false, error: "Invalid entry ID for forking" };
          s.sessionEntries = s.sessionEntries.slice(0, i);
          s.sessionFile = s.forkFile;
        }
        s.serviceTier = null;
        return { ...base, data: { text: "Hello pi", cancelled: false } };
      case "clear_queue":
        return s.clearQueue === "unknown_command"
          ? { ...base, success: false, error: "Unknown command: clear_queue" }
          : { ...base, data: s.clearQueue };
      default:
        return base;
    }
  };

  const handleStdinChunk = Effect.fn("FakePi.handleStdinChunk")(function* (chunk: Uint8Array) {
    s.stdinBuffer += new TextDecoder().decode(chunk);
    for (let nl = s.stdinBuffer.indexOf("\n"); nl !== -1; nl = s.stdinBuffer.indexOf("\n")) {
      const line = s.stdinBuffer.slice(0, nl);
      s.stdinBuffer = s.stdinBuffer.slice(nl + 1);
      if (line.length === 0) continue;
      const record = decodeJsonLine(line) as PiRpcRecord;
      if (record["type"] === "prompt" && !isExtCmd(record["message"])) {
        promptThinkingLevels.push(s.thinkingLevel);
        promptModels.push(s.currentModel);
        promptServiceTiers.push(s.serviceTier);
      }
      allRequests.push(record);
      yield* Queue.offer(requests, record);
      if (record["type"] === "get_state" && options.hangGetState !== undefined) {
        yield* Deferred.succeed(options.hangGetState, undefined);
        continue;
      }
      if (record["type"] === "get_state" && s.deferState) {
        s.deferState = false;
        s.deferredStateRequest = record;
        if (s.deferredStateStarted !== undefined) {
          yield* Deferred.succeed(s.deferredStateStarted, undefined);
          s.deferredStateStarted = undefined;
        }
        continue;
      }
      if (record["type"] === s.deferredLifecycle) {
        s.deferredLifecycle = undefined;
        continue;
      }
      if (record["type"] === "extension_ui_response") {
        if (options.onExtensionUiResponse !== undefined)
          yield* options.onExtensionUiResponse(record, emit);
        continue;
      }
      const response = respondTo(record);
      let accepted = true;
      if (response !== null) {
        const delivered =
          options.override === undefined ? response : yield* options.override(record, response);
        accepted = delivered["success"] !== false;
        yield* emit(delivered);
      }
      if (
        record["type"] === "prompt" &&
        accepted &&
        scripted &&
        !String(record["message"] ?? "").startsWith("/")
      ) {
        if (s.isStreaming && record["streamingBehavior"] === "steer") {
          if (options.onSteer !== undefined) yield* options.onSteer(record, emit);
        } else if (options.onPrompt !== undefined) {
          yield* options.onPrompt(record, emit);
        } else if (options.autoCompletePrompt) {
          s.isStreaming = true;
          yield* emitTurnEnd(`Reply to: ${String(record["message"] ?? "")}`);
          s.isStreaming = false;
        }
      } else if (record["type"] === "abort") {
        s.isStreaming = false;
        if (options.onAbort !== undefined) yield* options.onAbort(emit);
      }
    }
  });

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (ChildProcess.isStandardCommand(command)) {
        s.lastSpawn = { args: command.args.map(String), env: command.options.env ?? {} };
      }
      return makeFakeChildHandle({
        ...(exitCode === undefined
          ? {}
          : {
              exitCode: Deferred.await(exitCode),
              exitStatus: Deferred.await(exitCode).pipe(
                Effect.map((code) => ({ _tag: "Exited" as const, code })),
              ),
              isRunning: Deferred.isDone(exitCode).pipe(Effect.map((done) => !done)),
              kill: () =>
                Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(0)).pipe(
                  Effect.andThen(Queue.end(stdout)),
                  Effect.asVoid,
                ),
            }),
        stdin: Sink.forEach(handleStdinChunk),
        stdout: Stream.fromQueue(stdout),
      });
    }),
  );

  const takeRequest = Effect.fn("FakePi.takeRequest")(function* (type: string) {
    while (true) {
      const record = yield* Queue.take(requests);
      if (record["type"] === type) return record;
    }
  });

  const resolveDeferredState = Effect.fn("FakePi.resolveDeferredState")(function* (data: unknown) {
    const record = s.deferredStateRequest;
    if (record === undefined) return yield* Effect.die("No deferred get_state request pending");
    s.deferredStateRequest = undefined;
    yield* emit({ type: "response", id: record["id"], command: "get_state", success: true, data });
  });

  return {
    spawner,
    emit,
    emitAll,
    emitTurnEnd,
    takeRequest,
    resolveDeferredState,
    promptThinkingLevels,
    promptModels,
    promptServiceTiers,
    allRequests: () => allRequests,
    requestsOf: (type: string) => allRequests.filter((r) => r["type"] === type),
    lastSpawn: () => s.lastSpawn,
    closeStdout: Queue.end(stdout).pipe(Effect.asVoid),
    failNextThinking: () => void (s.failThinking = true),
    vetoNextSwitch: () => void (s.vetoSwitch = true),
    omitPromptDisposition: () => void (s.promptDisposition = false),
    setStreaming: (v: boolean) => void (s.isStreaming = v),
    setCompacting: (v: boolean) => void (s.isCompacting = v),
    setClearQueue: (v: typeof s.clearQueue) => void (s.clearQueue = v),
    queueModels: (v: ReadonlyArray<unknown>) => void (s.models = v),
    queueState: (data: Record<string, unknown>) => void queues.state.push(data),
    queueEntries: (data: unknown) => void queues.entries.push(data),
    queueMessages: (data: unknown) => void queues.messages.push(data),
    queueStats: (data: unknown) => void queues.stats.push(data),
    setSessionEntries: (entries: ReadonlyArray<FakePiSessionEntry>, file: string) => {
      s.sessionEntries = entries;
      s.forkFile = file;
    },
    deferNextState: (started?: Deferred.Deferred<void>) => {
      s.deferState = true;
      s.deferredStateStarted = started;
    },
    deferNextLifecycle: (
      type: "switch_session" | "new_session" | "fork" | "prompt" | "abort" | "set_model",
    ) => void (s.deferredLifecycle = type),
    changeNatively: (change: { readonly model?: string; readonly thinking?: string }) => {
      s.currentModel = change.model ?? s.currentModel;
      s.thinkingLevel = change.thinking ?? s.thinkingLevel;
    },
    reloadExtensions: (newSessionFile?: string) => {
      s.serviceTier = null;
      if (newSessionFile !== undefined) s.sessionFile = newSessionFile;
    },
  };
});

export type FakePi = Effect.Success<ReturnType<typeof makeFakePi>>;

export const makeSessionTreeFake = Effect.fn("FakePi.makeSessionTreeFake")(function* (options: {
  readonly initialFile: string;
  readonly forkFile: string;
  readonly header?: Record<string, unknown>;
  readonly initialSessions: ReadonlyArray<readonly [string, ReadonlyArray<FakePiSessionEntry>]>;
  readonly leafIdFor?: (file: string, entries: ReadonlyArray<FakePiSessionEntry>) => string | null;
  readonly hangSwitch?: Deferred.Deferred<void>;
  readonly persistFork?: boolean;
  /** Fails `get_entries` without `since`, as Pi's response for a long session exceeds the RPC record limit. */
  readonly oversizedFullListing?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const sessions = new Map<string, ReadonlyArray<FakePiSessionEntry>>();
  const sessionRequests: Array<{
    readonly type: "switch_session" | "fork";
    readonly file: string;
    readonly value: unknown;
  }> = [];
  const writeSession = Effect.fn("FakePi.writeSession")(function* (
    file: string,
    entries: ReadonlyArray<FakePiSessionEntry>,
  ) {
    const lines = [{ type: "session", version: 3, ...options.header }, ...entries].map((e) =>
      encodeJsonLine(e),
    );
    yield* fs.writeFileString(file, `${lines.join("\n")}\n`);
    sessions.set(file, entries);
  });
  for (const [file, entries] of options.initialSessions) yield* writeSession(file, entries);

  let liveFile = options.initialFile;
  const fake = yield* makeFakePi({
    override: Effect.fn("FakePi.sessionTreeOverride")(function* (req, res) {
      const entries = sessions.get(liveFile) ?? [];
      if (req.type === "get_state") return { ...res, data: recordedIdleState(liveFile) };
      if (req.type === "get_entries") {
        const leafId = options.leafIdFor
          ? options.leafIdFor(liveFile, entries)
          : (entries.at(-1)?.id ?? null);
        if (typeof req.since === "string") {
          const i = entries.findIndex(({ id }) => id === req.since);
          if (i === -1) return { ...res, success: false, error: `Entry not found: ${req.since}` };
          return { ...res, data: { entries: entries.slice(i + 1), leafId } };
        }
        if (options.oversizedFullListing)
          return { ...res, success: false, error: "response is larger than the limit" };
        return { ...res, data: { entries, leafId } };
      }
      if (req.type === "switch_session") {
        if (typeof req.sessionPath !== "string" || !sessions.has(req.sessionPath)) {
          return { ...res, success: false, error: "Session not found" };
        }
        liveFile = req.sessionPath;
        sessionRequests.push({ type: "switch_session", file: liveFile, value: liveFile });
        if (options.hangSwitch !== undefined) {
          yield* Deferred.succeed(options.hangSwitch, undefined);
          return yield* Effect.never;
        }
        return { ...res, data: { cancelled: false } };
      }
      if (req.type === "fork") {
        const target = entries.find(({ id }) => id === req.entryId);
        if (target === undefined)
          return { ...res, success: false, error: "Invalid entry ID for forking" };
        sessionRequests.push({ type: "fork", file: liveFile, value: req.entryId });
        const path: Array<FakePiSessionEntry> = [];
        for (let parentId = target.parentId; parentId !== null;) {
          const entry = entries.find(({ id }) => id === parentId)!;
          path.unshift(entry);
          parentId = entry.parentId;
        }
        // Like Pi, drop labels from the path and re-add them with new ids at the leaf.
        const branch: Array<FakePiSessionEntry> = [];
        for (const e of path.filter(({ type }) => type !== "label"))
          branch.push({ ...e, parentId: branch.at(-1)?.id ?? null });
        for (const e of path.filter(({ type }) => type === "label"))
          branch.push({ ...e, id: `${e.id}-copy`, parentId: branch.at(-1)?.id ?? null });
        if (options.persistFork) yield* writeSession(options.forkFile, branch).pipe(Effect.orDie);
        else sessions.set(options.forkFile, branch);
        liveFile = options.forkFile;
        return { ...res, data: { cancelled: false } };
      }
      return res;
    }),
  });
  return { fake, sessions, sessionRequests, liveFile: () => liveFile };
});

export const makeFakePiAdapter = Effect.fn("FakePi.makeAdapter")(function* (
  fake: FakePi,
  options: {
    readonly instanceId?: ProviderInstanceId;
    readonly forkFake?: FakePi;
    readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly continuationRequests?: PiAdapterOptions["continuationRequests"];
  } = {},
) {
  const instanceId = options.instanceId ?? PI_INSTANCE_ID;
  const config = { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] };
  const spawner =
    options.spawner ??
    (options.forkFake === undefined
      ? fake.spawner
      : ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args.includes("--fork")
            ? options.forkFake!.spawner.spawn(command)
            : fake.spawner.spawn(command),
        ));
  if (options.continuationRequests !== undefined) {
    return yield* PiAdapterDriver.create({
      instanceId,
      displayName: undefined,
      enabled: true,
      environment: [],
      config,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
        ...options.continuationRequests,
        take: Effect.never,
      }),
    );
  }
  return yield* makePiAdapter({ instanceId, settings: config, environment: {} }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
});
