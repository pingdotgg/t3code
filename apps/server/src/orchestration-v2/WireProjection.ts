import { isIntermediateCheckpointBaseline } from "@t3tools/contracts";
import type {
  CheckpointId,
  MessageId,
  NodeId,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointFileTotals,
  OrchestrationV2DomainEvent,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2StoredEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts";
import {
  dedupeSubagentBodies,
  dedupeTurnItemBodies,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import {
  MCP_APP_OUTPUT_KEY,
  readMcpAppReference,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  omitToolOutputImageData,
  previewRecordingIdFromToolItem,
  toolOutputImageBlocks,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";

// A checkpoint over vendored or generated trees can list 15k+ files; the card needs a prefix.
const MAX_WIRE_CHECKPOINT_FILES = 200;
const MAX_DETAIL_STRING_BYTES = 32_768;
const MAX_DYNAMIC_VALUE_BYTES = 16_384;
const MAX_ON_DEMAND_BYTES = 256 * 1024;
const MAX_PERSISTED_TOOL_OUTPUT_BYTES = 51_200;
const MAX_TOOL_OUTPUT_WALK_DEPTH = 32;
const COMPACT_REASONING_THRESHOLD_CHARS = 240;
const COMPACT_REASONING_PREVIEW_CHARS = 200;
const COMPACT_SUBAGENT_PROMPT_PREVIEW_CHARS = 280;
const COMPACT_SUBAGENT_RESULT_PREVIEW_CHARS = 320;
// Same link shape clients strip from subagent card text.
const MARKDOWN_LINK = /!?\[([^\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g;
const TRUNCATION_MARKER = "\n… output truncated for transport";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf8");

interface WireProjectionOptions {
  readonly compactItemBodies?: boolean;
}

function isSettledTurnItemStatus(status: OrchestrationV2TurnItemStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

const previewGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function cutPreviewGraphemes(text: string, limit: number): string {
  const boundaries = [0];
  for (const { index, segment } of previewGraphemes.segment(text)) {
    if (index + segment.length > limit) break;
    boundaries.push(index + segment.length);
  }
  // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
  let end = boundaries.pop() ?? 0;
  while (end > 0 && /^\p{M}/u.test(text.slice(end, end + 2))) end = boundaries.pop() ?? 0;
  return `${text.slice(0, end).trimEnd()}…`;
}

function compactSingleLinePreview(value: string, maxChars: number): string {
  let out = "";
  let pendingSpace = false;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]!;
    if (/\s/u.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += ch;
    if (out.length > maxChars) break;
  }
  return out.length <= maxChars ? out : cutPreviewGraphemes(out, Math.max(0, maxChars - 1));
}

// Preserve a leading `**Heading**\n` boundary so `liveThoughtLine` still extracts the heading.
function compactReasoningPreview(value: string, maxChars: number): string {
  const headingMatch = /^\s*(\*\*[^*\r\n]+\*\*)[ \t]*\r?\n/.exec(value);
  if (headingMatch === null) return compactSingleLinePreview(value, maxChars);
  const heading = headingMatch[1]!;
  if (heading.length > maxChars) return compactSingleLinePreview(value, maxChars);
  const rest = value.slice(headingMatch[0].length);
  const remaining = maxChars - heading.length - 1;
  if (remaining <= 1) {
    if (rest.trim().length === 0) return heading;
    return remaining === 1 ? `${heading}\n…` : heading;
  }
  const bodyPreview = compactSingleLinePreview(rest, remaining);
  return bodyPreview.length === 0 ? heading : `${heading}\n${bodyPreview}`;
}

function computeCheckpointFilesTotal(
  files: OrchestrationV2Checkpoint["files"],
): OrchestrationV2CheckpointFileTotals {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { count: files.length, additions, deletions };
}

type CompactableSubagent = {
  readonly status: OrchestrationV2Subagent["status"];
  readonly title: string | null;
  readonly prompt: string;
  readonly progress?: string | undefined;
  readonly result: string | null;
  readonly promptOmitted?: true;
  readonly resultOmitted?: true;
};

function compactSettledSubagentBodies<T extends CompactableSubagent>(value: T): T {
  if (!isSettledTurnItemStatus(value.status)) return value;
  const hasTitle = Boolean(value.title?.trim());
  const hasFallbackText = Boolean(value.result?.trim() || value.progress?.trim());
  let nextPrompt = value.prompt;
  let nextPromptOmitted = value.promptOmitted;
  if (hasTitle && hasFallbackText) {
    if (value.prompt.length > 0) {
      nextPrompt = "";
      nextPromptOmitted = true;
    }
  } else if (value.prompt.length > COMPACT_SUBAGENT_PROMPT_PREVIEW_CHARS) {
    nextPrompt = compactSingleLinePreview(value.prompt, COMPACT_SUBAGENT_PROMPT_PREVIEW_CHARS);
    nextPromptOmitted = true;
  }

  let nextResult = value.result;
  let nextResultOmitted = value.resultOmitted;
  // Failed subagents carry error diagnostics in `result`, and `projection.subagents` has no fetch RPC.
  if (
    value.status !== "failed" &&
    value.result !== null &&
    value.result.length > COMPACT_SUBAGENT_RESULT_PREVIEW_CHARS
  ) {
    // A long link destination would otherwise fill the preview and cut the text after it.
    nextResult = compactSingleLinePreview(
      value.result.replace(MARKDOWN_LINK, "$1"),
      COMPACT_SUBAGENT_RESULT_PREVIEW_CHARS,
    );
    nextResultOmitted = true;
  }

  if (
    nextPrompt === value.prompt &&
    nextPromptOmitted === value.promptOmitted &&
    nextResult === value.result &&
    nextResultOmitted === value.resultOmitted
  ) {
    return value;
  }
  return {
    ...value,
    prompt: nextPrompt,
    result: nextResult,
    ...(nextPromptOmitted === true ? { promptOmitted: true as const } : {}),
    ...(nextResultOmitted === true ? { resultOmitted: true as const } : {}),
  };
}

function compactSubagentRecordForWire(subagent: OrchestrationV2Subagent): OrchestrationV2Subagent {
  return compactSettledSubagentBodies(subagent);
}

function omitCheckpointRecordFiles(
  checkpoint: OrchestrationV2Checkpoint,
): OrchestrationV2Checkpoint {
  if (checkpoint.files.length === 0) return checkpoint;
  return {
    ...checkpoint,
    files: [],
    filesTotal: checkpoint.filesTotal ?? computeCheckpointFilesTotal(checkpoint.files),
  };
}

function omitCheckpointTurnItemFiles(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "checkpoint" || item.files.length === 0) return item;
  return {
    ...item,
    files: [],
    filesTotal: item.filesTotal ?? computeCheckpointFilesTotal(item.files),
    filesOmitted: true,
  };
}

function compactTurnItemBodyForWire(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "reasoning": {
      if (
        item.streaming ||
        !isSettledTurnItemStatus(item.status) ||
        item.text.length <= COMPACT_REASONING_THRESHOLD_CHARS
      ) {
        return item;
      }
      const preview = compactReasoningPreview(item.text, COMPACT_REASONING_PREVIEW_CHARS);
      if (preview.length === 0) {
        return { ...item, text: "" };
      }
      return {
        ...item,
        text: preview,
        textOmitted: true,
      };
    }
    case "subagent":
      return compactSettledSubagentBodies(item);
    case "checkpoint":
      return omitCheckpointTurnItemFiles(item);
    default:
      return item;
  }
}

export function omitProjectionCheckpointFilesForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  let checkpointsChanged = false;
  const checkpoints = projection.checkpoints.map((checkpoint) => {
    const next = omitCheckpointRecordFiles(checkpoint);
    if (next !== checkpoint) checkpointsChanged = true;
    return next;
  });

  const mapped = new Map<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  let itemsChanged = false;
  const once = (item: OrchestrationV2TurnItem) => {
    let next = mapped.get(item);
    if (next === undefined) {
      next = omitCheckpointTurnItemFiles(item);
      mapped.set(item, next);
      if (next !== item) itemsChanged = true;
    }
    return next;
  };
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    const item = once(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const turnItems = projection.turnItems.map(once);

  if (!checkpointsChanged && !itemsChanged) return projection;
  return {
    ...projection,
    ...(checkpointsChanged ? { checkpoints } : {}),
    ...(itemsChanged ? { turnItems, visibleTurnItems } : {}),
  };
}

/** Keeps shared `turnItems`/`visibleTurnItems` object identity so snapshot compaction still applies. */
export function compactProjectionItemBodiesForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  let subagentsChanged = false;
  const subagents = projection.subagents.map((subagent) => {
    const next = compactSubagentRecordForWire(subagent);
    if (next !== subagent) subagentsChanged = true;
    return next;
  });

  const mapped = new Map<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  let itemsChanged = false;
  const once = (item: OrchestrationV2TurnItem) => {
    let next = mapped.get(item);
    if (next === undefined) {
      next = compactTurnItemBodyForWire(item);
      mapped.set(item, next);
      if (next !== item) itemsChanged = true;
    }
    return next;
  };
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    const item = once(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const turnItems = projection.turnItems.map(once);

  if (!subagentsChanged && !itemsChanged) return projection;
  return {
    ...projection,
    ...(subagentsChanged ? { subagents } : {}),
    ...(itemsChanged ? { turnItems, visibleTurnItems } : {}),
  };
}

export function compactHistoryPageForWire<
  T extends {
    readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
    readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  },
>(page: T): T {
  let itemsChanged = false;
  const items = page.items.map((row) => {
    const item = compactTurnItemBodyForWire(row.item);
    if (item === row.item) return row;
    itemsChanged = true;
    return { ...row, item };
  });
  let subagentsChanged = false;
  const subagents = page.subagents?.map((subagent) => {
    const next = compactSubagentRecordForWire(subagent);
    if (next !== subagent) subagentsChanged = true;
    return next;
  });
  if (!itemsChanged && !subagentsChanged) return page;
  return {
    ...page,
    ...(itemsChanged ? { items } : {}),
    ...(subagentsChanged && subagents !== undefined ? { subagents } : {}),
  };
}

export function compactThreadStreamItemForWire(
  item: OrchestrationV2ThreadStreamItem,
): OrchestrationV2ThreadStreamItem {
  if (item.kind !== "event") return item;
  const { event } = item;
  switch (event.type) {
    case "turn-item.updated": {
      const payload = compactTurnItemBodyForWire(event.payload);
      return payload === event.payload ? item : { ...item, event: { ...event, payload } };
    }
    case "subagent.updated": {
      const payload = compactSubagentRecordForWire(event.payload);
      return payload === event.payload ? item : { ...item, event: { ...event, payload } };
    }
    default:
      return item;
  }
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  // UTF-8 needs at least one byte per UTF-16 unit; encode only a potentially fitting prefix.
  // Streaming without a flush drops only a split final sequence, not a literal U+FFFD.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    Buffer.from(value.slice(0, maxBytes), "utf8").subarray(0, maxBytes),
    { stream: true },
  );
}

function jsonStringCharBytes(
  value: string,
  index: number,
): { readonly bytes: number; readonly units: number } {
  const code = value.charCodeAt(index);
  if (code >= 0x20 && code <= 0x7e) {
    return { bytes: code === 0x22 || code === 0x5c ? 2 : 1, units: 1 };
  }
  if (code < 0x20) {
    if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      return { bytes: 2, units: 1 };
    }
    return { bytes: 6, units: 1 };
  }
  if (code < 0x80) return { bytes: 1, units: 1 };
  if (code < 0x800) return { bytes: 2, units: 1 };
  if (code >= 0xd800 && code <= 0xdbff) {
    if (index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        return { bytes: 4, units: 2 };
      }
    }
    return { bytes: 6, units: 1 };
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    return { bytes: 6, units: 1 };
  }
  return { bytes: 3, units: 1 };
}

function jsonStringCharBytesBackward(
  value: string,
  endExclusive: number,
): { readonly bytes: number; readonly units: number } {
  const index = endExclusive - 1;
  const code = value.charCodeAt(index);
  if (code >= 0xdc00 && code <= 0xdfff && index > 0) {
    const prev = value.charCodeAt(index - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return { bytes: 4, units: 2 };
    }
    return { bytes: 6, units: 1 };
  }
  if (code >= 0xd800 && code <= 0xdbff) {
    return { bytes: 6, units: 1 };
  }
  return jsonStringCharBytes(value, index);
}

/** Exact UTF-8 byte length of a string's JSON-escaped body (excluding outer quotes). */
function jsonStringContentByteLength(value: string, stopAfter?: number): number {
  let bytes = 0;
  for (let index = 0; index < value.length;) {
    const step = jsonStringCharBytes(value, index);
    bytes += step.bytes;
    index += step.units;
    if (stopAfter !== undefined && bytes > stopAfter) {
      return bytes;
    }
  }
  return bytes;
}

function jsonStringPrefix(value: string, maxJsonContentBytes: number): string {
  if (maxJsonContentBytes <= 0 || value.length === 0) return "";
  let bytes = 0;
  let end = 0;
  while (end < value.length) {
    const step = jsonStringCharBytes(value, end);
    if (bytes + step.bytes > maxJsonContentBytes) break;
    bytes += step.bytes;
    end += step.units;
  }
  return value.slice(0, end);
}

function jsonStringSuffix(value: string, maxJsonContentBytes: number): string {
  if (maxJsonContentBytes <= 0 || value.length === 0) return "";
  let bytes = 0;
  let start = value.length;
  while (start > 0) {
    const step = jsonStringCharBytesBackward(value, start);
    if (bytes + step.bytes > maxJsonContentBytes) break;
    bytes += step.bytes;
    start -= step.units;
  }
  return value.slice(start);
}

function toolOutputTruncationNotice(omittedBytes: number): string {
  const kb = Math.max(1, Math.round(omittedBytes / 1024));
  return `\n... [truncated ${kb} KB of output] ...\n`;
}

/** Cap persisted tool output text within a JSON-encoded byte budget keeping head + tail. */
function truncateToolOutputTextForJson(
  value: string,
  maxJsonContentBytes = MAX_PERSISTED_TOOL_OUTPUT_BYTES - 2,
): string {
  if (maxJsonContentBytes <= 0) return "";
  if (jsonStringContentByteLength(value, maxJsonContentBytes) <= maxJsonContentBytes) {
    return value;
  }
  const totalRawBytes = Buffer.byteLength(value, "utf8");
  const worstCaseNoticeJsonBytes = jsonStringContentByteLength(
    toolOutputTruncationNotice(Math.max(1, totalRawBytes)),
  );
  if (maxJsonContentBytes <= worstCaseNoticeJsonBytes) {
    return jsonStringPrefix(value, maxJsonContentBytes);
  }
  const contentBudget = maxJsonContentBytes - worstCaseNoticeJsonBytes;
  const headBudget = Math.floor(contentBudget / 2);
  const tailBudget = contentBudget - headBudget;
  const head = jsonStringPrefix(value, headBudget);
  const tail = jsonStringSuffix(value, tailBudget);
  const keptRawBytes = Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8");
  const notice = toolOutputTruncationNotice(Math.max(1, totalRawBytes - keptRawBytes));
  return `${head}${notice}${tail}`;
}

function truncateDetail(
  value: string | undefined,
  maxBytes = MAX_DETAIL_STRING_BYTES,
): string | undefined {
  if (
    value === undefined ||
    (value.length <= maxBytes && Buffer.byteLength(value, "utf8") <= maxBytes)
  ) {
    return value;
  }
  // The marker counts toward the cap, so projecting truncated text again leaves it unchanged.
  const budget = maxBytes - TRUNCATION_MARKER_BYTES;
  const prefix = utf8Prefix(value, budget);
  return `${prefix}${TRUNCATION_MARKER}`;
}

function collectServedImageBlocks(value: unknown): ReadonlySet<unknown> {
  if (typeof value !== "object" || value === null) return new Set();
  const blocks = toolOutputImageBlocks(value);
  return blocks.length === 0 ? new Set() : new Set(blocks);
}

function readImageSourceRecord(
  record: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return typeof record.source === "object" &&
    record.source !== null &&
    !Array.isArray(record.source)
    ? (record.source as Record<string, unknown>)
    : undefined;
}

function omitServedImagePayload(block: unknown): unknown {
  if (typeof block !== "object" || block === null || Array.isArray(block)) return block;
  const record = block as Record<string, unknown>;
  const sourceRecord = readImageSourceRecord(record);
  if (sourceRecord !== undefined) {
    return typeof sourceRecord.data === "string"
      ? { ...record, source: { ...sourceRecord, data: "" } }
      : record;
  }
  if (typeof record.data === "string") {
    return { ...record, data: "" };
  }
  return record;
}

function omitServedImageBlock(block: unknown, servedImages: ReadonlySet<unknown>): unknown {
  if (!servedImages.has(block)) return block;
  return omitServedImagePayload(block);
}

function omitServedImagesForMeasurement(
  value: unknown,
  servedImages: ReadonlySet<unknown>,
): unknown {
  if (servedImages.size === 0) return value;
  if (Array.isArray(value)) {
    return value.map((block) => omitServedImageBlock(block, servedImages));
  }
  if (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as Record<string, unknown>).content)
  ) {
    const record = value as Record<string, unknown>;
    return {
      ...record,
      content: (record.content as ReadonlyArray<unknown>).map((block) =>
        omitServedImageBlock(block, servedImages),
      ),
    };
  }
  return omitServedImageBlock(value, servedImages);
}

