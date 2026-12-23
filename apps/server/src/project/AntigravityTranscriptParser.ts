import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type {
  ImportedHistoryItem,
  ImportedHistoryItemStatus,
  ImportedHistoryMessage,
} from "../orchestration-v2/importedHistory.ts";
import {
  boundAntigravityToolText,
  sanitizeAntigravityToolPayload,
} from "../provider/acp/AntigravityProtocol.ts";
import {
  resolveAntigravitySourceStore,
  type AntigravityTranscriptMediaRef,
} from "../provider/acp/AntigravitySessionImport.ts";

// Antigravity wraps the user's prompt in `<USER_REQUEST>...</USER_REQUEST>` along with metadata.
const ANTIGRAVITY_USER_REQUEST_OPEN = /<USER_REQUEST(?:\s[^>]*)?>/;

const REASONING_TEXT_CAP = 16_000;
const TOOL_OUTPUT_CAP = 8_000;
const ERROR_MESSAGE_CAP = 4_000;
const MAX_HISTORY_ITEMS = 800;
const MAX_PLAN_ARTIFACTS = 10;
const MAX_PLAN_ARTIFACT_BYTES = 64 * 1024;
const MAX_RETAINED_GENERIC_CONTENT_CHARS = 16_384;

const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const EXECUTE_TOOL_NAMES = new Set(["run_command", "bash", "shell"]);
const FILE_SEARCH_TOOL_NAMES = new Set(["grep_search", "find_by_name", "glob", "ripgrep"]);
const WEB_SEARCH_TOOL_NAMES = new Set(["search_web", "web_search"]);

export const AntigravityTranscriptMediaSchema = Schema.Struct({
  mime_type: Schema.optional(Schema.String),
  uri: Schema.optional(Schema.String),
});

export const AntigravityTranscriptToolCallSchema = Schema.Struct({
  name: Schema.String,
  args: Schema.optional(Schema.Unknown),
});

export interface AntigravityTranscriptRecordLike {
  readonly type?: string | undefined;
  readonly created_at?: string | undefined;
  readonly content?: unknown;
  readonly thinking?: string | undefined;
  readonly model?: string | undefined;
  readonly status?: string | undefined;
  readonly error?: string | undefined;
  readonly error_code?: unknown;
  readonly exit_code?: number | undefined;
  readonly input_tokens?: number | undefined;
  readonly cache_read_tokens?: number | undefined;
  readonly output_tokens?: number | undefined;
  readonly step_index?: number | undefined;
  readonly tool_calls?:
    | ReadonlyArray<{ readonly name: string; readonly args?: unknown }>
    | undefined;
  readonly media?:
    | ReadonlyArray<{ readonly mime_type?: string | undefined; readonly uri?: string | undefined }>
    | undefined;
}

/** Rich timeline item parsed from an Antigravity transcript (prior to persisting local media). */
export type AntigravityParsedHistoryItem =
  | (Extract<ImportedHistoryItem, { readonly kind: "message" }> & {
      readonly mediaRefs?: ReadonlyArray<AntigravityTranscriptMediaRef> | undefined;
    })
  | Exclude<ImportedHistoryItem, { readonly kind: "message" }>;

export interface AntigravityParsedMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface AntigravityParsedConversation {
  readonly model: string | null;
  readonly derivedTitle: string | undefined;
  readonly messages: ReadonlyArray<AntigravityParsedMessage>;
  readonly historyItems: ReadonlyArray<AntigravityParsedHistoryItem>;
  readonly omittedMessageCount: number;
}

const ArtifactMetadataSchema = Schema.Struct({
  summary: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String),
  userFacing: Schema.optional(Schema.Boolean),
  requestFeedback: Schema.optional(Schema.Boolean),
});
const decodeArtifactMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(ArtifactMetadataSchema),
);

function trimBlankLines(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
}

function normalizeTimestamp(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : fallback;
}

