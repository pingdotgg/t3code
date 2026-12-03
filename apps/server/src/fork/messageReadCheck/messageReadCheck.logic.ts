import type {
  MessageId,
  MessageReadStatus,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as DateTime from "effect/DateTime";

export type SupportedReadCheckDriver = "antigravity" | "claudeAgent" | "codex";

const SUPPORTED_DRIVERS = new Set<string>(["antigravity", "claudeAgent", "codex"]);

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const CLOCK_SKEW_FLOOR_MS = 2_000;

const NATIVE_THREAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// Codex emits session bootstrap instructions as role="user" response_items; strip them before text matching.
const CODEX_USER_PREAMBLE =
  /^(?:\s*(?:<(recommended_plugins|environment_context|user_instructions|INSTRUCTIONS|in-app-browser-context|external_codex_apps_open_page)(?:\s[^>]*)?>[\s\S]*?<\/\1>|# AGENTS\.md instructions\b[^\n]*|## My request for Codex:))+/;

function isSupportedReadCheckDriver(driver: string): driver is SupportedReadCheckDriver {
  return SUPPORTED_DRIVERS.has(driver);
}

export function isSafeNativeThreadId(nativeThreadId: string): boolean {
  return NATIVE_THREAD_ID_PATTERN.test(nativeThreadId);
}

export function sanitizeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

function codexSkillMentionText(text: string): string {
  return text.replace(SKILL_MENTION_PATTERN, "$1$$$2");
}

function normalizeLineEndings(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

export function targetWindowFloorMs(createdAtMs: number): number {
  return Math.floor(createdAtMs / 1_000) * 1_000 - CLOCK_SKEW_FLOOR_MS;
}

export interface DuplicateCountCandidate {
  readonly id: MessageId;
  readonly text: string;
  readonly createdAtMs: number;
  readonly excluded?: boolean;
}

export function countExpectedOccurrence(
  target: { readonly id: MessageId; readonly text: string; readonly createdAtMs: number },
  userMessages: ReadonlyArray<DuplicateCountCandidate>,
): number {
  const needle = normalizeLineEndings(target.text).trim();
  if (needle.length === 0) return 1;
  const floorMs = targetWindowFloorMs(target.createdAtMs);
  let count = 0;
  for (const candidate of userMessages) {
    if (candidate.excluded === true) continue;
    if (candidate.createdAtMs < floorMs) continue;
    if (
      candidate.createdAtMs > target.createdAtMs ||
      (candidate.createdAtMs === target.createdAtMs && candidate.id > target.id)
    ) {
      continue;
    }
    if (normalizeLineEndings(candidate.text).trim() === needle) {
      count += 1;
    }
  }
  return Math.max(1, count);
}

export interface MessageReadClassificationInput {
  readonly messageIds: ReadonlyArray<MessageId>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly resolveInstanceDriver: (instanceId: ProviderInstanceId) => string | undefined;
}

export type ClassifiedMessageRead =
  | {
      readonly kind: "resolved";
      readonly messageId: MessageId;
      readonly status: MessageReadStatus;
    }
  | {
      readonly kind: "inspect";
      readonly messageId: MessageId;
      readonly message: OrchestrationV2ConversationMessage;
      readonly driver: SupportedReadCheckDriver;
      readonly providerInstanceId: ProviderInstanceId;
      readonly nativeThreadId: string;
    };

type UserMessageTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

export function classifyMessagesForReadCheck(
  input: MessageReadClassificationInput,
): ReadonlyArray<ClassifiedMessageRead> {
  const messagesById = new Map(input.messages.map((message) => [message.id, message]));
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const attemptsById = new Map(input.attempts.map((attempt) => [attempt.id, attempt]));
  const providerThreadsById = new Map(
    input.providerThreads.map((providerThread) => [providerThread.id, providerThread]),
  );

  const runsByMessageId = new Map<MessageId, Array<OrchestrationV2Run>>();
  const addRun = (messageId: MessageId, run: OrchestrationV2Run) => {
    const existing = runsByMessageId.get(messageId);
    if (existing === undefined) {
      runsByMessageId.set(messageId, [run]);
    } else if (!existing.some((candidate) => candidate.id === run.id)) {
      existing.push(run);
    }
  };
  for (const run of input.runs) {
    addRun(run.userMessageId, run);
  }
  for (const message of input.messages) {
    if (message.runId !== null) {
      const run = runsById.get(message.runId);
      if (run !== undefined) addRun(message.id, run);
    }
  }

  const userItemsByMessageId = new Map<MessageId, Array<UserMessageTurnItem>>();
  for (const item of input.turnItems) {
    if (item.type !== "user_message") continue;
    const list = userItemsByMessageId.get(item.messageId);
    if (list === undefined) userItemsByMessageId.set(item.messageId, [item]);
    else list.push(item);
    if (item.runId !== null) {
      const run = runsById.get(item.runId);
      if (run !== undefined) addRun(item.messageId, run);
    }
  }

  const seen = new Set<MessageId>();
  const results: Array<ClassifiedMessageRead> = [];

  for (const messageId of input.messageIds) {
    if (seen.has(messageId)) continue;
    seen.add(messageId);

    const message = messagesById.get(messageId);
    if (message === undefined || message.role !== "user") {
      results.push({ kind: "resolved", messageId, status: "unknown" });
      continue;
    }

    const associatedRuns = runsByMessageId.get(messageId) ?? [];
    const userItems = userItemsByMessageId.get(messageId) ?? [];

    if (associatedRuns.some((run) => run.status === "queued")) {
      results.push({ kind: "resolved", messageId, status: "unread" });
      continue;
    }

    const activeRuns = associatedRuns.filter((run) => ACTIVE_RUN_STATUSES.has(run.status));
    if (activeRuns.length > 0) {
      const activeRun = activeRuns.reduce((best, candidate) =>
        candidate.ordinal > best.ordinal ? candidate : best,
      );
      const providerThread =
        activeRun.providerThreadId === null
          ? undefined
          : providerThreadsById.get(activeRun.providerThreadId);
      const providerInstanceId = providerThread?.providerInstanceId ?? activeRun.providerInstanceId;
      const driver =
        providerThread?.driver ??
        input.resolveInstanceDriver(providerInstanceId) ??
        (isSupportedReadCheckDriver(providerInstanceId) ? providerInstanceId : undefined);
      if (driver === undefined || !isSupportedReadCheckDriver(driver)) {
        results.push({ kind: "resolved", messageId, status: "unknown" });
        continue;
      }
      const attempt =
        activeRun.activeAttemptId === null
          ? undefined
          : attemptsById.get(activeRun.activeAttemptId);
      const nativeThreadId =
        attempt?.nativeThreadId ?? providerThread?.nativeThreadRef?.nativeId ?? null;
      if (nativeThreadId === null || nativeThreadId.trim().length === 0) {
        results.push({ kind: "resolved", messageId, status: "unread" });
        continue;
      }
      if (normalizeLineEndings(message.text).trim().length === 0) {
        results.push({ kind: "resolved", messageId, status: "unknown" });
        continue;
      }
      results.push({
        kind: "inspect",
        messageId,
        message,
        driver,
        providerInstanceId,
        nativeThreadId: nativeThreadId.trim(),
      });
      continue;
    }

    const completedRuns = associatedRuns.filter((run) => run.status === "completed");
    if (completedRuns.length > 0) {
      let delivered = false;
      let pendingSteer = false;
      for (const run of completedRuns) {
        const itemsOnRun = userItems.filter((item) => item.runId === run.id);
        if (itemsOnRun.some((item) => item.status === "pending")) {
          pendingSteer = true;
        }
        if (run.userMessageId === messageId) {
          if (
            !itemsOnRun.some((item) => item.status === "pending" || item.status === "cancelled")
          ) {
            delivered = true;
          }
        } else if (
          itemsOnRun.some((item) => item.status !== "pending" && item.status !== "cancelled")
        ) {
          delivered = true;
        }
      }
      if (delivered) {
        results.push({ kind: "resolved", messageId, status: "read" });
      } else if (pendingSteer) {
        results.push({ kind: "resolved", messageId, status: "unread" });
      } else {
        results.push({ kind: "resolved", messageId, status: "unknown" });
      }
      continue;
    }

    results.push({ kind: "resolved", messageId, status: "unknown" });
  }

  return results;
}

export function isExcludedFromDuplicateHistory(
  message: OrchestrationV2ConversationMessage,
  runs: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  const related = runs.filter(
    (run) =>
      run.userMessageId === message.id || (message.runId !== null && run.id === message.runId),
  );
  if (related.length === 0) return false;
  return related.every(
    (run) => run.status === "cancelled" || run.status === "rolled_back" || run.status === "queued",
  );
}

export function messageCreatedAtMs(message: OrchestrationV2ConversationMessage): number {
  return DateTime.toEpochMillis(message.createdAt);
}

export interface MessageReadTarget {
  readonly messageId: MessageId;
  readonly text: string;
  readonly createdAtMs: number;
  readonly expectedOccurrence: number;
}

export interface TranscriptEvaluation {
  readonly results: ReadonlyMap<MessageId, "read" | "unread">;
  readonly hasMatchedUserWithoutToolCall: boolean;
  readonly earliestTimestampMs: number | null;
}

export interface TranscriptEvaluator {
  readonly pushLine: (rawLine: string) => void;
  readonly finish: () => TranscriptEvaluation;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIsoTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function extractTranscriptLineTimestampMs(
  driver: SupportedReadCheckDriver,
  rawLine: string,
): number | null {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  return driver === "antigravity"
    ? parseIsoTimestampMs(parsed.created_at)
    : parseIsoTimestampMs(parsed.timestamp);
}

function isToolCallRecord(
  driver: SupportedReadCheckDriver,
  record: Record<string, unknown>,
): boolean {
  switch (driver) {
    case "antigravity":
      return (
        record.type === "PLANNER_RESPONSE" &&
        Array.isArray(record.tool_calls) &&
        record.tool_calls.length > 0
      );
    case "claudeAgent":
      return (
        record.type === "assistant" &&
        isRecord(record.message) &&
        Array.isArray(record.message.content) &&
        record.message.content.some((block) => isRecord(block) && block.type === "tool_use")
      );
    case "codex":
      return (
        record.type === "response_item" &&
        isRecord(record.payload) &&
        (record.payload.type === "function_call" || record.payload.type === "custom_tool_call")
      );
  }
}

function extractIngestedUserText(
  driver: SupportedReadCheckDriver,
  record: Record<string, unknown>,
): string | null {
  switch (driver) {
    case "antigravity":
      return record.type === "USER_INPUT" && typeof record.content === "string"
        ? normalizeLineEndings(record.content)
        : null;
    case "claudeAgent": {
      // queue-operation records enqueue before the model reads the steer, so never treat them as ingested.
      if (record.type === "queue-operation") return null;
      if (record.type === "user") {
        if (
          record.isSidechain === true ||
          record.isMeta === true ||
          record.isCompactSummary === true
        ) {
          return null;
        }
        const message = record.message;
        if (!isRecord(message) || (message.role !== undefined && message.role !== "user")) {
          return null;
        }
        if (typeof message.content === "string") {
          return normalizeLineEndings(message.content);
        }
        if (Array.isArray(message.content)) {
          const texts: Array<string> = [];
          for (const block of message.content) {
            if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
              texts.push(block.text);
            }
          }
          return texts.length > 0 ? normalizeLineEndings(texts.join("\n")) : null;
        }
        return null;
      }
      if (record.type === "attachment") {
        const attachment = record.attachment;
        if (
          isRecord(attachment) &&
          attachment.type === "queued_command" &&
          attachment.commandMode === "prompt" &&
          typeof attachment.prompt === "string"
        ) {
          return normalizeLineEndings(attachment.prompt);
        }
      }
      return null;
    }
    case "codex": {
      if (record.type !== "response_item") return null;
      const payload = record.payload;
      if (
        !isRecord(payload) ||
        payload.type !== "message" ||
        payload.role !== "user" ||
        !Array.isArray(payload.content)
      ) {
        return null;
      }
      const texts: Array<string> = [];
      for (const block of payload.content) {
        if (isRecord(block) && block.type === "input_text" && typeof block.text === "string") {
          const stripped = normalizeLineEndings(block.text).replace(CODEX_USER_PREAMBLE, "");
          if (stripped.trim().length > 0) {
            texts.push(stripped);
          }
        }
      }
      return texts.length > 0 ? texts.join("\n") : null;
    }
  }
}

function needlesForTarget(driver: SupportedReadCheckDriver, text: string): ReadonlyArray<string> {
  const normalized = normalizeLineEndings(text).trim();
  if (normalized.length === 0) return [];
  if (driver !== "codex") return [normalized];
  const withSkillMentions = codexSkillMentionText(normalized).trim();
  return withSkillMentions.length > 0 && withSkillMentions !== normalized
    ? [normalized, withSkillMentions]
    : [normalized];
}

export function createTranscriptEvaluator(
  driver: SupportedReadCheckDriver,
  targets: ReadonlyArray<MessageReadTarget>,
): TranscriptEvaluator {
  const states = targets.map((target) => ({
    messageId: target.messageId,
    floorMs: targetWindowFloorMs(target.createdAtMs),
    needles: needlesForTarget(driver, target.text),
    expectedOccurrence: Math.max(1, target.expectedOccurrence),
    matchCount: 0,
    matchedUserLineIndex: null as number | null,
    hasToolCallAfter: false,
  }));

  let lineIndex = 0;
  let earliestTimestampMs: number | null = null;

  return {
    pushLine(rawLine: string) {
      const currentIndex = lineIndex++;
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;

      const entryTsMs =
        driver === "antigravity"
          ? parseIsoTimestampMs(parsed.created_at)
          : parseIsoTimestampMs(parsed.timestamp);
      if (entryTsMs !== null && (earliestTimestampMs === null || entryTsMs < earliestTimestampMs)) {
        earliestTimestampMs = entryTsMs;
      }

      if (isToolCallRecord(driver, parsed)) {
        for (const state of states) {
          if (state.matchedUserLineIndex !== null && currentIndex > state.matchedUserLineIndex) {
            state.hasToolCallAfter = true;
          }
        }
      }

      const userText = extractIngestedUserText(driver, parsed);
      if (userText === null) return;

      for (const state of states) {
        if (state.matchedUserLineIndex !== null || state.needles.length === 0) continue;
        if (entryTsMs !== null && entryTsMs < state.floorMs) continue;
        if (state.needles.some((needle) => userText.includes(needle))) {
          state.matchCount += 1;
          if (state.matchCount >= state.expectedOccurrence) {
            state.matchedUserLineIndex = currentIndex;
          }
        }
      }
    },

    finish(): TranscriptEvaluation {
      const results = new Map<MessageId, "read" | "unread">();
      let hasMatchedUserWithoutToolCall = false;
      for (const state of states) {
        if (state.hasToolCallAfter) {
          results.set(state.messageId, "read");
        } else {
          results.set(state.messageId, "unread");
          if (state.matchedUserLineIndex !== null) {
            hasMatchedUserWithoutToolCall = true;
          }
        }
      }
      return {
        results,
        hasMatchedUserWithoutToolCall,
        earliestTimestampMs,
      };
    },
  };
}

export function evaluateTranscriptLines(
  driver: SupportedReadCheckDriver,
  lines: ReadonlyArray<string>,
  targets: ReadonlyArray<MessageReadTarget>,
): TranscriptEvaluation {
  const evaluator = createTranscriptEvaluator(driver, targets);
  for (const line of lines) {
    evaluator.pushLine(line);
  }
  return evaluator.finish();
}