function trySerializeForMeasurement(
  value: unknown,
  servedImages: ReadonlySet<unknown>,
): { readonly json: string; readonly bytes: number } | undefined {
  try {
    const json = JSON.stringify(omitServedImagesForMeasurement(value, servedImages));
    if (json === undefined) return undefined;
    return { json, bytes: Buffer.byteLength(json, "utf8") };
  } catch {
    return undefined;
  }
}

function measureAndCollectLargeStrings(
  value: unknown,
  servedImages: ReadonlySet<unknown>,
  largeStrings: Array<number>,
  depth: number,
  budget: number,
): number {
  if (value === null || value === undefined) return 4;
  if (depth > MAX_TOOL_OUTPUT_WALK_DEPTH) return budget + 1;
  if (typeof value === "string") {
    const contentBytes = jsonStringContentByteLength(value, budget);
    if (contentBytes > 512) largeStrings.push(contentBytes);
    return contentBytes + 2;
  }
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "number") return Number.isFinite(value) ? String(value).length : 4;
  if (typeof value !== "object") return budget + 1;
  if (servedImages.has(value)) {
    return measureAndCollectLargeStrings(
      omitServedImagePayload(value),
      new Set(),
      largeStrings,
      depth,
      budget,
    );
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") return budget + 1;
  if (Array.isArray(value)) {
    let total = 2;
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) total += 1;
      const entry = value[index];
      total +=
        entry === undefined || typeof entry === "function" || typeof entry === "symbol"
          ? 4
          : measureAndCollectLargeStrings(entry, servedImages, largeStrings, depth + 1, budget);
    }
    return total;
  }
  let total = 2;
  let count = 0;
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const entry = record[key];
    if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
      continue;
    }
    if (count > 0) total += 1;
    count += 1;
    total +=
      jsonStringContentByteLength(key) +
      3 +
      measureAndCollectLargeStrings(entry, servedImages, largeStrings, depth + 1, budget);
  }
  return total;
}