function deriveAntigravityTitle(text: string): string | undefined {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return graphemePrefix(line, 100).trim() || undefined;
}

function extractMediaRefs(
  media: AntigravityTranscriptRecordLike["media"],
): ReadonlyArray<AntigravityTranscriptMediaRef> {
  if (!media || media.length === 0) return [];
  const refs: Array<AntigravityTranscriptMediaRef> = [];
  for (const entry of media) {
    const uri = entry.uri?.trim() ?? "";
    if (uri.length === 0) continue;
    refs.push({
      mimeType: entry.mime_type?.trim() || "application/octet-stream",
      uri,
    });
  }
  return refs;
}

/** Extracts visible user or assistant text from a single Antigravity transcript record. */
export function antigravityVisibleText(record: AntigravityTranscriptRecordLike): {
  readonly role: "user" | "assistant";
  readonly text: string;
} | null {
  if (typeof record.content !== "string") return null;
  if (record.type === "USER_INPUT") {
    const open = ANTIGRAVITY_USER_REQUEST_OPEN.exec(record.content);
    const close = open === null ? -1 : record.content.lastIndexOf("</USER_REQUEST>");
    const inner =
      open !== null && close > open.index
        ? record.content.slice(open.index + open[0].length, close)
        : record.content;
    const text = trimBlankLines(inner).trim();
    return text.length > 0 ? { role: "user", text } : null;
  }
  if (record.type === "PLANNER_RESPONSE") {
    const text = trimBlankLines(record.content).trim();
    return text.length > 0 ? { role: "assistant", text } : null;
  }
  return null;
}

/** Whether a decoded Antigravity transcript record contributes to the imported conversation. */
export function isRetainedAntigravityRecord(record: AntigravityTranscriptRecordLike): boolean {
  switch (record.type) {
    case "USER_INPUT":
      return antigravityVisibleText(record) !== null || extractMediaRefs(record.media).length > 0;
    case "PLANNER_RESPONSE":
      return (
        antigravityVisibleText(record) !== null ||
        (record.model?.trim().length ?? 0) > 0 ||
        (record.thinking?.trim().length ?? 0) > 0 ||
        (record.tool_calls?.length ?? 0) > 0 ||
        (record.error?.trim().length ?? 0) > 0
      );
    case "GENERIC":
      return (
        (typeof record.content === "string" && record.content.trim().length > 0) ||
        (record.error?.trim().length ?? 0) > 0 ||
        typeof record.exit_code === "number"
      );
    case "CHECKPOINT":
    case "ERROR_MESSAGE":
      return true;
    default:
      return false;
  }
}

/** Caps oversized tool output or thinking text on a retained record before accumulating in memory. */
export function compactAntigravityRecord<T extends AntigravityTranscriptRecordLike>(record: T): T {
  if (
    record.type === "GENERIC" &&
    typeof record.content === "string" &&
    record.content.length > MAX_RETAINED_GENERIC_CONTENT_CHARS
  ) {
    return {
      ...record,
      content: boundAntigravityToolText(record.content, MAX_RETAINED_GENERIC_CONTENT_CHARS),
    };
  }
  if (
    record.type === "PLANNER_RESPONSE" &&
    typeof record.thinking === "string" &&
    record.thinking.length > REASONING_TEXT_CAP * 2
  ) {
    return {
      ...record,
      thinking: boundAntigravityToolText(record.thinking, REASONING_TEXT_CAP),
    };
  }
  return record;
}

