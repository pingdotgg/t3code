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
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@t3tools/shared/mcpApp";
import {
  commandIndicatesFailure,
  commandRunsTests,
  compactDynamicToolOutput,
  countFailedTests,
  omitToolOutputImageData,
  toolOutputImages,
} from "./toolOutput.ts";

/**
 * What a turn item looks like on the wire. The server strips heavy payloads
 * (command output, full diffs, handoff history) before sending, so clients
 * render only what survives here. Shared so client fixtures pass through the
 * same projection the server applies.
 */

// A checkpoint over vendored or generated trees can list 15k+ files; the card needs a prefix.
const MAX_WIRE_CHECKPOINT_FILES = 200;
const MAX_DETAIL_STRING_BYTES = 32_768;
const MAX_DYNAMIC_VALUE_BYTES = 16_384;
const MAX_ON_DEMAND_BYTES = 256 * 1024;
const utf8 = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8.encode(value).byteLength;
}
const COMPACT_REASONING_THRESHOLD_CHARS = 240;
const COMPACT_REASONING_PREVIEW_CHARS = 200;
const COMPACT_SUBAGENT_PROMPT_PREVIEW_CHARS = 280;
const COMPACT_SUBAGENT_RESULT_PREVIEW_CHARS = 320;
// Same link shape clients strip from subagent card text.
const MARKDOWN_LINK = /!?\[([^\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g;
const TRUNCATION_MARKER = "\n… output truncated for transport";
const TRUNCATION_MARKER_BYTES = utf8ByteLength(TRUNCATION_MARKER);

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

function truncateDetail(
  value: string | undefined,
  maxBytes = MAX_DETAIL_STRING_BYTES,
): string | undefined {
  if (value === undefined || (value.length <= maxBytes && utf8ByteLength(value) <= maxBytes)) {
    return value;
  }
  // The marker counts toward the cap, so projecting truncated text again leaves it unchanged.
  const budget = maxBytes - TRUNCATION_MARKER_BYTES;
  // UTF-8 needs at least one byte per UTF-16 unit; encode only a potentially fitting prefix.
  // Streaming without a flush drops only a split final sequence, not a literal U+FFFD.
  const prefix = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    utf8.encode(value.slice(0, budget)).subarray(0, budget),
    { stream: true },
  );
  return `${prefix}${TRUNCATION_MARKER}`;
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
      if (utf8ByteLength(json) <= MAX_DYNAMIC_VALUE_BYTES) {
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

interface LineCounts {
  readonly additions: number;
  readonly deletions: number;
}

function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

function countPatchLines(lines: ReadonlyArray<unknown>): LineCounts {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of lines) {
    if (typeof line !== "string") continue;
    if (line.startsWith("diff ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk && (line.startsWith("+++") || line.startsWith("---"))) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

/** Counts lines outside the unchanged head and tail, exact for one contiguous edit. */
function countReplacementLines(oldText: string, newText: string): LineCounts {
  const before = oldText.length === 0 ? [] : oldText.split("\n");
  const after = newText.length === 0 ? [] : newText.split("\n");
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  return { additions: after.length - head - tail, deletions: before.length - head - tail };
}

/**
 * Counts the `lines` of a JSON `structuredPatch` in place. Claude's Edit result
 * also carries the whole original file, so parsing the full JSON per item
 * would cost far more than scanning the patch array.
 */
function countStructuredPatchLines(json: string): LineCounts | null {
  const key = json.indexOf('"structuredPatch":');
  if (key < 0) return null;
  let index = json.indexOf("[", key);
  if (index < 0) return null;
  let additions = 0;
  let deletions = 0;
  let depth = 0;
  let lines = 0;
  for (; index < json.length; index += 1) {
    const char = json[index];
    if (char === '"') {
      // Strings at depth 3 are the elements of a hunk's `lines` array.
      if (depth === 3) {
        const marker = json[index + 1];
        if (marker === "+") additions += 1;
        else if (marker === "-") deletions += 1;
        lines += 1;
      }
      for (index += 1; index < json.length && json[index] !== '"'; index += 1) {
        if (json[index] === "\\") index += 1;
      }
    } else if (char === "[" || char === "{") {
      depth += 1;
    } else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return lines === 0 ? null : { additions, deletions };
}

/**
 * Line counts for providers that report a diff without counts: unified hunks
 * (Codex, ACP, OpenCode), the JSON Edit/Write result Claude returns (a
 * structured patch, or the content of a created file), and old/new text.
 */
function fileChangeLineCounts(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>,
): LineCounts | null {
  const diff = item.diffStr?.trim();
  // Codex reports added/deleted file contents directly, including blank lines.
  const operation = item.changes?.length === 1 ? item.changes[0]?.operation : undefined;
  if (
    item.diffStr !== undefined &&
    (operation === "add" || operation === "delete") &&
    !/^@@ /m.test(item.diffStr)
  ) {
    const lines = countTextLines(item.diffStr);
    return operation === "add"
      ? { additions: lines, deletions: 0 }
      : { additions: 0, deletions: lines };
  }
  if (diff) {
    if (!diff.startsWith("{")) {
      return /^@@ /m.test(diff) ? countPatchLines(diff.split("\n")) : null;
    }
    const patch = countStructuredPatchLines(diff);
    if (patch !== null) return patch;
    if (!diff.startsWith('{"type":"create"')) return null;
    try {
      const parsed: unknown = JSON.parse(diff);
      return typeof parsed === "object" &&
        parsed !== null &&
        "content" in parsed &&
        typeof parsed.content === "string"
        ? { additions: countTextLines(parsed.content), deletions: 0 }
        : null;
    } catch {
      return null;
    }
  }
  if (item.oldStr !== undefined || item.newStr !== undefined) {
    return countReplacementLines(item.oldStr ?? "", item.newStr ?? "");
  }
  return null;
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
      const outputPresence = output?.trim() ? { outputOmitted: true } : {};
      if (!failed) return { ...projected, ...outputPresence };
      // Runner summaries sit at the end of the output the wire drops.
      const failedTestCount =
        output !== undefined && commandRunsTests(item.input)
          ? countFailedTests(output.slice(-MAX_DETAIL_STRING_BYTES))
          : undefined;
      return {
        ...projected,
        outputIndicatesFailure: true,
        ...outputPresence,
        ...(failedTestCount === undefined ? {} : { failedTestCount }),
      };
    }
    case "file_change": {
      const { diffStr, oldStr: _old, newStr: _new, ...projected } = item;
      if (item.status === "failed" && diffStr?.trim()) {
        return { ...projected, diffStr: truncateDetail(diffStr) };
      }
      if (item.additions !== undefined || item.deletions !== undefined) return projected;
      const counts = fileChangeLineCounts(item);
      return counts === null ? projected : { ...projected, ...counts };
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
  return utf8ByteLength(json) <= MAX_ON_DEMAND_BYTES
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