function capStringsInToolOutput(
  value: unknown,
  servedImages: ReadonlySet<unknown>,
  perStringBudget: number,
  depth: number,
): unknown {
  if (depth > MAX_TOOL_OUTPUT_WALK_DEPTH || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return truncateToolOutputTextForJson(value, perStringBudget);
  }
  if (typeof value !== "object") return value;
  if (servedImages.has(value)) {
    if (Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    const sourceRecord = readImageSourceRecord(record);
    const exemptSourceRecord =
      sourceRecord !== undefined && typeof sourceRecord.data === "string"
        ? sourceRecord
        : undefined;
    const exemptTopLevelData = sourceRecord === undefined && typeof record.data === "string";
    let next: Record<string, unknown> | undefined;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      if (exemptTopLevelData && key === "data") continue;
      const entry = record[key];
      let capped: unknown;
      if (exemptSourceRecord !== undefined && key === "source") {
        let nextSource: Record<string, unknown> | undefined;
        for (const sourceKey in exemptSourceRecord) {
          if (!Object.hasOwn(exemptSourceRecord, sourceKey) || sourceKey === "data") continue;
          const sourceEntry = exemptSourceRecord[sourceKey];
          const cappedSource = capStringsInToolOutput(
            sourceEntry,
            servedImages,
            perStringBudget,
            depth + 2,
          );
          if (cappedSource !== sourceEntry) {
            nextSource ??= { ...exemptSourceRecord };
            nextSource[sourceKey] = cappedSource;
          }
        }
        capped = nextSource ?? entry;
      } else {
        capped = capStringsInToolOutput(entry, servedImages, perStringBudget, depth + 1);
      }
      if (capped !== entry) {
        next ??= { ...record };
        next[key] = capped;
      }
    }
    return next ?? record;
  }
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      const capped = capStringsInToolOutput(entry, servedImages, perStringBudget, depth + 1);
      if (capped !== entry) {
        next ??= value.slice();
        next[index] = capped;
      }
    }
    return next ?? value;
  }
  const record = value as Record<string, unknown>;
  let next: Record<string, unknown> | undefined;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const entry = record[key];
    const capped = capStringsInToolOutput(entry, servedImages, perStringBudget, depth + 1);
    if (capped !== entry) {
      next ??= { ...record };
      next[key] = capped;
    }
  }
  return next ?? record;
}

