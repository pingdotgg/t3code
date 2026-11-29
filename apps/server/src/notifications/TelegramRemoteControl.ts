import {
  CommandId,
  MessageId,
  isListedThreadLineage,
  isSecretReference,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type ProjectId,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type TelegramChatSummary,
  TelegramRequestError,
  type TelegramRemoteLink,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import { BotService } from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  TelegramBotApi,
  type TelegramInlineKeyboard,
  type TelegramRemoteUpdate,
} from "./TelegramBotApi.ts";
import { TelegramTokenStore } from "./TelegramTokenStore.ts";

const REGISTRY_LIMIT = 1_000;
const POLL_TIMEOUT_SECONDS = 25;
const RECHECK_SECONDS = 5;
const FIRST_BACKOFF_SECONDS = 5;
const REPEATED_BACKOFF_SECONDS = 30;
const THREADS_LIST_LIMIT = 10;
const RUNS_LIST_LIMIT = 10;
const BOTS_LIST_LIMIT = 20;
const COMMAND_EXPIRY_SECONDS = 300;
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const PAIRING_FAILURE_LIMIT = 5;
const RATE_LIMIT_ACTIONS = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const OffsetStateJson = Schema.fromJsonString(
  Schema.Struct({ botId: Schema.String, offset: Schema.Number }),
);
const decodeOffsetState = Schema.decodeUnknownOption(OffsetStateJson);
const encodeOffsetState = Schema.encodeSync(OffsetStateJson);
const encodeAuditLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const NON_APPROVAL_KINDS = new Set(["dynamic_tool_call", "user_input", "auth_refresh"]);

// Mirrors apps/web ComposerPendingApprovalActions DEFAULT_APPROVAL_OPTIONS.
const DEFAULT_APPROVAL_OPTIONS = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "acceptForSession", label: "Always allow this session" },
  { decision: "accept", label: "Approve" },
] as const;

const HELP_TEXT = [
  "Reply to one of my thread messages to send text to that thread; if the thread is asking a question, your reply answers it.",
  "Buttons under a message approve, answer, or stop directly.",
  "Commands: /threads lists running or waiting threads. /runs lists recent bot runs. /status shows what is happening. /bots lists your bots. /run <bot> <prompt> starts a bot. /stop as a reply to a thread message stops it. /off turns remote control off. /help shows this text.",
].join("\n");

type CallbackEntry =
  | {
      readonly kind: "approval";
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly requestId: RuntimeRequestId;
      readonly decisions: ReadonlyArray<ProviderApprovalDecision>;
    }
  | {
      readonly kind: "input";
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly requestId: RuntimeRequestId;
      readonly questionId: string;
      readonly values: ReadonlyArray<string>;
    }
  | {
      readonly kind: "stop";
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
    };

export interface TelegramRemoteThreadContext {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}

interface PairingCode {
  readonly code: string;
  readonly expiresAtMs: number;
  failures: number;
}

export class TelegramRemoteControl extends Context.Service<
  TelegramRemoteControl,
  {
    /** Keyboard for a thread notification, or undefined when remote control is off. */
    readonly keyboardFor: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly request: OrchestrationV2PendingRuntimeRequestSummary | null;
      readonly running: boolean;
    }) => Effect.Effect<TelegramInlineKeyboard | undefined>;
    /** Map a bot message back to its thread so replies reach it. */
    readonly remember: (messageId: number, context: TelegramRemoteThreadContext) => void;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Chats the poller has seen, and whether it is active. Detect must use this while active: a concurrent getUpdates would 409 the poller. */
    readonly detectedChats: Effect.Effect<{
      readonly active: boolean;
      readonly chats: ReadonlyArray<TelegramChatSummary>;
    }>;
    /** Mint a single-use pairing code, valid ten minutes. Fails while remote control is off or tokenless. */
    readonly createPairingCode: Effect.Effect<
      { readonly code: string; readonly expiresAt: string; readonly botUsername: string | null },
      TelegramRequestError
    >;
    readonly remoteStatus: Effect.Effect<{
      readonly polling: boolean;
      readonly botUsername: string | null;
      readonly tokenStorage: "keychain" | "file" | "external" | "none";
    }>;
  }
>()("simplycode/notifications/TelegramRemoteControl") {}

const rememberBounded = <K, V>(map: Map<K, V>, key: K, value: V): void => {
  map.delete(key);
  map.set(key, value);
  if (map.size > REGISTRY_LIMIT) {
    map.delete(map.keys().next().value!);
  }
};

const chatTitle = (chat: {
  title?: string | undefined;
  username?: string | undefined;
  first_name?: string | undefined;
  last_name?: string | undefined;
  id: string | number;
}): string => {
  const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ").trim();
  return chat.title ?? chat.username ?? (name === "" ? String(chat.id) : name);
};

const actorName = (from: { first_name?: string | undefined; username?: string | undefined }) =>
  from.first_name ?? (from.username !== undefined ? `@${from.username}` : "Someone");

const failureReason = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error);
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > 200 ? `${clean.slice(0, 199)}…` : clean;
};

const botIdOfToken = (token: string): string => token.split(":")[0] ?? "";