function cleanToolResultContent(content: unknown): string | undefined {
  if (typeof content !== "string") return undefined;
  const lines = content.split(/\r?\n/u);
  let index = 0;
  while (index < lines.length && /^(?:Created At|Completed At):\s+/u.test(lines[index] ?? "")) {
    index += 1;
  }
  const cleaned = lines.slice(index).join("\n").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function stringField(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function rawStringField(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function toolResultStatus(
  resultRecord: AntigravityTranscriptRecordLike | undefined,
): ImportedHistoryItemStatus {
  if (resultRecord === undefined) return "completed";
  const normalized = resultRecord.status?.trim().toUpperCase();
  if (
    normalized === "ERROR" ||
    normalized === "FAILED" ||
    (typeof resultRecord.exit_code === "number" && resultRecord.exit_code !== 0) ||
    (resultRecord.error?.trim().length ?? 0) > 0
  ) {
    return "failed";
  }
  if (
    normalized === "CANCELED" ||
    normalized === "CANCELLED" ||
    normalized === "RUNNING" ||
    normalized === "PENDING"
  ) {
    return "interrupted";
  }
  return "completed";
}

function toolCallToHistoryItem(input: {
  readonly call: { readonly name: string; readonly args?: unknown };
  readonly resultRecord: AntigravityTranscriptRecordLike | undefined;
  readonly createdAt: string;
}): AntigravityParsedHistoryItem {
  const rawInput = Predicate.isObject(input.call.args)
    ? (input.call.args as Record<string, unknown>)
    : undefined;
  const sanitizedInput = sanitizeAntigravityToolPayload(rawInput ?? input.call.args);
  const status = toolResultStatus(input.resultRecord);
  const errorText = input.resultRecord?.error?.trim();
  const contentText = cleanToolResultContent(input.resultRecord?.content);
  const outputText =
    status === "failed" ? errorText || contentText : (contentText ?? (errorText || undefined));
  const boundedOutput =
    outputText === undefined ? undefined : boundAntigravityToolText(outputText, TOOL_OUTPUT_CAP);
  const toolSummary = stringField(rawInput, ["toolSummary"]);
  const name = input.call.name.trim();
  const lower = name.toLowerCase();

  if (EXECUTE_TOOL_NAMES.has(lower)) {
    const command =
      stringField(rawInput, ["CommandLine", "command_line", "commandLine", "command"]) ?? name;
    const exitCode =
      typeof input.resultRecord?.exit_code === "number" &&
      Number.isInteger(input.resultRecord.exit_code)
        ? input.resultRecord.exit_code
        : undefined;
    return {
      kind: "command_execution",
      input: boundAntigravityToolText(command, 4_000),
      ...(toolSummary !== undefined ? { description: toolSummary } : {}),
      ...(boundedOutput !== undefined ? { output: boundedOutput } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      status,
      title: toolSummary ?? name,
      createdAt: input.createdAt,
    };
  }

  if (EDIT_TOOL_NAMES.has(lower)) {
    const targetPath = stringField(rawInput, [
      "Path",
      "TargetFile",
      "AbsolutePath",
      "path",
      "file_path",
      "filePath",
    ]);
    if (targetPath !== undefined) {
      const oldText = rawStringField(rawInput, ["Target", "TargetContent", "old_str", "oldText"]);
      const newText = rawStringField(rawInput, [
        "Replacement",
        "ReplacementContent",
        "Content",
        "CodeContent",
        "new_str",
        "newText",
      ]);
      const operation =
        lower === "write_file" || lower === "write_to_file"
          ? ("create" as const)
          : ("edit" as const);
      return {
        kind: "file_change",
        fileName: targetPath,
        operation,
        ...(oldText !== undefined
          ? { oldStr: boundAntigravityToolText(oldText, TOOL_OUTPUT_CAP) }
          : {}),
        ...(newText !== undefined
          ? { newStr: boundAntigravityToolText(newText, TOOL_OUTPUT_CAP) }
          : {}),
        status,
        title: toolSummary ?? name,
        createdAt: input.createdAt,
      };
    }
  }

  if (FILE_SEARCH_TOOL_NAMES.has(lower)) {
    const pattern = stringField(rawInput, ["Query", "Pattern", "query", "pattern"]);
    return {
      kind: "file_search",
      ...(pattern !== undefined ? { pattern } : {}),
      status,
      title: toolSummary ?? name,
      createdAt: input.createdAt,
    };
  }

  if (WEB_SEARCH_TOOL_NAMES.has(lower)) {
    const query = stringField(rawInput, ["query", "Query", "search_query", "q"]);
    return {
      kind: "web_search",
      ...(query !== undefined ? { patterns: [query] } : {}),
      status,
      title: "Web search",
      createdAt: input.createdAt,
    };
  }

  return {
    kind: "dynamic_tool",
    toolName: name.length > 0 ? name : null,
    input: sanitizedInput ?? {},
    ...(boundedOutput !== undefined ? { output: boundedOutput } : {}),
    status,
    title: toolSummary ?? (name.length > 0 ? name : null),
    createdAt: input.createdAt,
  };
}

function errorCodeString(code: unknown): string | null {
  if (typeof code === "string" && code.trim().length > 0) return code.trim().slice(0, 128);
  if (typeof code === "number" && Number.isFinite(code)) return String(code);
  return null;
}

/**
 * Parses Antigravity transcript records into visible user/assistant messages and rich timeline
 * items (reasoning, typed tool calls/results, attachments, compactions, and errors).
 */
export function parseAntigravityTranscriptRecords(input: {
  readonly records: ReadonlyArray<AntigravityTranscriptRecordLike>;
  readonly fallbackTimestamp: string;
  readonly maxMessages: number;
}): AntigravityParsedConversation | "empty" | null {
  let model: string | null = null;
  let derivedTitle: string | undefined;
  const allMessages: Array<{
    readonly message: AntigravityParsedMessage;
    readonly itemIndex: number;
  }> = [];
  const allItems: Array<AntigravityParsedHistoryItem> = [];
  const antigravityDriver = ProviderDriverKind.make("antigravity");

  const records = input.records;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const createdAt = normalizeTimestamp(record.created_at, input.fallbackTimestamp);

    if (record.model?.trim()) {
      model = record.model.trim();
    }

    if (record.type === "USER_INPUT") {
      const visible = antigravityVisibleText(record);
      const mediaRefs = extractMediaRefs(record.media);
      const text = visible?.text ?? (mediaRefs.length > 0 ? "[Attached media]" : "");
      if (text.length === 0) continue;
      if (derivedTitle === undefined) {
        derivedTitle = deriveAntigravityTitle(text);
      }
      const message: AntigravityParsedMessage = { role: "user", text, createdAt };
      const itemIndex = allItems.length;
      allItems.push({
        kind: "message",
        message,
        ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
      });
      allMessages.push({ message, itemIndex });
      continue;
    }

    if (record.type === "PLANNER_RESPONSE") {
      const thinking = record.thinking?.trim();
      if (thinking && thinking.length > 0) {
        allItems.push({
          kind: "message",
          message: {
            role: "reasoning",
            text: boundAntigravityToolText(thinking, REASONING_TEXT_CAP),
            createdAt,
          },
        });
      }

      const visible = antigravityVisibleText(record);
      if (visible !== null) {
        const message: AntigravityParsedMessage = {
          role: "assistant",
          text: visible.text,
          createdAt,
        };
        const itemIndex = allItems.length;
        allItems.push({ kind: "message", message });
        allMessages.push({ message, itemIndex });
      }

      const toolCalls = record.tool_calls ?? [];
      if (toolCalls.length > 0) {
        // Pair sequential GENERIC records directly following this PLANNER_RESPONSE.
        const pairedResults: Array<AntigravityTranscriptRecordLike> = [];
        let lookahead = index + 1;
        while (
          lookahead < records.length &&
          pairedResults.length < toolCalls.length &&
          records[lookahead]?.type === "GENERIC"
        ) {
          pairedResults.push(records[lookahead]!);
          lookahead += 1;
        }
        for (const [callIndex, call] of toolCalls.entries()) {
          const resultRecord = pairedResults[callIndex];
          allItems.push(
            toolCallToHistoryItem({
              call,
              resultRecord,
              createdAt: normalizeTimestamp(resultRecord?.created_at, createdAt),
            }),
          );
        }
        index = lookahead - 1;
      }

      const plannerError = record.error?.trim();
      if (plannerError && plannerError.length > 0 && visible === null && toolCalls.length === 0) {
        allItems.push({
          kind: "error",
          message: boundAntigravityToolText(plannerError, ERROR_MESSAGE_CAP),
          code: errorCodeString(record.error_code),
          createdAt,
        });
      }
      continue;
    }

    if (record.type === "CHECKPOINT") {
      const summary =
        typeof record.content === "string" && record.content.trim().length > 0
          ? boundAntigravityToolText(record.content.trim(), TOOL_OUTPUT_CAP)
          : undefined;
      const beforeTokens =
        typeof record.input_tokens === "number" &&
        Number.isInteger(record.input_tokens) &&
        record.input_tokens >= 0
          ? record.input_tokens +
            (typeof record.cache_read_tokens === "number" &&
            Number.isInteger(record.cache_read_tokens) &&
            record.cache_read_tokens >= 0
              ? record.cache_read_tokens
              : 0)
          : undefined;
      const afterTokens =
        typeof record.output_tokens === "number" &&
        Number.isInteger(record.output_tokens) &&
        record.output_tokens >= 0
          ? record.output_tokens
          : undefined;
      allItems.push({
        kind: "compaction",
        driver: antigravityDriver,
        ...(summary !== undefined ? { summary } : {}),
        ...(beforeTokens !== undefined ? { beforeTokenCount: beforeTokens } : {}),
        ...(afterTokens !== undefined ? { afterTokenCount: afterTokens } : {}),
        createdAt,
      });
      continue;
    }

    if (record.type === "ERROR_MESSAGE") {
      const errorText = record.error?.trim();
      if (errorText && errorText.length > 0) {
        allItems.push({
          kind: "error",
          message: boundAntigravityToolText(errorText, ERROR_MESSAGE_CAP),
          code: errorCodeString(record.error_code),
          createdAt,
        });
      }
    }
  }

  if (allMessages.length === 0) return "empty";
  const firstUserEntry = allMessages.find((entry) => entry.message.role === "user");
  if (firstUserEntry === undefined) return null;

  let retainedEntries = allMessages;
  let retainedItems = allItems;
  if (allMessages.length > input.maxMessages) {
    const tailEntries = allMessages.slice(-input.maxMessages);
    const hasFirst = tailEntries.includes(firstUserEntry);
    const keptTail = hasFirst ? tailEntries : allMessages.slice(-(input.maxMessages - 1));
    const tailStartItemIndex = keptTail[0]?.itemIndex ?? allItems.length;
    retainedEntries = hasFirst ? keptTail : [firstUserEntry, ...keptTail];
    const firstItem = allItems[firstUserEntry.itemIndex]!;
    retainedItems = hasFirst
      ? allItems.slice(tailStartItemIndex)
      : [firstItem, ...allItems.slice(tailStartItemIndex)];
  }

  // Bound total non-message activity items while preserving every retained user/assistant message.
  if (retainedItems.length > MAX_HISTORY_ITEMS) {
    const messageSet = new Set<ImportedHistoryMessage>(
      retainedEntries.map((entry) => entry.message),
    );
    let extrasAllowed = Math.max(0, MAX_HISTORY_ITEMS - retainedEntries.length);
    const compacted: Array<AntigravityParsedHistoryItem> = [];
    // Prefer keeping the most recent activity items when trimming.
    for (let index = retainedItems.length - 1; index >= 0; index -= 1) {
      const item = retainedItems[index]!;
      const isCoreMessage =
        item.kind === "message" &&
        (item.message.role === "user" || item.message.role === "assistant") &&
        messageSet.has(item.message);
      if (isCoreMessage) {
        compacted.push(item);
      } else if (extrasAllowed > 0) {
        compacted.push(item);
        extrasAllowed -= 1;
      }
    }
    retainedItems = compacted.toReversed();
  }

  return {
    model,
    derivedTitle,
    messages: retainedEntries.map((entry) => entry.message),
    historyItems: retainedItems,
    omittedMessageCount: allMessages.length - retainedEntries.length,
  };
}

/**
 * Reads user-facing `.md` plan artifacts from `brain/<conversationId>/` that have a sibling
 * `<name>.md.metadata.json` with `userFacing: true`. Rejects symlinks and caps size/count.
 */
export const readAntigravityPlanArtifacts = Effect.fn("readAntigravityPlanArtifacts")(
  function* (input: {
    readonly conversationId: string;
    readonly sourceFilePath: string;
    readonly fallbackTimestamp: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sourceStore = yield* resolveAntigravitySourceStore({
      conversationId: input.conversationId,
      filePath: input.sourceFilePath,
    }).pipe(Effect.option);
    if (Option.isNone(sourceStore)) {
      return [] as ReadonlyArray<Extract<ImportedHistoryItem, { readonly kind: "proposed_plan" }>>;
    }

    const brainDir = path.join(
      sourceStore.value.storeDirectory,
      "brain",
      sourceStore.value.conversationId,
    );
    const entries = yield* fs
      .readDirectoryEntries(brainDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<FileSystem.DirectoryEntry>));

    const artifacts: Array<Extract<ImportedHistoryItem, { readonly kind: "proposed_plan" }>> = [];
    for (const entry of entries) {
      if (artifacts.length >= MAX_PLAN_ARTIFACTS) break;
      if (entry.type !== "File" || !entry.name.endsWith(".md")) continue;
      const mdPath = path.join(brainDir, entry.name);
      const metaPath = `${mdPath}.metadata.json`;

      const mdReal = yield* fs.realPath(mdPath).pipe(Effect.orElseSucceed(() => ""));
      const metaReal = yield* fs.realPath(metaPath).pipe(Effect.orElseSucceed(() => ""));
      if (
        mdReal.length === 0 ||
        metaReal.length === 0 ||
        normalizeProjectPathForComparison(mdReal) !==
          normalizeProjectPathForComparison(path.resolve(mdPath)) ||
        normalizeProjectPathForComparison(metaReal) !==
          normalizeProjectPathForComparison(path.resolve(metaPath))
      ) {
        continue;
      }

      const mdStat = yield* fs.lstat(mdPath).pipe(Effect.option);
      const metaStat = yield* fs.lstat(metaPath).pipe(Effect.option);
      if (
        Option.isNone(mdStat) ||
        Option.isNone(metaStat) ||
        mdStat.value.type !== "File" ||
        metaStat.value.type !== "File" ||
        Number(mdStat.value.size) === 0 ||
        Number(mdStat.value.size) > MAX_PLAN_ARTIFACT_BYTES ||
        Number(metaStat.value.size) > MAX_PLAN_ARTIFACT_BYTES
      ) {
        continue;
      }

      const metaText = yield* fs.readFileString(metaPath).pipe(Effect.orElseSucceed(() => ""));
      const metadata = decodeArtifactMetadata(metaText);
      if (Option.isNone(metadata) || metadata.value.userFacing !== true) continue;

      const markdown = yield* fs.readFileString(mdPath).pipe(Effect.orElseSucceed(() => ""));
      if (markdown.trim().length === 0) continue;

      const stem = path
        .basename(entry.name, ".md")
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64);
      const planSlug = stem.length > 0 ? stem : `artifact-${artifacts.length + 1}`;
      artifacts.push({
        kind: "proposed_plan",
        planSlug,
        markdown: markdown.trim(),
        title: metadata.value.summary?.trim() || path.basename(entry.name, ".md"),
        createdAt: normalizeTimestamp(metadata.value.updatedAt, input.fallbackTimestamp),
      });
    }

    return artifacts;
  },
);