function preservedToolOutputMetadata(
  output: unknown,
  toolName: string | null | undefined,
): Record<string, unknown> | undefined {
  const compact = compactDynamicToolOutput(output, toolName);
  const recordingId =
    compact?.isError === true ? undefined : previewRecordingIdFromToolItem({ toolName, output });
  if (recordingId !== undefined) {
    return { ...compact, id: recordingId };
  }
  return compact === undefined ? undefined : { ...compact };
}

function samePreservedMetadata(
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined,
): boolean {
  if (left === undefined) return right === undefined;
  if (right === undefined) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function isExactStringArray(raw: unknown, expected: ReadonlyArray<string> | undefined): boolean {
  if (expected === undefined) return raw === undefined;
  return (
    Array.isArray(raw) &&
    raw.length === expected.length &&
    raw.every((entry, index) => entry === expected[index])
  );
}

function isNormalizedMcpAppReference(raw: unknown, normalized: McpAppReference): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length !== Object.keys(normalized).length) return false;
  if (
    record.attachmentId !== normalized.attachmentId ||
    record.server !== normalized.server ||
    record.tool !== normalized.tool ||
    record.resourceUri !== normalized.resourceUri ||
    record.prefersBorder !== normalized.prefersBorder
  ) {
    return false;
  }
  if (normalized.csp === undefined) {
    if (record.csp !== undefined) return false;
  } else {
    if (typeof record.csp !== "object" || record.csp === null || Array.isArray(record.csp)) {
      return false;
    }
    const rawCsp = record.csp as Record<string, unknown>;
    if (Object.keys(rawCsp).length !== Object.keys(normalized.csp).length) return false;
    if (
      !isExactStringArray(rawCsp.connectDomains, normalized.csp.connectDomains) ||
      !isExactStringArray(rawCsp.resourceDomains, normalized.csp.resourceDomains) ||
      !isExactStringArray(rawCsp.frameDomains, normalized.csp.frameDomains) ||
      !isExactStringArray(rawCsp.baseUriDomains, normalized.csp.baseUriDomains)
    ) {
      return false;
    }
  }
  if (normalized.permissions === undefined) {
    if (record.permissions !== undefined) return false;
  } else {
    if (
      typeof record.permissions !== "object" ||
      record.permissions === null ||
      Array.isArray(record.permissions)
    ) {
      return false;
    }
    const rawPerms = record.permissions as Record<string, unknown>;
    const permKeys = Object.keys(normalized.permissions);
    if (Object.keys(rawPerms).length !== permKeys.length) return false;
    for (const key of permKeys) {
      const entry = rawPerms[key];
      if (
        typeof entry !== "object" ||
        entry === null ||
        Array.isArray(entry) ||
        Object.keys(entry as Record<string, unknown>).length !== 0
      ) {
        return false;
      }
    }
  }
  return true;
}

function extractSingleContentBlockText(
  output: unknown,
  servedImages: ReadonlySet<unknown>,
): string | undefined {
  let blocks: ReadonlyArray<unknown> | undefined;
  if (Array.isArray(output)) {
    blocks = output;
  } else if (typeof output === "object" && output !== null) {
    const record = output as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      Array.isArray(record.content) &&
      keys.every((key) => key === "content" || key === "isError")
    ) {
      blocks = record.content;
    }
  }
  if (blocks === undefined) return undefined;
  let text: string | undefined;
  for (const block of blocks) {
    if (servedImages.has(block)) continue;
    if (
      text === undefined &&
      typeof block === "object" &&
      block !== null &&
      !Array.isArray(block) &&
      (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string" &&
      Object.keys(block as Record<string, unknown>).length === 2
    ) {
      text = (block as Record<string, unknown>).text as string;
      continue;
    }
    return undefined;
  }
  return text;
}