export const make = Effect.gen(function* () {
  const api = yield* TelegramBotApi;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const bots = yield* BotService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tokenStoreOption = yield* Effect.serviceOption(TelegramTokenStore);

  const messageThreads = new Map<number, TelegramRemoteThreadContext>();
  const callbacks = new Map<string, CallbackEntry>();
  const seenChats = new Map<string, TelegramChatSummary>();
  const pollingActive = yield* Ref.make(false);
  const pairingCodeRef = yield* Ref.make<PairingCode | null>(null);
  // userId -> timestamps of failed pairing attempts inside the 10-minute window.
  const pairFailures = new Map<string, Array<number>>();
  // userId -> timestamps of actions inside the rolling minute.
  const actionLog = new Map<string, Array<number>>();
  const rateLimitNotified = new Set<string>();
  let usernameCache: { token: string; username: string | null } | null = null;

  const auditPath = path.join(config.logsDir, "telegram-remote-control.ndjson");
  const statePath = path.join(config.stateDir, "telegram-remote-control.json");

  // Audit lines never carry the token or message text, and a write failure must
  // never break handling — warnings only.
  const audit = Effect.fn("TelegramRemoteControl.audit")(function* (
    entry: Record<string, unknown>,
  ) {
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(config.logsDir, { recursive: true });
      if (yield* fs.exists(auditPath)) {
        const info = yield* fs.stat(auditPath);
        if (info.size > AUDIT_ROTATE_BYTES) {
          yield* fs.rename(auditPath, `${auditPath}.1`).pipe(Effect.ignore);
        }
      }
      const at = DateTime.formatIso(yield* DateTime.now);
      const line = encodeAuditLine({ at, ...entry });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(auditPath, { flag: "a" });
          yield* file.writeAll(new TextEncoder().encode(`${line}\n`));
        }),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("telegram remote control audit write failed", {
          detail: failureReason(error),
        }),
      ),
    );
  });

  const readTelegramSettings = Effect.map(
    serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
    (settings) => (settings === null ? null : settings.telegramNotifications),
  );

  // Pairing may run before any chat is chosen, so the configured chatId is not required here.
  const readCredentials = Effect.gen(function* () {
    const telegram = yield* readTelegramSettings;
    if (telegram === null || !telegram.enabled || !telegram.remoteControl) return null;
    const token = yield* requireSettingsSecret(secretResolver, telegram.botToken).pipe(
      Effect.orElseSucceed(() => ""),
    );
    if (token.trim() === "") return null;
    return {
      token: Redacted.make(token.trim()),
      links: telegram.remoteControlLinks,
    };
  });

  const botUsername = Effect.fn("TelegramRemoteControl.botUsername")(function* (
    token: Redacted.Redacted,
  ) {
    const plain = Redacted.value(token);
    if (usernameCache !== null && usernameCache.token === plain) {
      return usernameCache.username;
    }
    const result = yield* api.getMe({ token }).pipe(Effect.result);
    const username = Result.isSuccess(result) ? (result.success.username ?? null) : null;
    usernameCache = { token: plain, username };
    return username;
  });

  const mintToken = Effect.map(random.randomBytes(9), (bytes) =>
    Buffer.from(bytes).toString("base64url"),
  );

  const mintCommandId = Effect.map(random.uuidV4(), (id) => CommandId.make(`telegram:${id}`));

  const registerCallback = (entry: CallbackEntry) =>
    Effect.map(mintToken, (token) => {
      callbacks.set(token, entry);
      if (callbacks.size > REGISTRY_LIMIT) {
        callbacks.delete(callbacks.keys().next().value!);
      }
      return token;
    });

  const readApprovalOptions = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    threads.getThreadProjection(threadId).pipe(
      Effect.map((projection) => {
        const item = projection.turnItems.find(
          (turnItem) => turnItem.type === "approval_request" && turnItem.requestId === requestId,
        );
        return item !== undefined && item.type === "approval_request" && item.options !== undefined
          ? item.options
          : null;
      }),
      Effect.orElseSucceed(() => null),
    );

  const readInputQuestions = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    threads.getThreadProjection(threadId).pipe(
      Effect.map((projection) => {
        const item = projection.turnItems.find(
          (turnItem) => turnItem.type === "user_input_request" && turnItem.requestId === requestId,
        );
        return item !== undefined && item.type === "user_input_request" ? item.questions : null;
      }),
      Effect.orElseSucceed(() => null),
    );

  const readShell = (threadId: ThreadId) =>
    threads.getAgentAwarenessSnapshot(threadId).pipe(
      Effect.map((snapshot) => snapshot.threads[0] ?? null),
      Effect.orElseSucceed(() => null),
    );

  // A thread owned by an "ask"-mode bot must never offer acceptAlways: a
  // persistent rule would bypass the bot's always-ask mode.
  const botApprovalModeFor = Effect.fn("TelegramRemoteControl.botApprovalModeFor")(function* (
    threadId: ThreadId,
  ) {
    const snapshot = yield* threads.getShellSnapshot().pipe(Effect.orElseSucceed(() => null));
    const shell = snapshot?.threads.find((entry) => entry.id === threadId) ?? null;
    const tag = shell?.tags?.find((entry) => entry.startsWith("bot:"));
    if (tag === undefined) return null;
    const botId = tag.slice("bot:".length);
    const list = yield* bots.list({}).pipe(Effect.orElseSucceed(() => null));
    const bot = list?.bots.find((entry) => entry.id === botId);
    return bot?.approvalMode ?? null;
  });

  const stopButtonRow = (threadId: ThreadId, projectId: ProjectId) =>
    Effect.map(registerCallback({ kind: "stop", threadId, projectId }), (token) => [
      { text: "⏹ Stop", callback_data: `s:${token}` },
    ]);

  const keyboardFor: TelegramRemoteControl["Service"]["keyboardFor"] = Effect.fn(
    "TelegramRemoteControl.keyboardFor",
  )(function* (input) {
    const telegram = yield* readTelegramSettings;
    if (telegram === null || !telegram.remoteControl) return undefined;
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    const request = input.request;
    let actionable = false;
    if (request !== null && !NON_APPROVAL_KINDS.has(request.kind)) {
      const readOptions = (yield* readApprovalOptions(input.threadId, request.id)) ?? [
        ...DEFAULT_APPROVAL_OPTIONS,
      ];
      const mode = yield* botApprovalModeFor(input.threadId);
      const options =
        mode === "ask"
          ? readOptions.filter((option) => option.decision !== "acceptAlways")
          : readOptions;
      const decisions = options.map((option) => option.decision);
      const token = yield* registerCallback({
        kind: "approval",
        threadId: input.threadId,
        projectId: input.projectId,
        requestId: request.id,
        decisions,
      });
      for (const [index, option] of options.entries()) {
        rows.push([
          {
            text: `${"warning" in option && option.warning !== undefined ? "⚠️ " : ""}${option.label}`,
            callback_data: `a:${token}:${index}`,
          },
        ]);
      }
      actionable = true;
    } else if (request !== null && request.kind === "user_input" && request.userOnly !== true) {
      const questions = yield* readInputQuestions(input.threadId, request.id);
      const question = questions?.length === 1 ? questions[0] : undefined;
      if (
        question !== undefined &&
        question.multiSelect !== true &&
        question.options.length >= 1 &&
        question.options.length <= 8
      ) {
        const values = question.options.map((option) => option.value ?? option.label);
        const token = yield* registerCallback({
          kind: "input",
          threadId: input.threadId,
          projectId: input.projectId,
          requestId: request.id,
          questionId: question.id,
          values,
        });
        for (const [index, option] of question.options.entries()) {
          rows.push([{ text: option.label, callback_data: `o:${token}:${index}` }]);
        }
        actionable = true;
      }
    }
    if (actionable || input.running) {
      rows.push(yield* stopButtonRow(input.threadId, input.projectId));
    }
    return rows.length > 0 ? { inline_keyboard: rows } : undefined;
  });

  const remember: TelegramRemoteControl["Service"]["remember"] = (messageId, context) => {
    rememberBounded(messageThreads, messageId, context);
  };

  const sendReply = (
    token: Redacted.Redacted,
    chatId: string,
    text: string,
    replyToMessageId?: number,
  ) =>
    api
      .sendMessage({
        token,
        chatId,
        text,
        ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      })
      .pipe(Effect.ignore);

  // Every guard below funnels here: the user gets one sentence, the loop survives.
  const guarded = <E>(
    token: Redacted.Redacted,
    chatId: string,
    replyToMessageId: number | undefined,
    effect: Effect.Effect<void, E>,
  ) =>
    effect.pipe(
      Effect.catch((error) =>
        sendReply(token, chatId, `Couldn't do that: ${failureReason(error)}`, replyToMessageId),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("telegram remote control update failed", {
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const pendingRequest = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    threads.getThreadProjection(threadId).pipe(
      Effect.map((projection) => {
        const request = projection.runtimeRequests.find((entry) => entry.id === requestId);
        return request !== undefined && request.status === "pending" ? request : null;
      }),
    );

  const clearKeyboard = (token: Redacted.Redacted, chatId: string, messageId: number) =>
    api
      .editMessageReplyMarkup({
        token,
        chatId,
        messageId,
        replyMarkup: null,
      })
      .pipe(Effect.ignore);

  const handleCallbackQuery = Effect.fn("TelegramRemoteControl.handleCallbackQuery")(function* (
    token: Redacted.Redacted,
    chatId: string,
    auditBase: Record<string, unknown>,
    query: NonNullable<TelegramRemoteUpdate["callback_query"]>,
  ) {
    const data = query.data ?? "";
    const messageId = query.message?.message_id;
    const answer = (text: string) =>
      api
        .answerCallbackQuery({
          token,
          callbackQueryId: query.id,
          text,
        })
        .pipe(Effect.ignore);
    const [prefix, callbackToken, indexText] = data.split(":");
    const entry = callbackToken !== undefined ? callbacks.get(callbackToken) : undefined;
    if (
      entry === undefined ||
      (prefix === "a" && entry.kind !== "approval") ||
      (prefix === "o" && entry.kind !== "input") ||
      (prefix === "s" && entry.kind !== "stop")
    ) {
      yield* answer("That button is no longer valid.");
      return;
    }
    const name = actorName(query.from ?? {});
    if (entry.kind === "stop") {
      const commandId = yield* mintCommandId;
      yield* threads.interruptThread({
        projectId: entry.projectId,
        commandId,
        threadId: entry.threadId,
      });
      yield* audit({ ...auditBase, event: "stop", threadId: entry.threadId });
      yield* answer("Stopping…");
      if (messageId !== undefined) {
        yield* clearKeyboard(token, chatId, messageId);
        yield* sendReply(token, chatId, `${name} asked to stop this thread.`, messageId);
      }
      return;
    }
    const request = yield* pendingRequest(entry.threadId, entry.requestId);
    if (request === null) {
      yield* answer("Already answered in SimplyCode");
      if (messageId !== undefined) {
        yield* clearKeyboard(token, chatId, messageId);
      }
      return;
    }
    const index = Number.parseInt(indexText ?? "", 10);
    if (entry.kind === "approval") {
      const decision = entry.decisions[index];
      if (decision === undefined) {
        yield* answer("That button is no longer valid.");
        return;
      }
      const commandId = yield* mintCommandId;
      yield* threads.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId: entry.threadId,
        requestId: entry.requestId,
        decision,
      });
      yield* audit({
        ...auditBase,
        event: "approval",
        threadId: entry.threadId,
        requestId: entry.requestId,
        decision,
      });
      const word =
        decision === "accept" || decision === "acceptForSession"
          ? "Approved"
          : decision === "decline"
            ? "Declined"
            : decision === "cancel"
              ? "Cancelled"
              : "Answered";
      yield* answer(word);
      if (messageId !== undefined) {
        yield* clearKeyboard(token, chatId, messageId);
        yield* sendReply(token, chatId, `${name}: ${word.toLowerCase()} this request.`, messageId);
      }
      return;
    }
    const value = entry.values[index];
    if (value === undefined) {
      yield* answer("That button is no longer valid.");
      return;
    }
    const commandId = yield* mintCommandId;
    yield* threads.dispatch({
      type: "runtime-request.respond",
      commandId,
      threadId: entry.threadId,
      requestId: entry.requestId,
      answers: { [entry.questionId]: value },
    });
    yield* audit({
      ...auditBase,
      event: "input_answer",
      threadId: entry.threadId,
      requestId: entry.requestId,
    });
    yield* answer("Answered");
    if (messageId !== undefined) {
      yield* clearKeyboard(token, chatId, messageId);
      yield* sendReply(token, chatId, `${name} answered: ${value}`, messageId);
    }
  });

  const handleThreadReply = Effect.fn("TelegramRemoteControl.handleThreadReply")(function* (
    token: Redacted.Redacted,
    chatId: string,
    auditBase: Record<string, unknown>,
    context: TelegramRemoteThreadContext,
    text: string,
    replyToMessageId: number,
  ) {
    const shell = yield* readShell(context.threadId);
    const pending = shell?.pendingRuntimeRequest ?? null;
    if (pending !== null && pending.kind === "user_input" && pending.userOnly !== true) {
      const questions = yield* readInputQuestions(context.threadId, pending.id);
      if (questions === null || questions.length !== 1) {
        yield* sendReply(
          token,
          chatId,
          "This question needs the SimplyCode app.",
          replyToMessageId,
        );
        return;
      }
      const question = questions[0]!;
      const trimmed = text.trim();
      // The small subset of resolvePendingUserInputAnswer a plain text reply can express.
      const exact =
        question.options.find((option) => option.value === text) ??
        question.options.find(
          (option) => option.value === undefined && option.label.trim() === trimmed,
        );
      let answer: string | ReadonlyArray<string> | null = null;
      if (exact !== undefined) {
        const value = exact.value ?? exact.label;
        answer = question.multiSelect === true ? [value] : value;
      } else if (question.allowCustomAnswer !== false && trimmed.length > 0) {
        answer = question.multiSelect === true ? [trimmed] : trimmed;
      }
      if (answer === null) {
        yield* sendReply(
          token,
          chatId,
          "Couldn't do that: the reply matches no option and custom answers are off",
          replyToMessageId,
        );
        return;
      }
      const commandId = yield* mintCommandId;
      yield* threads.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId: context.threadId,
        requestId: pending.id,
        answers: { [question.id]: answer },
      });
      yield* audit({
        ...auditBase,
        event: "input_answer",
        threadId: context.threadId,
        requestId: pending.id,
      });
      yield* sendReply(token, chatId, "Answered.", replyToMessageId);
      return;
    }
    if (pending !== null && pending.kind === "user_input") {
      yield* sendReply(token, chatId, "This question needs the SimplyCode app.", replyToMessageId);
      return;
    }
    const commandId = yield* mintCommandId;
    yield* threads.sendToThread({
      projectId: context.projectId,
      commandId,
      threadId: context.threadId,
      messageId: MessageId.make(`telegram-message:${commandId}`),
      text,
      attachments: [],
      mode: "auto",
      createdBy: "user",
      creationSource: "server",
    });
    yield* audit({
      ...auditBase,
      event: "thread_reply",
      threadId: context.threadId,
      textLength: text.length,
    });
    const title = shell?.title ?? "the thread";
    yield* sendReply(token, chatId, `Sent to ${title}.`, replyToMessageId);
  });

  const threadStatus = (thread: {
    pendingRuntimeRequest: OrchestrationV2PendingRuntimeRequestSummary | null;
    activeRunId: string | null;
  }) =>
    thread.pendingRuntimeRequest !== null
      ? thread.pendingRuntimeRequest.kind === "user_input"
        ? "Needs input"
        : "Needs approval"
      : thread.activeRunId !== null
        ? "Running"
        : "Idle";

  // One message per thread, remembered, with the same keyboard rules as notifications.
  const sendThreadCards = Effect.fn("TelegramRemoteControl.sendThreadCards")(function* (
    token: Redacted.Redacted,
    chatId: string,
    candidates: ReadonlyArray<{
      readonly id: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly pendingRuntimeRequest: OrchestrationV2PendingRuntimeRequestSummary | null;
      readonly activeRunId: string | null;
      readonly tags?: ReadonlyArray<string> | undefined;
    }>,
  ) {
    const projectList = yield* projects.snapshot.pipe(
      Effect.map((state) => state.projects),
      Effect.orElseSucceed(() => []),
    );
    const botList = yield* bots.list({}).pipe(Effect.orElseSucceed(() => null));
    const projectTitle = (projectId: ProjectId) =>
      projectList.find((project) => project.id === projectId)?.title ?? "Project";
    for (const thread of candidates) {
      const botTag = thread.tags?.find((tag) => tag.startsWith("bot:"));
      const botName =
        botTag !== undefined
          ? (botList?.bots.find((bot) => bot.id === botTag.slice("bot:".length))?.name ?? null)
          : null;
      const label =
        botName !== null
          ? `${botName} · ${projectTitle(thread.projectId)}`
          : projectTitle(thread.projectId);
      const replyMarkup = yield* keyboardFor({
        threadId: thread.id,
        projectId: thread.projectId,
        request: thread.pendingRuntimeRequest,
        running: thread.activeRunId !== null,
      });
      const sent = yield* api.sendMessage({
        token,
        chatId,
        text: `${threadStatus(thread)} · ${label} · ${thread.title}`,
        ...(replyMarkup !== undefined ? { replyMarkup } : {}),
      });
      remember(sent.messageId, { threadId: thread.id, projectId: thread.projectId });
    }
  });

  const listThreads = Effect.fn("TelegramRemoteControl.listThreads")(function* (
    token: Redacted.Redacted,
    chatId: string,
  ) {
    const snapshot = yield* threads.getShellSnapshot();
    const candidates = snapshot.threads
      .filter(
        (thread) =>
          thread.archivedAt === null &&
          isListedThreadLineage(thread.lineage) &&
          (thread.pendingRuntimeRequest !== null || thread.activeRunId !== null),
      )
      .slice(0, THREADS_LIST_LIMIT);
    if (candidates.length === 0) {
      yield* sendReply(token, chatId, "Nothing is running or waiting on you.");
      return;
    }
    yield* sendThreadCards(token, chatId, candidates);
  });

  const listRuns = Effect.fn("TelegramRemoteControl.listRuns")(function* (
    token: Redacted.Redacted,
    chatId: string,
  ) {
    const snapshot = yield* threads.getShellSnapshot();
    const candidates = snapshot.threads
      .filter(
        (thread) =>
          thread.archivedAt === null &&
          isListedThreadLineage(thread.lineage) &&
          (thread.tags ?? []).some((tag) => tag.startsWith("bot:")),
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, RUNS_LIST_LIMIT);
    if (candidates.length === 0) {
      yield* sendReply(token, chatId, "No bot runs yet.");
      return;
    }
    yield* sendThreadCards(token, chatId, candidates);
  });

  const sendStatus = Effect.fn("TelegramRemoteControl.sendStatus")(function* (
    token: Redacted.Redacted,
    chatId: string,
  ) {
    const snapshot = yield* threads.getShellSnapshot();
    let running = 0;
    let approvals = 0;
    let inputs = 0;
    for (const thread of snapshot.threads) {
      if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) continue;
      if (thread.pendingRuntimeRequest !== null) {
        if (thread.pendingRuntimeRequest.kind === "user_input") inputs += 1;
        else approvals += 1;
      } else if (thread.activeRunId !== null) {
        running += 1;
      }
    }
    const botList = yield* bots.list({}).pipe(Effect.orElseSucceed(() => null));
    const enabled = botList?.bots.filter((bot) => bot.enabled).length ?? 0;
    yield* sendReply(
      token,
      chatId,
      [
        "Remote control is on.",
        `${running} running · ${approvals} waiting for approval · ${inputs} waiting for input.`,
        `${enabled} bots enabled.`,
      ].join("\n"),
    );
  });

  const listBots = Effect.fn("TelegramRemoteControl.listBots")(function* (
    token: Redacted.Redacted,
    chatId: string,
  ) {
    const botList = yield* bots.list({}).pipe(Effect.orElseSucceed(() => null));
    const all = botList?.bots ?? [];
    if (all.length === 0) {
      yield* sendReply(token, chatId, "No bots yet. Create one in SimplyCode.");
      return;
    }
    const lines = all
      .slice(0, BOTS_LIST_LIMIT)
      .map(
        (bot) =>
          `${bot.name} · ${bot.id} · ${bot.enabled ? "enabled" : "disabled"} · ${bot.approvalMode}`,
      );
    yield* sendReply(token, chatId, lines.join("\n"));
  });

  const runBot = Effect.fn("TelegramRemoteControl.runBot")(function* (
    token: Redacted.Redacted,
    chatId: string,
    auditBase: Record<string, unknown>,
    message: NonNullable<TelegramRemoteUpdate["message"]>,
    args: string,
  ) {
    const botList = yield* bots.list({}).pipe(Effect.orElseSucceed(() => null));
    const all = botList?.bots ?? [];
    const reply = (text: string) => sendReply(token, chatId, text, message.message_id);
    if (args.trim() === "") {
      yield* reply("Usage: /run <bot> <prompt>");
      return;
    }
    // The bot id never contains spaces; names may, so match the longest name prefix.
    const firstToken = args.trimStart().split(/\s/)[0] ?? "";
    let bot = all.find((entry) => entry.id === firstToken) ?? null;
    let prompt = bot !== null ? args.trimStart().slice(firstToken.length).trim() : "";
    if (bot === null) {
      const lowered = args.trim().toLowerCase();
      const byName = all
        .filter(
          (entry) =>
            lowered === entry.name.toLowerCase() ||
            lowered.startsWith(`${entry.name.toLowerCase()} `),
        )
        .sort((a, b) => b.name.length - a.name.length)[0];
      if (byName !== undefined) {
        bot = byName;
        prompt = args.trim().slice(byName.name.length).trim();
      }
    }
    if (bot === null) {
      yield* reply(`Unknown bot: ${firstToken}`);
      return;
    }
    if (!bot.enabled) {
      yield* reply(`${bot.name} is disabled.`);
      return;
    }
    if (prompt === "") {
      yield* reply("Give the bot something to do: /run <bot> <prompt>");
      return;
    }
    // Derived from the update itself, so a replayed update after a restart
    // cannot launch the same run twice (runNow is idempotent on commandId).
    const commandId = CommandId.make(`telegram-${chatId}-${message.message_id}`);
    const result = yield* bots.runNow({ id: bot.id, prompt, commandId }).pipe(Effect.result);
    if (Result.isFailure(result)) {
      yield* reply(`Couldn't do that: ${failureReason(result.failure)}`);
      return;
    }
    const threadId = result.success.threadId;
    const shell = yield* readShell(threadId);
    const title = shell?.title ?? "run";
    yield* audit({ ...auditBase, event: "run", botId: bot.id, threadId });
    const replyMarkup = yield* keyboardFor({
      threadId,
      projectId: bot.projectId,
      request: null,
      running: true,
    });
    const sent = yield* api.sendMessage({
      token,
      chatId,
      text: `Started ${bot.name}: ${title}`,
      replyToMessageId: message.message_id,
      ...(replyMarkup !== undefined ? { replyMarkup } : {}),
    });
    remember(sent.messageId, { threadId, projectId: bot.projectId });
  });

  const turnOff = Effect.fn("TelegramRemoteControl.turnOff")(function* (
    token: Redacted.Redacted,
    chatId: string,
    auditBase: Record<string, unknown>,
    replyToMessageId: number,
  ) {
    yield* serverSettings.updateSettings({ telegramNotifications: { remoteControl: false } });
    yield* audit({ ...auditBase, event: "off" });
    yield* sendReply(
      token,
      chatId,
      "Remote control is off. Turn it back on in SimplyCode settings.",
      replyToMessageId,
    );
  });

  const mintPairingCode = Effect.gen(function* () {
    const bytes = yield* random.randomBytes(8);
    let code = "";
    for (const byte of bytes) {
      code += PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length];
    }
    return code;
  });

  const createPairingCode: TelegramRemoteControl["Service"]["createPairingCode"] = Effect.gen(
    function* () {
      const credentials = yield* readCredentials;
      if (credentials === null) {
        return yield* new TelegramRequestError({
          message: "Turn on Telegram remote control with a bot token first.",
        });
      }
      const code = yield* mintPairingCode;
      const now = yield* DateTime.now;
      const expiresAtMs = now.epochMilliseconds + PAIRING_CODE_TTL_MS;
      yield* Ref.set(pairingCodeRef, { code, expiresAtMs, failures: 0 });
      const username = yield* botUsername(credentials.token);
      return {
        code,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
        botUsername: username,
      };
    },
  );

  const handlePairing = Effect.fn("TelegramRemoteControl.handlePairing")(function* (
    token: Redacted.Redacted,
    chatId: string,
    userId: string,
    userName: string,
    chat: NonNullable<TelegramRemoteUpdate["message"]>["chat"],
    text: string,
    replyToMessageId: number,
  ) {
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    // Per-user brute force limit: 5 failed attempts per 10 minutes, then ignored.
    const failures = (pairFailures.get(userId) ?? []).filter(
      (at) => nowMs - at < PAIRING_CODE_TTL_MS,
    );
    if (failures.length >= PAIRING_FAILURE_LIMIT) {
      pairFailures.set(userId, failures);
      return;
    }
    const code = text
      .replace(/^\/pair(@\S+)?\s*/i, "")
      .trim()
      .toUpperCase();
    const active = yield* Ref.get(pairingCodeRef);
    const valid =
      active !== null && active.expiresAtMs > nowMs && code !== "" && code === active.code;
    if (!valid) {
      failures.push(nowMs);
      pairFailures.set(userId, failures);
      if (active !== null) {
        const failures = active.failures + 1;
        // Too many wrong guesses from anyone: this code is dead.
        yield* Ref.set(
          pairingCodeRef,
          failures >= PAIRING_FAILURE_LIMIT ? null : { ...active, failures },
        );
        if (failures >= PAIRING_FAILURE_LIMIT) {
          yield* audit({ event: "pair_locked", chatId, userId, userName });
        }
      }
      yield* audit({ event: "pair_failed", chatId, userId, userName });
      yield* sendReply(token, chatId, "Invalid or expired code.", replyToMessageId);
      return;
    }
    const telegram = yield* readTelegramSettings;
    if (telegram === null) return;
    const already = telegram.remoteControlLinks.some(
      (link) => link.userId === userId && link.chatId === chatId,
    );
    // Single use whether or not the pair was already linked.
    yield* Ref.set(pairingCodeRef, null);
    if (!already) {
      const link: TelegramRemoteLink = {
        userId,
        chatId,
        userName,
        chatTitle: chatTitle(chat),
        linkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      };
      yield* serverSettings.updateSettings({
        telegramNotifications: {
          remoteControlLinks: [...telegram.remoteControlLinks, link],
          // Pairing usually happens before a notification chat is chosen.
          ...(telegram.chatId.trim() === "" ? { chatId } : {}),
        },
      });
    }
    yield* audit({ event: "paired", chatId, userId, userName });
    yield* sendReply(
      token,
      chatId,
      already
        ? `Already linked: ${userName}.`
        : `Linked ${userName}. You can now control SimplyCode from this chat.`,
      replyToMessageId,
    );
  });

  const rememberChat = (chat: {
    id: string | number;
    type: string;
    title?: string | undefined;
    username?: string | undefined;
    first_name?: string | undefined;
    last_name?: string | undefined;
  }) => {
    const id = String(chat.id);
    seenChats.delete(id);
    seenChats.set(id, { id, title: chatTitle(chat), type: chat.type });
  };

  const handleMessage = Effect.fn("TelegramRemoteControl.handleMessage")(function* (
    token: Redacted.Redacted,
    links: ReadonlyArray<TelegramRemoteLink>,
    message: NonNullable<TelegramRemoteUpdate["message"]>,
  ) {
    const text = message.text?.trim() ?? "";
    if (text === "") return;
    const chatId = String(message.chat.id);
    const userId = message.from !== undefined ? String(message.from.id) : "";
    const userName = actorName(message.from ?? {});
    const auditBase = { chatId, userId, userName };
    const replyTo = message.reply_to_message?.message_id;
    const context = replyTo !== undefined ? messageThreads.get(replyTo) : undefined;

    // Pairing is the only door open to unlinked users.
    if (/^\/pair/i.test(text)) {
      yield* guarded(
        token,
        chatId,
        message.message_id,
        handlePairing(token, chatId, userId, userName, message.chat, text, message.message_id).pipe(
          Effect.asVoid,
        ),
      );
      return;
    }

    const linked = links.some((link) => link.userId === userId && link.chatId === chatId);
    if (!linked) {
      // Strangers are ignored silently; the denial only hits the audit log.
      if (text.startsWith("/") || context !== undefined) {
        yield* audit({ ...auditBase, event: "denied" });
      }
      return;
    }

    // Non-actionable group chatter counts nothing and gets nothing: only
    // commands, replies to bot messages, and anything in a private chat are
    // actions. This check must come before expiry and rate limiting so
    // ordinary talk never burns the budget.
    const actionable =
      text.startsWith("/") || context !== undefined || message.chat.type === "private";
    if (!actionable) return;

    // Commands older than five minutes never execute; they expired while we
    // were down. Expired messages do not consume rate-limit budget either.
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    if (message.date !== undefined) {
      const nowSec = Math.floor(nowMs / 1000);
      if (nowSec - message.date > COMMAND_EXPIRY_SECONDS) {
        yield* audit({ ...auditBase, event: "expired" });
        yield* sendReply(
          token,
          chatId,
          "This command expired while SimplyCode was offline; send it again.",
          message.message_id,
        );
        return;
      }
    }

    // Rolling-window rate limit: 20 actions per minute per user.
    const recent = (actionLog.get(userId) ?? []).filter((at) => nowMs - at < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= RATE_LIMIT_ACTIONS) {
      actionLog.set(userId, recent);
      if (!rateLimitNotified.has(userId)) {
        rateLimitNotified.add(userId);
        yield* audit({ ...auditBase, event: "rate_limited" });
        yield* sendReply(token, chatId, "Too many commands; wait a minute.", message.message_id);
      }
      return;
    }
    rateLimitNotified.delete(userId);
    recent.push(nowMs);
    actionLog.set(userId, recent);

    const run = <E>(command: string, effect: Effect.Effect<void, E>) =>
      guarded(
        token,
        chatId,
        message.message_id,
        Effect.andThen(audit({ ...auditBase, event: "command", command }), effect),
      );

    if (/^\/threads/i.test(text)) {
      yield* run("threads", listThreads(token, chatId));
      return;
    }
    if (/^\/runs/i.test(text)) {
      yield* run("runs", listRuns(token, chatId));
      return;
    }
    if (/^\/status/i.test(text)) {
      yield* run("status", sendStatus(token, chatId));
      return;
    }
    if (/^\/bots/i.test(text)) {
      yield* run("bots", listBots(token, chatId));
      return;
    }
    if (/^\/run[\s@]/i.test(text) || /^\/run$/i.test(text)) {
      const args = text.replace(/^\/run(@\S+)?/i, "").trim();
      yield* run("run", runBot(token, chatId, auditBase, message, args).pipe(Effect.asVoid));
      return;
    }
    if (/^\/off/i.test(text)) {
      yield* run("off", turnOff(token, chatId, auditBase, message.message_id).pipe(Effect.asVoid));
      return;
    }
    if (/^\/stop/i.test(text)) {
      if (context !== undefined && replyTo !== undefined) {
        const effect = Effect.gen(function* () {
          const commandId = yield* mintCommandId;
          yield* threads.interruptThread({
            projectId: context.projectId,
            commandId,
            threadId: context.threadId,
          });
          yield* audit({ ...auditBase, event: "stop", threadId: context.threadId });
          yield* sendReply(token, chatId, "Stopping…", message.message_id);
        });
        yield* run("stop", effect);
      } else {
        yield* sendReply(token, chatId, HELP_TEXT, message.message_id);
      }
      return;
    }
    if (/^\/help/i.test(text) || /^\/start/i.test(text)) {
      yield* sendReply(token, chatId, HELP_TEXT, message.message_id);
      return;
    }
    if (context !== undefined && replyTo !== undefined) {
      yield* guarded(
        token,
        chatId,
        message.message_id,
        handleThreadReply(token, chatId, auditBase, context, text, message.message_id).pipe(
          Effect.asVoid,
        ),
      );
      return;
    }
    // In a group, ordinary chatter is not addressed to the bot.
    if (message.chat.type !== "private" && !text.startsWith("/")) return;
    yield* sendReply(token, chatId, HELP_TEXT, message.message_id);
  });

  const handleUpdate = Effect.fn("TelegramRemoteControl.handleUpdate")(function* (
    token: Redacted.Redacted,
    links: ReadonlyArray<TelegramRemoteLink>,
    update: TelegramRemoteUpdate,
  ) {
    const chat = update.message?.chat ?? update.callback_query?.message?.chat;
    if (chat !== undefined) {
      rememberChat(chat);
    }
    if (update.callback_query !== undefined) {
      const query = update.callback_query;
      const queryChatId = query.message?.chat !== undefined ? String(query.message.chat.id) : "";
      const queryUserId = query.from !== undefined ? String(query.from.id) : "";
      const queryUserName = actorName(query.from ?? {});
      const linked = links.some(
        (link) => link.userId === queryUserId && link.chatId === queryChatId,
      );
      if (!linked) {
        yield* audit({
          chatId: queryChatId,
          userId: queryUserId,
          userName: queryUserName,
          event: "denied",
        });
        yield* api
          .answerCallbackQuery({
            token,
            callbackQueryId: query.id,
            text: "Your Telegram account isn't linked.",
          })
          .pipe(Effect.ignore);
        return;
      }
      // Rate limit button presses like any other action.
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const recent = (actionLog.get(queryUserId) ?? []).filter(
        (at) => nowMs - at < RATE_LIMIT_WINDOW_MS,
      );
      if (recent.length >= RATE_LIMIT_ACTIONS) {
        actionLog.set(queryUserId, recent);
        if (!rateLimitNotified.has(queryUserId)) {
          rateLimitNotified.add(queryUserId);
          yield* audit({
            chatId: queryChatId,
            userId: queryUserId,
            userName: queryUserName,
            event: "rate_limited",
          });
          yield* api
            .answerCallbackQuery({
              token,
              callbackQueryId: query.id,
              text: "Too many commands; wait a minute.",
            })
            .pipe(Effect.ignore);
        }
        return;
      }
      rateLimitNotified.delete(queryUserId);
      recent.push(nowMs);
      actionLog.set(queryUserId, recent);
      yield* guarded(
        token,
        queryChatId,
        query.message?.message_id,
        handleCallbackQuery(
          token,
          queryChatId,
          {
            chatId: queryChatId,
            userId: queryUserId,
            userName: queryUserName,
          },
          query,
        ),
      );
      return;
    }
    if (update.message !== undefined) {
      yield* handleMessage(token, links, update.message);
    }
  });

  const readOffsetState = Effect.fn("TelegramRemoteControl.readOffsetState")(function* (
    tokenPlain: string,
  ) {
    const raw = yield* fs.readFileString(statePath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return null;
    const decoded = decodeOffsetState(raw);
    if (decoded._tag === "None" || decoded.value.botId !== botIdOfToken(tokenPlain)) return null;
    return decoded.value.offset;
  });

  const writeOffsetState = Effect.fn("TelegramRemoteControl.writeOffsetState")(function* (
    tokenPlain: string,
    offset: number,
  ) {
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      const temp = `${statePath}.tmp`;
      yield* fs.writeFileString(
        temp,
        encodeOffsetState({ botId: botIdOfToken(tokenPlain), offset }),
      );
      yield* fs.rename(temp, statePath);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("telegram remote control state write failed", {
          detail: failureReason(error),
        }),
      ),
    );
  });

  // Re-checking settings on a timer rather than the change stream: the test
  // settings layer's stream is empty, and racing an empty stream would
  // busy-loop. Five quiet seconds is cheap either way.
  const pollLoop = Effect.gen(function* () {
    let offset: number | undefined = undefined;
    let active = false;
    let failures = 0;
    for (;;) {
      const credentials = yield* readCredentials;
      if (credentials === null) {
        if (active) {
          active = false;
          offset = undefined;
          yield* Ref.set(pollingActive, false);
        }
        yield* Effect.sleep(`${RECHECK_SECONDS} seconds`);
        continue;
      }
      const tokenPlain = Redacted.value(credentials.token);
      if (!active) {
        active = true;
        // Resume where we left off when the same bot restarts, so queued
        // updates are processed; anything older than five minutes expires in
        // the handler. A different bot (or no state file) skips the backlog.
        const stored = yield* readOffsetState(tokenPlain);
        if (stored !== null) {
          offset = stored;
        } else {
          const backlog = yield* api
            .getUpdates({ token: credentials.token, offset: -1, timeoutSeconds: 0 })
            .pipe(Effect.result);
          if (Result.isSuccess(backlog)) {
            const last = backlog.success.at(-1);
            offset = last !== undefined ? last.update_id + 1 : undefined;
          }
        }
        yield* Ref.set(pollingActive, true);
      }
      const result = yield* api
        .getUpdates({
          token: credentials.token,
          ...(offset !== undefined ? { offset } : {}),
          timeoutSeconds: POLL_TIMEOUT_SECONDS,
        })
        .pipe(Effect.result);
      if (Result.isFailure(result)) {
        failures += 1;
        yield* Effect.logWarning("telegram remote control poll failed", {
          detail: result.failure.message,
        });
        const conflict = result.failure.statusCode === 409;
        yield* Effect.sleep(
          failures === 1 && !conflict
            ? `${FIRST_BACKOFF_SECONDS} seconds`
            : `${REPEATED_BACKOFF_SECONDS} seconds`,
        );
        continue;
      }
      failures = 0;
      if (result.success.length > 0) {
        // The long poll may have waited 25 seconds; an unlink or /off in that
        // window must apply to this batch, so authorize against fresh settings.
        const fresh = yield* readCredentials;
        if (fresh === null) continue;
        for (const update of result.success) {
          offset = update.update_id + 1;
          yield* handleUpdate(fresh.token, fresh.links, update);
        }
        yield* writeOffsetState(tokenPlain, offset!);
      }
    }
  });

  const start: TelegramRemoteControl["Service"]["start"] = Effect.fn("TelegramRemoteControl.start")(
    function* () {
      yield* forkParked(
        pollLoop.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("telegram remote control poll loop ended", {
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
    },
  );

  const detectedChats = Effect.gen(function* () {
    const active = yield* Ref.get(pollingActive);
    return { active, chats: [...seenChats.values()].reverse() };
  });

  const remoteStatus: TelegramRemoteControl["Service"]["remoteStatus"] = Effect.gen(function* () {
    const polling = yield* Ref.get(pollingActive);
    const telegram = yield* readTelegramSettings;
    let storage: "keychain" | "file" | "external" | "none" = "none";
    let username: string | null = null;
    if (telegram !== null) {
      if (isSecretReference(telegram.botToken)) {
        storage = "external";
      } else if (Option.isSome(tokenStoreOption)) {
        storage = yield* tokenStoreOption.value.storage.pipe(
          Effect.orElseSucceed(() => "none" as const),
        );
      }
      const credentials = yield* readCredentials;
      if (credentials !== null) {
        username = yield* botUsername(credentials.token);
      }
    }
    return { polling, botUsername: username, tokenStorage: storage };
  });

  return TelegramRemoteControl.of({
    keyboardFor,
    remember,
    start,
    detectedChats,
    createPairingCode,
    remoteStatus,
  });
});

export const layer = Layer.effect(TelegramRemoteControl, make);
