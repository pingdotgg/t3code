import {
  CommandId,
  MessageId,
  isListedThreadLineage,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type ProjectId,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type TelegramChatSummary,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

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

const REGISTRY_LIMIT = 1_000;
const POLL_TIMEOUT_SECONDS = 25;
const RECHECK_SECONDS = 5;
const FIRST_BACKOFF_SECONDS = 5;
const REPEATED_BACKOFF_SECONDS = 30;
const THREADS_LIST_LIMIT = 10;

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
  "Reply /stop to a thread message to stop that thread.",
  "Send /threads to list what is running or waiting on you.",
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

export const make = Effect.gen(function* () {
  const api = yield* TelegramBotApi;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const random = yield* SecureRandom.SecureRandom;

  const messageThreads = new Map<number, TelegramRemoteThreadContext>();
  const callbacks = new Map<string, CallbackEntry>();
  const seenChats = new Map<string, TelegramChatSummary>();
  const pollingActive = yield* Ref.make(false);

  const readCredentials = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return null;
    const telegram = settings.telegramNotifications;
    if (!telegram.enabled || !telegram.remoteControl) return null;
    const token = yield* requireSettingsSecret(secretResolver, telegram.botToken).pipe(
      Effect.orElseSucceed(() => ""),
    );
    if (token.trim() === "" || telegram.chatId.trim() === "") return null;
    return {
      token: Redacted.make(token.trim()),
      chatId: telegram.chatId.trim(),
    };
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

  const stopButtonRow = (threadId: ThreadId, projectId: ProjectId) =>
    Effect.map(registerCallback({ kind: "stop", threadId, projectId }), (token) => [
      { text: "⏹ Stop", callback_data: `s:${token}` },
    ]);

  const keyboardFor: TelegramRemoteControl["Service"]["keyboardFor"] = Effect.fn(
    "TelegramRemoteControl.keyboardFor",
  )(function* (input) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.telegramNotifications.remoteControl) return undefined;
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    const request = input.request;
    let actionable = false;
    if (request !== null && !NON_APPROVAL_KINDS.has(request.kind)) {
      const options = (yield* readApprovalOptions(input.threadId, request.id)) ?? [
        ...DEFAULT_APPROVAL_OPTIONS,
      ];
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
    credentials: { token: Redacted.Redacted; chatId: string },
    text: string,
    replyToMessageId?: number,
  ) =>
    api
      .sendMessage({
        token: credentials.token,
        chatId: credentials.chatId,
        text,
        ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      })
      .pipe(Effect.ignore);

  // Every guard below funnels here: the user gets one sentence, the loop survives.
  const guarded = <E>(
    replyToMessageId: number | undefined,
    effect: Effect.Effect<void, E>,
    credentials: { token: Redacted.Redacted; chatId: string },
  ) =>
    effect.pipe(
      Effect.catch((error) =>
        sendReply(credentials, `Couldn't do that: ${failureReason(error)}`, replyToMessageId),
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

  const clearKeyboard = (
    credentials: { token: Redacted.Redacted; chatId: string },
    messageId: number,
  ) =>
    api
      .editMessageReplyMarkup({
        token: credentials.token,
        chatId: credentials.chatId,
        messageId,
        replyMarkup: null,
      })
      .pipe(Effect.ignore);

  const handleCallbackQuery = Effect.fn("TelegramRemoteControl.handleCallbackQuery")(function* (
    credentials: { token: Redacted.Redacted; chatId: string },
    query: NonNullable<TelegramRemoteUpdate["callback_query"]>,
  ) {
    const data = query.data ?? "";
    const messageId = query.message?.message_id;
    const answer = (text: string) =>
      api
        .answerCallbackQuery({
          token: credentials.token,
          callbackQueryId: query.id,
          text,
        })
        .pipe(Effect.ignore);
    const [prefix, token, indexText] = data.split(":");
    const entry = token !== undefined ? callbacks.get(token) : undefined;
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
      yield* answer("Stopping…");
      if (messageId !== undefined) {
        yield* clearKeyboard(credentials, messageId);
        yield* sendReply(credentials, `${name} asked to stop this thread.`, messageId);
      }
      return;
    }
    const request = yield* pendingRequest(entry.threadId, entry.requestId);
    if (request === null) {
      yield* answer("Already answered in SimplyCode");
      if (messageId !== undefined) {
        yield* clearKeyboard(credentials, messageId);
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
        yield* clearKeyboard(credentials, messageId);
        yield* sendReply(credentials, `${name}: ${word.toLowerCase()} this request.`, messageId);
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
    yield* answer("Answered");
    if (messageId !== undefined) {
      yield* clearKeyboard(credentials, messageId);
      yield* sendReply(credentials, `${name} answered: ${value}`, messageId);
    }
  });

  const readShell = (threadId: ThreadId) =>
    threads.getAgentAwarenessSnapshot(threadId).pipe(
      Effect.map((snapshot) => snapshot.threads[0] ?? null),
      Effect.orElseSucceed(() => null),
    );

  const handleThreadReply = Effect.fn("TelegramRemoteControl.handleThreadReply")(function* (
    credentials: { token: Redacted.Redacted; chatId: string },
    context: TelegramRemoteThreadContext,
    text: string,
    replyToMessageId: number,
  ) {
    const shell = yield* readShell(context.threadId);
    const pending = shell?.pendingRuntimeRequest ?? null;
    if (pending !== null && pending.kind === "user_input" && pending.userOnly !== true) {
      const questions = yield* readInputQuestions(context.threadId, pending.id);
      if (questions === null || questions.length !== 1) {
        yield* sendReply(credentials, "This question needs the SimplyCode app.", replyToMessageId);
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
          credentials,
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
      yield* sendReply(credentials, "Answered.", replyToMessageId);
      return;
    }
    if (pending !== null && pending.kind === "user_input") {
      yield* sendReply(credentials, "This question needs the SimplyCode app.", replyToMessageId);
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
    const title = shell?.title ?? "the thread";
    yield* sendReply(credentials, `Sent to ${title}.`, replyToMessageId);
  });

  const listThreads = Effect.fn("TelegramRemoteControl.listThreads")(function* (credentials: {
    token: Redacted.Redacted;
    chatId: string;
  }) {
    const snapshot = yield* threads.getShellSnapshot();
    const projectList = yield* projects.snapshot.pipe(
      Effect.map((state) => state.projects),
      Effect.orElseSucceed(() => []),
    );
    const projectTitle = (projectId: ProjectId) =>
      projectList.find((project) => project.id === projectId)?.title ?? "Project";
    const candidates = snapshot.threads
      .filter(
        (thread) =>
          thread.archivedAt === null &&
          isListedThreadLineage(thread.lineage) &&
          (thread.pendingRuntimeRequest !== null || thread.activeRunId !== null),
      )
      .slice(0, THREADS_LIST_LIMIT);
    if (candidates.length === 0) {
      yield* sendReply(credentials, "Nothing is running or waiting on you.");
      return;
    }
    for (const thread of candidates) {
      const status =
        thread.pendingRuntimeRequest !== null
          ? thread.pendingRuntimeRequest.kind === "user_input"
            ? "Needs input"
            : "Needs approval"
          : "Running";
      const replyMarkup = yield* keyboardFor({
        threadId: thread.id,
        projectId: thread.projectId,
        request: thread.pendingRuntimeRequest,
        running: thread.activeRunId !== null,
      });
      const sent = yield* api.sendMessage({
        token: credentials.token,
        chatId: credentials.chatId,
        text: `${status} · ${projectTitle(thread.projectId)} · ${thread.title}`,
        ...(replyMarkup !== undefined ? { replyMarkup } : {}),
      });
      remember(sent.messageId, { threadId: thread.id, projectId: thread.projectId });
    }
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
    credentials: { token: Redacted.Redacted; chatId: string },
    message: NonNullable<TelegramRemoteUpdate["message"]>,
    startedAtSec: number,
  ) {
    if (message.date !== undefined && message.date < startedAtSec) return;
    const text = message.text?.trim() ?? "";
    if (text === "") return;
    const replyTo = message.reply_to_message?.message_id;
    const context = replyTo !== undefined ? messageThreads.get(replyTo) : undefined;
    if (text.startsWith("/threads")) {
      yield* listThreads(credentials);
      return;
    }
    if (text.startsWith("/stop")) {
      if (context !== undefined && replyTo !== undefined) {
        const commandId = yield* mintCommandId;
        yield* threads.interruptThread({
          projectId: context.projectId,
          commandId,
          threadId: context.threadId,
        });
        yield* sendReply(credentials, "Stopping…", message.message_id);
      } else {
        yield* sendReply(credentials, HELP_TEXT, message.message_id);
      }
      return;
    }
    if (text.startsWith("/help") || text.startsWith("/start")) {
      yield* sendReply(credentials, HELP_TEXT, message.message_id);
      return;
    }
    if (context !== undefined && replyTo !== undefined) {
      yield* handleThreadReply(credentials, context, text, message.message_id);
      return;
    }
    // In a group, ordinary chatter is not addressed to the bot.
    if (message.chat.type !== "private" && !text.startsWith("/")) return;
    yield* sendReply(credentials, HELP_TEXT, message.message_id);
  });

  const handleUpdate = Effect.fn("TelegramRemoteControl.handleUpdate")(function* (
    credentials: { token: Redacted.Redacted; chatId: string },
    update: TelegramRemoteUpdate,
    startedAtSec: number,
  ) {
    const chat = update.message?.chat ?? update.callback_query?.message?.chat;
    if (chat !== undefined) {
      rememberChat(chat);
    }
    // Only the configured chat may control anything; all others are ignored silently.
    if (chat === undefined || String(chat.id) !== credentials.chatId) {
      yield* Effect.logDebug("telegram update from an unconfigured chat ignored");
      return;
    }
    if (update.callback_query !== undefined) {
      yield* guarded(
        update.callback_query.message?.message_id,
        handleCallbackQuery(credentials, update.callback_query),
        credentials,
      );
      return;
    }
    if (update.message !== undefined) {
      yield* guarded(
        update.message.message_id,
        handleMessage(credentials, update.message, startedAtSec),
        credentials,
      );
    }
  });

  // Re-checking settings on a timer rather than the change stream: the test
  // settings layer's stream is empty, and racing an empty stream would
  // busy-loop. Five quiet seconds is cheap either way.
  const pollLoop = Effect.gen(function* () {
    let offset: number | undefined = undefined;
    let startedAtSec = 0;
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
      if (!active) {
        active = true;
        startedAtSec = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
        // Skip the backlog: only updates after this moment may act, and the
        // watermark moves past everything Telegram still holds.
        const backlog = yield* api
          .getUpdates({ token: credentials.token, offset: -1, timeoutSeconds: 0 })
          .pipe(Effect.result);
        if (Result.isSuccess(backlog)) {
          const last = backlog.success.at(-1);
          offset = last !== undefined ? last.update_id + 1 : undefined;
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
      for (const update of result.success) {
        offset = update.update_id + 1;
        yield* handleUpdate(credentials, update, startedAtSec);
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

  return TelegramRemoteControl.of({ keyboardFor, remember, start, detectedChats });
});

export const layer = Layer.effect(TelegramRemoteControl, make);