function buildBoundedFallbackOutput(input: {
  readonly baseText: string;
  readonly metadata: Record<string, unknown> | undefined;
  readonly servedImages: ReadonlySet<unknown>;
  readonly budget: number;
  readonly mcpAppResult: boolean;
}): unknown {
  const { baseText, metadata, servedImages, budget, mcpAppResult } = input;
  const plainBoundedString = () => truncateToolOutputTextForJson(baseText, Math.max(0, budget - 2));

  if (metadata === undefined) {
    if (mcpAppResult) {
      const emptyResult = { content: [{ type: "text", text: "" }, ...servedImages] };
      const wrapperBytes = trySerializeForMeasurement(emptyResult, servedImages)?.bytes;
      if (wrapperBytes !== undefined && wrapperBytes <= budget) {
        const boundedText = truncateToolOutputTextForJson(baseText, budget - wrapperBytes);
        return { content: [{ type: "text", text: boundedText }, ...servedImages] };
      }
      if (servedImages.size > 0) {
        const textOnlyResult = { content: [{ type: "text", text: "" }] };
        const textOnlyBytes = trySerializeForMeasurement(textOnlyResult, new Set())?.bytes;
        if (textOnlyBytes !== undefined && textOnlyBytes <= budget) {
          const boundedText = truncateToolOutputTextForJson(baseText, budget - textOnlyBytes);
          return { content: [{ type: "text", text: boundedText }] };
        }
      }
      return plainBoundedString();
    }
    if (servedImages.size === 0) {
      return plainBoundedString();
    }
    const emptyArray = [{ type: "text", text: "" }, ...servedImages];
    const wrapperBytes = trySerializeForMeasurement(emptyArray, servedImages)?.bytes;
    if (wrapperBytes === undefined || wrapperBytes > budget) {
      return plainBoundedString();
    }
    const boundedText = truncateToolOutputTextForJson(baseText, budget - wrapperBytes);
    return [{ type: "text", text: boundedText }, ...servedImages];
  }

  const { isError, ...rest } = metadata;
  const hasStructuredContent = Object.keys(rest).length > 0;
  const makeEnvelope = (text: string, includeStructured: boolean, includeImages: boolean) => ({
    ...(isError === true ? { isError: true as const } : {}),
    ...(includeStructured && hasStructuredContent ? { structuredContent: rest } : {}),
    content: [{ type: "text", text }, ...(includeImages ? servedImages : [])],
  });

  const candidates: Array<{
    readonly includeStructured: boolean;
    readonly includeImages: boolean;
  }> = [];
  if (hasStructuredContent) {
    candidates.push({ includeStructured: true, includeImages: servedImages.size > 0 });
    if (servedImages.size > 0) {
      candidates.push({ includeStructured: true, includeImages: false });
    }
  }
  if (isError === true) {
    candidates.push({ includeStructured: false, includeImages: servedImages.size > 0 });
    if (servedImages.size > 0) {
      candidates.push({ includeStructured: false, includeImages: false });
    }
  }

  for (const { includeStructured, includeImages } of candidates) {
    const emptyEnvelope = makeEnvelope("", includeStructured, includeImages);
    const activeImages = includeImages ? servedImages : new Set<unknown>();
    const wrapperBytes = trySerializeForMeasurement(emptyEnvelope, activeImages)?.bytes;
    if (wrapperBytes !== undefined && wrapperBytes <= budget) {
      const boundedText = truncateToolOutputTextForJson(baseText, budget - wrapperBytes);
      return makeEnvelope(boundedText, includeStructured, includeImages);
    }
  }

  if (servedImages.size > 0) {
    const emptyArray = [{ type: "text", text: "" }, ...servedImages];
    const wrapperBytes = trySerializeForMeasurement(emptyArray, servedImages)?.bytes;
    if (wrapperBytes !== undefined && wrapperBytes <= budget) {
      const boundedText = truncateToolOutputTextForJson(baseText, budget - wrapperBytes);
      return [{ type: "text", text: boundedText }, ...servedImages];
    }
  }

  return plainBoundedString();
}

function boundDynamicToolResultForStorage(
  output: unknown,
  toolName?: string | null,
  budget = MAX_PERSISTED_TOOL_OUTPUT_BYTES,
  depth = 0,
  mcpAppResult = false,
): unknown {
  if (output === undefined || output === null) return output;
  if (typeof output === "string") {
    const contentBudget = Math.max(0, budget - 2);
    if (jsonStringContentByteLength(output, contentBudget) <= contentBudget) {
      return output;
    }
    const metadata = preservedToolOutputMetadata(output, toolName);
    return buildBoundedFallbackOutput({
      baseText: output,
      metadata,
      servedImages: new Set(),
      budget,
      mcpAppResult,
    });
  }
  if (typeof output !== "object") return output;

  // Preserve normalized MCP app envelopes while charging their metadata and depth against the shared budget.
  // Top-level MCP app results use the 256 KiB detail budget so structured app payloads stay intact.
  if (
    depth < MAX_TOOL_OUTPUT_WALK_DEPTH &&
    !Array.isArray(output) &&
    "result" in output &&
    MCP_APP_OUTPUT_KEY in output
  ) {
    const record = output as Record<string, unknown>;
    let app = readMcpAppReference(record[MCP_APP_OUTPUT_KEY]);
    if (app !== undefined) {
      const effectiveBudget = depth === 0 ? MAX_ON_DEMAND_BYTES : budget;
      const envelopeOverheadOf = (candidate: McpAppReference) =>
        Buffer.byteLength(
          JSON.stringify({ [MCP_APP_OUTPUT_KEY]: candidate, result: null }),
          "utf8",
        ) - 4;
      let envelopeOverhead = envelopeOverheadOf(app);
      if (effectiveBudget - envelopeOverhead < 64 && app.csp !== undefined) {
        const { csp: _csp, ...withoutCsp } = app;
        app = withoutCsp;
        envelopeOverhead = envelopeOverheadOf(app);
      }
      const remainingBudget = effectiveBudget - envelopeOverhead;
      if (remainingBudget >= 64) {
        const boundedResult = boundDynamicToolResultForStorage(
          record.result,
          toolName,
          remainingBudget,
          depth + 1,
          true,
        );
        const alreadyNormalized =
          Object.keys(record).length === 2 &&
          isNormalizedMcpAppReference(record[MCP_APP_OUTPUT_KEY], app);
        return alreadyNormalized && boundedResult === record.result
          ? output
          : { [MCP_APP_OUTPUT_KEY]: app, result: boundedResult };
      }
    }
  }

  const servedImages = collectServedImageBlocks(output);
  const largeStrings: Array<number> = [];
  const estimatedBytes = measureAndCollectLargeStrings(
    output,
    servedImages,
    largeStrings,
    depth,
    budget,
  );
  if (estimatedBytes <= budget) {
    return output;
  }

  const metadata = preservedToolOutputMetadata(output, toolName);
  const largeStringSum = largeStrings.reduce((sum, bytes) => sum + bytes, 0);
  const nonLargeOverhead = Math.max(0, estimatedBytes - largeStringSum);
  const perStringBudget =
    largeStrings.length > 0
      ? Math.max(256, Math.floor((budget - nonLargeOverhead) / largeStrings.length))
      : budget;
  const stringCapped = capStringsInToolOutput(output, servedImages, perStringBudget, depth);
  const cappedServedImages =
    stringCapped === output ? servedImages : collectServedImageBlocks(stringCapped);
  const exactCapped = trySerializeForMeasurement(stringCapped, cappedServedImages);
  if (exactCapped !== undefined && exactCapped.bytes <= budget) {
    if (
      stringCapped === output ||
      samePreservedMetadata(metadata, preservedToolOutputMetadata(stringCapped, toolName))
    ) {
      return stringCapped;
    }
  }

  // Fallback when an object has many tiny entries, exceeds walk depth, or string capping broke metadata.
  const baseText =
    extractSingleContentBlockText(output, servedImages) ??
    exactCapped?.json ??
    "Unserializable tool output";
  return buildBoundedFallbackOutput({
    baseText,
    metadata,
    servedImages: cappedServedImages,
    budget,
    mcpAppResult,
  });
}

/** Cap persisted command and dynamic tool outputs at 50 KiB (JSON-encoded) in SQLite while preserving head + tail. */
export function boundToolOutputForStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type === "command_execution") {
    if (item.output === undefined) return item;
    const output = truncateToolOutputTextForJson(item.output, MAX_PERSISTED_TOOL_OUTPUT_BYTES - 2);
    if (output === item.output) return item;
    const failed = item.exitCode === undefined && commandIndicatesFailure(item);
    return {
      ...item,
      output,
      ...(failed ? { outputIndicatesFailure: true } : {}),
    };
  }
  if (item.type === "dynamic_tool") {
    if (item.output === undefined || item.output === null) return item;
    const output = boundDynamicToolResultForStorage(item.output, item.toolName);
    return output === item.output ? item : { ...item, output };
  }
  return item;
}

/** Bound stored diffs to the client wire limit to avoid retaining invisible data in SQLite and heap. */
export function boundFileChangeForStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "file_change") return item;
  const { diffStr, oldStr, newStr } = item;
  const bounded = {
    ...item,
    ...(diffStr === undefined ? {} : { diffStr: truncateDetail(diffStr) }),
    ...(oldStr === undefined ? {} : { oldStr: truncateDetail(oldStr) }),
    ...(newStr === undefined ? {} : { newStr: truncateDetail(newStr) }),
  };
  return bounded.diffStr === diffStr && bounded.oldStr === oldStr && bounded.newStr === newStr
    ? item
    : bounded;
}

function summarizeDynamicValue(value: unknown): unknown {
  let serialized: string;
  try {
    if (typeof value === "string" && value.length > MAX_DYNAMIC_VALUE_BYTES) {
      serialized = value;
    } else {
      const json = JSON.stringify(value) ?? String(value);
      if (Buffer.byteLength(json, "utf8") <= MAX_DYNAMIC_VALUE_BYTES) {
        return value;
      }
      serialized = typeof value === "string" ? value : json;
    }
  } catch {
    serialized = "Unserializable tool output";
  }

  // Splitting and normalizing every line can allocate far more than the input.
  const start = /\S/u.exec(serialized)?.index;
  let firstLine = start === undefined ? "Large tool output" : "";
  let pendingSpace = false;
  for (let index = start ?? serialized.length; index < serialized.length; index += 1) {
    const character = serialized[index]!;
    if (character === "\n") break;
    if (/\s/u.test(character)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace) firstLine += " ";
    firstLine += character;
    pendingSpace = false;
    if (firstLine.length > 160) break;
  }
  const last = firstLine.charCodeAt(158);
  const end = last >= 0xd800 && last <= 0xdbff ? 158 : 159;
  return {
    summary: firstLine.length <= 160 ? firstLine : `${firstLine.slice(0, end).trimEnd()}…`,
    truncated: true,
  };
}

type CheckpointFiles = Pick<OrchestrationV2Checkpoint, "files" | "filesTotal">;

// Same input, same output object: snapshot compaction relies on shared item identity.
const cappedCheckpointFiles = new WeakMap<object, object>();

function capCheckpointFiles<T extends CheckpointFiles>(value: T): T {
  if (value.files.length <= MAX_WIRE_CHECKPOINT_FILES || value.filesTotal !== undefined) {
    return value;
  }
  const cached = cappedCheckpointFiles.get(value);
  if (cached !== undefined) return cached as T;
  const capped = {
    ...value,
    files: value.files.slice(0, MAX_WIRE_CHECKPOINT_FILES),
    filesTotal: computeCheckpointFilesTotal(value.files),
  };
  cappedCheckpointFiles.set(value, capped);
  return capped;
}

// Older servers interpret every runless checkpoint as ordinal zero. Only advertise a
// positive baseline to clients when this server honors its conversation boundary.
function projectRewindCheckpoint(checkpoint: OrchestrationV2Checkpoint) {
  const capped = capCheckpointFiles(checkpoint);
  return isIntermediateCheckpointBaseline(capped) && !capped.conversationOnly
    ? { ...capped, conversationOnly: true as const }
    : capped;
}

/** Idempotent; bounded snapshots that skip `projectThreadProjectionForWire` still need it. */
export function capProjectionCheckpointFilesForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const checkpoints = projection.checkpoints.map(projectRewindCheckpoint);
  const turnItems = projection.turnItems.map(capCheckpointItemFiles);
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    const item = capCheckpointItemFiles(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const unchanged = (next: ReadonlyArray<unknown>, previous: ReadonlyArray<unknown>) =>
    next.every((value, index) => value === previous[index]);
  return unchanged(checkpoints, projection.checkpoints) &&
    unchanged(turnItems, projection.turnItems) &&
    unchanged(visibleTurnItems, projection.visibleTurnItems)
    ? projection
    : { ...projection, checkpoints, turnItems, visibleTurnItems };
}

function capCheckpointItemFiles(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  return item.type === "checkpoint" ? capCheckpointFiles(item) : item;
}

function projectTurnItemForWireBase(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "notification": {
      if (item.source.kind !== "command") return item;
      const detail = truncateDetail(item.detail);
      return detail === item.detail ? item : { ...item, detail, detailTruncated: true };
    }
    case "checkpoint":
      return capCheckpointFiles(item);
    case "handoff": {
      const { summary: _summary, ...projected } = item;
      return projected;
    }
    case "command_execution": {
      const { output, ...projected } = item;
      // A successful search can print "ENOENT" or "exit code 2", so output text
      // decides only when the provider reported no exit code.
      const failed = commandIndicatesFailure(item);
      return {
        ...projected,
        ...(failed ? { outputIndicatesFailure: true } : {}),
        ...(output?.trim() ? { outputOmitted: true } : {}),
      };
    }
    case "file_change": {
      const { diffStr, oldStr: _old, newStr: _new, ...projected } = item;
      return item.status === "failed" && diffStr?.trim()
        ? { ...projected, diffStr: truncateDetail(diffStr) }
        : projected;
    }
    case "subagent":
      return {
        ...item,
        prompt: truncateDetail(item.prompt) ?? "",
        progress: truncateDetail(item.progress),
        result: item.result === null ? null : (truncateDetail(item.result) ?? null),
      };
    case "dynamic_tool": {
      const { output: rawOutput, ...projected } = item;
      const output = compactDynamicToolOutput(rawOutput, item.toolName);
      return {
        ...projected,
        input: summarizeDynamicValue(item.input),
        ...(output === undefined ? {} : { output }),
        ...(hasDynamicValue(rawOutput) ? { outputOmitted: true } : {}),
      };
    }
    default:
      return item;
  }
}

export function projectTurnItemForWire(
  item: OrchestrationV2TurnItem,
  options?: WireProjectionOptions,
): OrchestrationV2TurnItem {
  const projected = projectTurnItemForWireBase(item);
  return options?.compactItemBodies === true ? compactTurnItemBodyForWire(projected) : projected;
}

function hasDynamicValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

function boundDynamicValue(value: unknown): unknown {
  if (value === undefined) return value;
  if (typeof value === "string") return truncateDetail(value, MAX_ON_DEMAND_BYTES);
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    return "Unserializable tool value";
  }
  return Buffer.byteLength(json, "utf8") <= MAX_ON_DEMAND_BYTES
    ? value
    : truncateDetail(json, MAX_ON_DEMAND_BYTES);
}

/** Preserve ordered image markers in truncated output so clients can load images by index. */
function boundToolResult(output: unknown): unknown {
  const omitted = omitToolOutputImageData(output);
  const bounded = boundDynamicValue(omitted);
  if (typeof bounded !== "string" || typeof omitted === "string") return bounded;
  const images = toolOutputImages(omitted);
  return images.length === 0
    ? bounded
    : [
        { type: "text", text: bounded },
        ...images.map((image) => ({ type: "image", mimeType: image.mimeType })),
      ];
}

function boundToolOutput(output: unknown): unknown {
  if (typeof output !== "object" || output === null || !("result" in output)) {
    return boundToolResult(output);
  }
  const app =
    MCP_APP_OUTPUT_KEY in output ? readMcpAppReference(output[MCP_APP_OUTPUT_KEY]) : undefined;
  if (app === undefined) return boundToolResult(output);
  // The app receives this result, so its image data stays unless it is too large to send.
  const fits = boundDynamicValue(output.result) === output.result;
  return {
    [MCP_APP_OUTPUT_KEY]: app,
    result: fits ? output.result : boundToolResult(output.result),
  };
}

export function projectTurnItemForDetail(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "notification":
      return item.source.kind === "command" && item.detail !== undefined
        ? { ...item, detail: truncateDetail(item.detail, MAX_ON_DEMAND_BYTES) ?? "" }
        : item;
    case "command_execution":
      return {
        ...item,
        input: truncateDetail(item.input, MAX_ON_DEMAND_BYTES) ?? "",
        output: truncateDetail(item.output, MAX_ON_DEMAND_BYTES),
      };
    case "dynamic_tool":
      return {
        ...item,
        input: boundDynamicValue(item.input),
        output: boundToolOutput(item.output),
      };
    case "reasoning": {
      if (item.textOmitted === undefined) return item;
      const { textOmitted: _textOmitted, ...detail } = item;
      return detail;
    }
    case "checkpoint": {
      if (item.filesOmitted === undefined) return item;
      const { filesOmitted: _filesOmitted, ...detail } = item;
      return detail;
    }
    case "subagent": {
      const { promptOmitted: _promptOmitted, resultOmitted: _resultOmitted, ...detail } = item;
      return {
        ...detail,
        prompt: truncateDetail(item.prompt, MAX_ON_DEMAND_BYTES) ?? "",
        progress: truncateDetail(item.progress, MAX_ON_DEMAND_BYTES),
        result:
          item.result === null ? null : (truncateDetail(item.result, MAX_ON_DEMAND_BYTES) ?? null),
      };
    }
    case "file_change":
      return {
        ...projectTurnItemForWire(item),
        ...(item.diffStr === undefined
          ? {}
          : { diffStr: truncateDetail(item.diffStr, MAX_ON_DEMAND_BYTES) }),
        ...(!item.diffStr?.trim() && item.oldStr !== undefined
          ? { oldStr: truncateDetail(item.oldStr, MAX_ON_DEMAND_BYTES) }
          : {}),
        ...(!item.diffStr?.trim() && item.newStr !== undefined
          ? { newStr: truncateDetail(item.newStr, MAX_ON_DEMAND_BYTES) }
          : {}),
      };
    case "handoff":
      return projectTurnItemForWire(item);
    default:
      return item;
  }
}

export function projectContextHandoffForWire(
  handoff: OrchestrationV2ContextHandoff,
): OrchestrationV2ContextHandoff {
  const { history: _history, delivery, ...projected } = handoff;
  // Clients read the delivery status to offer a rewind the server accepts; item ids stay server-side.
  return {
    ...projected,
    summaryText: "",
    ...(delivery === undefined
      ? {}
      : {
          delivery: {
            nativeThreadId: delivery.nativeThreadId,
            status: delivery.status,
            itemIds: [],
          },
        }),
  };
}

export function projectThreadProjectionForWire(
  projection: OrchestrationV2ThreadProjection,
  options?: WireProjectionOptions,
): OrchestrationV2ThreadProjection {
  const projectedById = new Map<string, OrchestrationV2TurnItem>();
  const project = (item: OrchestrationV2TurnItem) => {
    const key = `${item.threadId}:${item.id}`;
    const existing = projectedById.get(key);
    if (existing !== undefined) return existing;
    const projected = projectTurnItemForWire(item, options);
    projectedById.set(key, projected);
    return projected;
  };
  return {
    ...projection,
    checkpoints: projection.checkpoints.map(projectRewindCheckpoint),
    contextHandoffs: projection.contextHandoffs.map(projectContextHandoffForWire),
    ...(options?.compactItemBodies === true
      ? { subagents: projection.subagents.map(compactSubagentRecordForWire) }
      : {}),
    turnItems: projection.turnItems.map(project),
    visibleTurnItems: projection.visibleTurnItems.map((row) => ({
      ...row,
      item: project(row.item),
    })),
  };
}

export function projectDomainEventForWire(
  event: OrchestrationV2DomainEvent,
): OrchestrationV2DomainEvent {
  return event.type === "turn-item.updated"
    ? { ...event, payload: projectTurnItemForWire(event.payload) }
    : event.type === "context-handoff.updated"
      ? { ...event, payload: projectContextHandoffForWire(event.payload) }
      : event.type === "checkpoint.captured"
        ? { ...event, payload: projectRewindCheckpoint(event.payload) }
        : event;
}

// Keyed on the stored event PubSub hands every subscriber, so all of them share one projection
// and LiveStreamBudget sizes it once. Consumers must not mutate the shared result.
const projectedStoredEvents = new WeakMap<OrchestrationV2StoredEvent, OrchestrationV2StoredEvent>();

export function projectStoredEventForWire(
  stored: OrchestrationV2StoredEvent,
): OrchestrationV2StoredEvent {
  const cached = projectedStoredEvents.get(stored);
  if (cached !== undefined) return cached;
  const event = projectDomainEventForWire(stored.event);
  if (event === stored.event) return stored;
  const projected = { ...stored, event };
  projectedStoredEvents.set(stored, projected);
  return projected;
}

type ThreadStreamEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

const threadStreamEvents = new WeakMap<OrchestrationV2StoredEvent, ThreadStreamEvent>();

/** For an event already projected for the wire; subscribers share the item and its cached size. */
export function threadStreamEventItem(stored: OrchestrationV2StoredEvent): ThreadStreamEvent {
  const cached = threadStreamEvents.get(stored);
  if (cached !== undefined) return cached;
  const item = { kind: "event" as const, sequence: stored.sequence, event: stored.event };
  threadStreamEvents.set(stored, item);
  return item;
}

const LIVE_DEDUPE_MEMORY = 32;

function remember<K, V>(memory: Map<K, V>, key: K, value: V): void {
  memory.delete(key);
  memory.set(key, value);
  if (memory.size > LIVE_DEDUPE_MEMORY) memory.delete(memory.keys().next().value as K);
}

/**
 * One per subscription, after coalescing, so it remembers only records the client received. A
 * record event comes before the turn item that repeats its body, so the item (or a repeated
 * subagent record) ships blank and marked. The other order, or a forgotten record, only costs
 * bytes: the repeat ships whole.
 */
export function makeLiveBodyDeduper(): (
  item: OrchestrationV2ThreadStreamItem,
) => OrchestrationV2ThreadStreamItem {
  const messageText = new Map<MessageId, string>();
  const checkpointFiles = new Map<CheckpointId, OrchestrationV2Checkpoint["files"]>();
  const subagents = new Map<NodeId, Pick<OrchestrationV2Subagent, "prompt" | "result">>();
  const source = {
    messageText: (id: MessageId) => messageText.get(id),
    checkpointFiles: (id: CheckpointId) => checkpointFiles.get(id),
    subagent: (id: NodeId) => subagents.get(id),
  };
  const rememberSubagent = ({ id, prompt, result }: OrchestrationV2Subagent) =>
    remember(subagents, id, { prompt, result });
  return (item) => {
    if (item.kind === "snapshot") {
      // The client now holds exactly these records; their bodies are never blanked.
      const { messages, checkpoints, subagents: records } = item.projection;
      for (const message of messages) remember(messageText, message.id, message.text);
      for (const checkpoint of checkpoints)
        remember(checkpointFiles, checkpoint.id, checkpoint.files);
      for (const subagent of records) rememberSubagent(subagent);
      return item;
    }
    if (item.kind === "text-delta") {
      if (item.target === "message") {
        const previous = messageText.get(item.id);
        if (previous !== undefined && previous.length === item.offset) {
          remember(messageText, item.id, `${previous}${item.chunk}`);
        } else {
          messageText.delete(item.id);
        }
      }
      return item;
    }
    if (item.kind !== "event") return item;
    const { event } = item;
    switch (event.type) {
      case "message.updated":
        remember(messageText, event.payload.id, event.payload.text);
        return item;
      case "checkpoint.captured":
        remember(checkpointFiles, event.payload.id, event.payload.files);
        return item;
      case "subagent.updated": {
        const payload = dedupeSubagentBodies(event.payload, subagents.get(event.payload.id));
        rememberSubagent(event.payload);
        return payload === event.payload ? item : { ...item, event: { ...event, payload } };
      }
      case "turn-item.updated": {
        const payload = dedupeTurnItemBodies(event.payload, source);
        return payload === event.payload ? item : { ...item, event: { ...event, payload } };
      }
      default:
        return item;
    }
  };
}
