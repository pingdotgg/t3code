// oxlint-disable-next-line effecttsgo/node-builtin-import -- An incremental digest of a streamed file.
import * as NodeCrypto from "node:crypto";

import { field } from "../unknownField.ts";

// Reads Claude Code's undocumented session transcript. Anything this does not recognize makes
// the callers give up, so a format change falls back to a blocking /compact instead of losing turns.

const CHAIN_TYPES: ReadonlySet<unknown> = new Set(["user", "assistant", "attachment", "system"]);

type Entry = object;

// The SDK writes this title when it creates the fork, before an import can claim it.
export const CLAUDE_COMPACTION_TITLE = "T3 Code (background compaction)";

const queuedCommand = (entry: Entry) =>
  field(field(entry, "attachment"), "type") === "queued_command";

const isEnqueue = (entry: Entry) =>
  field(entry, "type") === "queue-operation" && field(entry, "operation") === "enqueue";

const isCompactCommand = (content: unknown) =>
  typeof content === "string" && content.startsWith("<command-name>/compact</command-name>");

const TASK_NOTIFICATION = "<task-notification>";

const startsWithTaskNotification = (value: unknown) =>
  typeof value === "string" && value.startsWith(TASK_NOTIFICATION);

// Claude's own report on an inherited background task, written into the copy on resume.
// Its "This conversation is a copy" notice has isMeta and no promptSource.
const isTaskNotificationEntry = (entry: Entry) =>
  field(entry, "type") === "user" &&
  field(field(entry, "origin"), "kind") === "task-notification" &&
  (field(entry, "promptSource") === "system" ||
    (field(entry, "promptSource") === undefined && field(entry, "isMeta") === true)) &&
  field(entry, "queueTranscriptOnly") === true &&
  startsWithTaskNotification(field(field(entry, "message"), "content"));

const copiedOrSidechain = (entry: Entry) =>
  field(entry, "forkedFrom") != null || field(entry, "isSidechain") === true;

const uuidOf = (entry: Entry) => {
  const uuid = field(entry, "uuid");
  return typeof uuid === "string" ? uuid : undefined;
};

const isChainEntry = (entry: Entry) =>
  uuidOf(entry) !== undefined &&
  CHAIN_TYPES.has(field(entry, "type")) &&
  field(entry, "isSidechain") !== true;

const messageIdOf = (entry: Entry) => {
  const id = field(field(entry, "message"), "id");
  return field(entry, "type") === "assistant" && typeof id === "string" && id.length > 0
    ? id
    : undefined;
};

const isCompactionEntry = (entry: Entry) =>
  (field(entry, "type") === "system" && field(entry, "subtype") === "compact_boundary") ||
  field(entry, "isCompactSummary") === true;

const isCompactBoundary = (entry: Entry) =>
  field(entry, "type") === "system" && field(entry, "subtype") === "compact_boundary";

// A tool result, or an assistant message that ended without calling a tool.
const isCompletedEntry = (entry: Entry) => {
  const message = field(entry, "message");
  const content = field(message, "content");
  if (field(entry, "type") === "user") {
    return (
      Array.isArray(content) && content.some((block) => field(block, "type") === "tool_result")
    );
  }
  const stopReason = field(message, "stop_reason");
  return (
    field(entry, "type") === "assistant" &&
    typeof stopReason === "string" &&
    stopReason !== "tool_use"
  );
};

const blockIds = (entry: Entry, type: "tool_use" | "tool_result") => {
  const content = field(field(entry, "message"), "content");
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const id = field(block, type === "tool_use" ? "id" : "tool_use_id");
    return field(block, "type") === type && typeof id === "string" ? [id] : [];
  });
};

// Tool output, mostly screenshots stored twice per result, is nearly all of a long session's
// bytes and nothing here reads it. Only entries that can be copied into a fork are kept whole.
const outputDropped = new WeakSet<Entry>();

const drop = (value: unknown, key: string) =>
  typeof value === "object" &&
  value !== null &&
  Object.hasOwn(value, key) &&
  Reflect.deleteProperty(value, key);

// Where Claude records background work: a shell command, an agent or workflow, an agent resumed by
// message, a Monitor, and any of them still running when the session compacted.
const BACKGROUND_TASK =
  /"(?:backgroundTaskId|async_launched|resumedAgentId|timeoutMs|task_status)"/;

function dropToolOutput(entry: Entry) {
  let dropped = drop(entry, "toolUseResult");
  if (!CHAIN_TYPES.has(field(entry, "type"))) dropped = drop(entry, "data") || dropped;
  const content = field(field(entry, "message"), "content");
  if (Array.isArray(content)) {
    for (const block of content) {
      if (field(block, "type") === "tool_result") dropped = drop(block, "content") || dropped;
    }
  }
  if (dropped) outputDropped.add(entry);
}

/** Splits bytes on "\n" as `String.split("\n")` does, one chunk at a time. */
export function claudeTranscriptLines(onLine: (line: Uint8Array) => void) {
  let pending: Array<Uint8Array> = [];
  const take = (piece: Uint8Array) => {
    const line = pending.length === 0 ? piece : Buffer.concat([...pending, piece]);
    pending = [];
    return line;
  };
  return {
    push(chunk: Uint8Array) {
      let start = 0;
      for (let end = chunk.indexOf(0x0a); end >= 0; end = chunk.indexOf(0x0a, start)) {
        onLine(take(chunk.subarray(start, end)));
        start = end + 1;
      }
      if (start < chunk.length) pending.push(chunk.subarray(start));
    },
    /** The piece after the last newline, empty when the input ends with one. */
    end: () => take(new Uint8Array()),
  };
}

export interface ClaudeTranscriptReadOptions {
  /** Only a running writer can still complete an unfinished final line. */
  readonly live?: boolean;
  /** Keeps entries after the first one with this id whole, so they can be copied. */
  readonly keepAfter?: string;
  /** Hashes the bytes, to tell later whether the file changed. */
  readonly digest?: boolean;
}

/**
 * Parses a transcript fed in chunks without holding its text. `entries` is undefined when a line
 * is not a JSON object.
 */
export function claudeTranscriptReader(options: ClaudeTranscriptReadOptions = {}) {
  const entries: Array<Entry> = [];
  const hash = options.digest ? NodeCrypto.createHash("sha256") : undefined;
  let failed = false;
  let keep = false;
  let backgroundTasks = false;
  let endsWithNewline = false;
  // Decoded as one string would be: only the file's own first byte order mark is dropped.
  let decoder = new TextDecoder();
  const parse = (bytes: Uint8Array, last: boolean) => {
    const line = decoder.decode(bytes);
    decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    backgroundTasks ||= BACKGROUND_TASK.test(line);
    if (failed || line.trim() === "") return;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      if (!(options.live && last)) failed = true;
      return;
    }
    if (typeof entry !== "object" || entry === null) {
      failed = true;
      return;
    }
    if (!keep) dropToolOutput(entry);
    entries.push(entry);
    if (options.keepAfter !== undefined && uuidOf(entry) === options.keepAfter) keep = true;
  };
  const lines = claudeTranscriptLines((line) => parse(line, false));
  return {
    push(chunk: Uint8Array) {
      if (chunk.length === 0) return;
      hash?.update(chunk);
      endsWithNewline = chunk[chunk.length - 1] === 0x0a;
      lines.push(chunk);
    },
    end() {
      parse(lines.end(), true);
      return {
        entries: failed ? undefined : (entries as ReadonlyArray<Entry>),
        /** Whether any line may record a background task. */
        backgroundTasks,
        endsWithNewline,
        digest: hash?.digest("hex"),
      };
    },
  };
}

export type ClaudeTranscript = ReturnType<ReturnType<typeof claudeTranscriptReader>["end"]>;

export function readClaudeTranscriptText(text: string, options?: ClaudeTranscriptReadOptions) {
  const reader = claudeTranscriptReader(options);
  reader.push(Buffer.from(text));
  return reader.end();
}

type Entries = ReadonlyArray<Entry> | undefined;

// A fork can also be opened from Claude itself. Never append to or delete someone else's work.
export function isUnusedClaudeCompaction(entries: Entries, interruptedCut?: string) {
  const title = entries?.findLast((entry) => field(entry, "type") === "custom-title");
  if (!entries || field(title, "customTitle") !== CLAUDE_COMPACTION_TITLE) return false;
  // Only cleanup may accept Claude's queued task notification: a failed copy is still
  // nobody else's work, but applying one would fold the copy's view of the task in.
  // Each notification enqueue must be Claude's own, written back as a system entry in this copy.
  const notifications = new Map<unknown, number>();
  if (interruptedCut !== undefined) {
    for (const entry of entries) {
      if (copiedOrSidechain(entry) || !isTaskNotificationEntry(entry)) continue;
      const content = field(field(entry, "message"), "content");
      notifications.set(content, (notifications.get(content) ?? 0) + 1);
    }
  }
  return entries.every((entry, index) => {
    if (copiedOrSidechain(entry)) return true;
    if (queuedCommand(entry)) return false;
    if (field(entry, "type") === "assistant") {
      // Resuming a fork at a tool result can insert a synthetic assistant stop immediately
      // before /compact. Reject any actual assistant work, even on a fork with our title.
      const message = field(entry, "message");
      const content = field(message, "content");
      const boundary = entries.slice(index + 1).find(isChainEntry);
      // A cancelled /compact can end at the synthetic stop. Only cleanup may accept
      // that case, and only when the stop directly continues the original copied cut.
      const copied = boundary === undefined ? entries.slice(0, index).filter(isChainEntry) : [];
      const cut = copied.at(-1);
      return (
        field(message, "model") === "<synthetic>" &&
        field(message, "stop_reason") === "stop_sequence" &&
        Array.isArray(content) &&
        content.length === 1 &&
        field(content[0], "type") === "text" &&
        field(content[0], "text") === "No response requested." &&
        uuidOf(entry) !== undefined &&
        (boundary === undefined
          ? interruptedCut !== undefined &&
            cut !== undefined &&
            copied.every((row) => field(row, "forkedFrom") != null) &&
            field(field(cut, "forkedFrom"), "messageUuid") === interruptedCut &&
            field(entry, "parentUuid") === uuidOf(cut)
          : field(boundary, "type") === "system" &&
            field(boundary, "subtype") === "compact_boundary" &&
            field(boundary, "logicalParentUuid") === uuidOf(entry))
      );
    }
    if (isEnqueue(entry)) {
      const content = field(entry, "content");
      if (content === "/compact") return true;
      // A prompt.submit plugin can strip content from every enqueue, including ordinary prompts.
      // Only infer /compact for a single enqueue followed by the copy's own command.
      if (content === undefined) {
        const sessionId = field(entry, "sessionId");
        return (
          typeof sessionId === "string" &&
          field(title, "sessionId") === sessionId &&
          !entries.some((row) => row !== entry && isEnqueue(row) && !copiedOrSidechain(row)) &&
          entries.some(
            (row, i) =>
              i > index &&
              field(row, "type") === "user" &&
              field(row, "sessionId") === sessionId &&
              !copiedOrSidechain(row) &&
              field(row, "isCompactSummary") !== true &&
              field(row, "rowSource") === "local" &&
              isCompactCommand(field(field(row, "message"), "content")),
          )
        );
      }
      const unclaimed = notifications.get(content) ?? 0;
      notifications.set(content, unclaimed - 1);
      return unclaimed > 0;
    }
    if (interruptedCut !== undefined && isTaskNotificationEntry(entry)) return true;
    if (field(entry, "type") !== "user" || field(entry, "isCompactSummary") === true) return true;
    const content = field(field(entry, "message"), "content");
    return (
      isCompactCommand(content) ||
      (typeof content === "string" && /^<local-command-(caveat|stdout)>/.test(content))
    );
  });
}

// On resume Claude queues a notification for inherited background tasks. Its result can
// arrive before /compact's boundary. Only the parent session owns those tasks. The copy must
// be an unused compaction; this rewrites one of its lines.
export function detachClaudeCompactionTask(line: string, sourceSessionId: string) {
  if (!BACKGROUND_TASK.test(line)) return line;
  const entry: unknown = JSON.parse(line);
  if (field(field(entry, "forkedFrom"), "sessionId") !== sourceSessionId) return line;
  const attachment = field(entry, "attachment");
  const result = field(entry, "type") === "user" ? field(entry, "toolUseResult") : undefined;
  const detached = [
    field(attachment, "type") === "task_status" && drop(attachment, "taskId"),
    field(result, "status") === "async_launched" && drop(result, "status"),
    field(result, "timeoutMs") !== undefined && drop(result, "taskId"),
    drop(result, "resumedAgentId"),
    drop(result, "backgroundTaskId"),
  ].includes(true);
  return detached ? JSON.stringify(entry) : line;
}

/** The active branch from its first entry to the newest one, following `parentUuid`. */
function activeChain(entries: ReadonlyArray<Entry>): ReadonlyArray<Entry> | undefined {
  // Other entries with an id, such as progress, can sit between two chain entries; the walk
  // passes through them without keeping them, as Claude's own fork does.
  const byUuid = new Map<string, Entry>();
  let head: Entry | undefined;
  for (const entry of entries) {
    const uuid = uuidOf(entry);
    if (uuid === undefined || field(entry, "isSidechain") === true) continue;
    byUuid.set(uuid, entry);
    if (isChainEntry(entry)) head = entry;
  }
  const chain: Array<Entry> = [];
  let steps = 0;
  for (let entry = head; entry !== undefined;) {
    if (isChainEntry(entry)) chain.push(entry);
    if (++steps > byUuid.size) return undefined;
    const parent = field(entry, "parentUuid");
    if (parent === null) break;
    if (typeof parent !== "string") return undefined;
    entry = byUuid.get(parent);
    if (entry === undefined) return undefined;
  }
  return chain.reverse();
}

const compactedAfter = (entries: ReadonlyArray<Entry>, uuid: string) => {
  const index = entries.findIndex((entry) => uuidOf(entry) === uuid);
  return index < 0 || entries.slice(index + 1).some(isCompactionEntry);
};

/**
 * The chain after the cut plus parallel calls on sibling branches, placed as the SDK loader does:
 * after the message's last chain entry, calls then results by timestamp; a result linked only by
 * tool id joins only while its call is unanswered. Undefined for an unplaceable branch (rewind).
 */
function tailWithParallelCalls(
  entries: ReadonlyArray<Entry>,
  chain: ReadonlyArray<Entry>,
  cutIndex: number,
  cutUuid: string,
): ReadonlyArray<Entry> | undefined {
  const tail = chain.slice(cutIndex + 1);
  const onChain = new Set(chain.map(uuidOf));
  const seen = new Set<string>();
  const offChain = entries
    .slice(entries.findIndex((entry) => uuidOf(entry) === cutUuid) + 1)
    .filter((entry) => {
      const uuid = uuidOf(entry);
      if (!isChainEntry(entry) || onChain.has(uuid) || seen.has(uuid!)) return false;
      seen.add(uuid!);
      return true;
    });
  if (offChain.length === 0) return tail;
  const anchors = new Map<string, Entry>();
  for (const entry of tail) {
    const id = messageIdOf(entry);
    if (id !== undefined) anchors.set(id, entry);
  }
  const groupOf = new Map<string, string>();
  const callOwners = new Map<string, string>();
  for (const entry of [...tail, ...offChain]) {
    const id = messageIdOf(entry);
    if (id === undefined) continue;
    groupOf.set(uuidOf(entry)!, id);
    for (const call of blockIds(entry, "tool_use")) callOwners.set(call, id);
  }
  const answered = new Set(chain.flatMap((entry) => blockIds(entry, "tool_result")));
  const placed = new Map<
    Entry,
    { calls: Array<Entry>; direct: Array<Entry>; linked: Array<Entry> }
  >();
  const groupAt = (anchor: Entry) => {
    const group = placed.get(anchor) ?? { calls: [], direct: [], linked: [] };
    placed.set(anchor, group);
    return group;
  };
  for (const entry of offChain) {
    if (queuedCommand(entry)) return undefined;
    if (field(entry, "type") === "assistant") {
      const id = messageIdOf(entry);
      const anchor = id === undefined ? undefined : anchors.get(id);
      if (anchor === undefined) return undefined;
      groupAt(anchor).calls.push(entry);
      continue;
    }
    const results = blockIds(entry, "tool_result");
    if (results.length === 0) continue;
    const parent = field(entry, "parentUuid");
    const parentGroup = typeof parent === "string" ? groupOf.get(parent) : undefined;
    const owners = new Set(results.map((id) => callOwners.get(id)));
    const [owner] = owners;
    const id = parentGroup ?? (owners.size === 1 ? owner : undefined);
    const anchor = id === undefined ? undefined : anchors.get(id);
    if (anchor === undefined) return undefined;
    const group = groupAt(anchor);
    (parentGroup === undefined ? group.linked : group.direct).push(entry);
  }
  const byTime = (left: Entry, right: Entry) =>
    String(field(left, "timestamp") ?? "").localeCompare(String(field(right, "timestamp") ?? ""));
  // Results at one timestamp keep the order of their calls, as the loader collects them.
  const firstAt = new Map<unknown, number>();
  entries.forEach((entry, index) => {
    if (!firstAt.has(uuidOf(entry))) firstAt.set(uuidOf(entry), index);
  });
  const byCall = (left: Entry, right: Entry) =>
    (firstAt.get(field(left, "parentUuid")) ?? 0) - (firstAt.get(field(right, "parentUuid")) ?? 0);
  return tail.flatMap((entry) => {
    const group = placed.get(entry);
    if (group === undefined) return [entry];
    for (const result of group.direct)
      for (const id of blockIds(result, "tool_result")) answered.add(id);
    const linked = group.linked.filter((result) => {
      const ids = blockIds(result, "tool_result");
      if (ids.every((id) => answered.has(id))) return false;
      for (const id of ids) answered.add(id);
      return true;
    });
    return [
      entry,
      ...group.calls.toSorted(byTime),
      ...[...group.direct.toSorted(byCall), ...linked].toSorted(byTime),
    ];
  });
}

/** The newest completed entry on the session's active branch, the point to copy it at. */
export function claudeCompactionCutPoint(entries: Entries): string | undefined {
  const chain = entries === undefined ? undefined : activeChain(entries);
  if (entries === undefined || chain === undefined) return undefined;
  // Every tool call up to the cut must have its result by then, or the tail would carry a result
  // whose call the summary replaced. A result on a sibling branch counts: the fork keeps it.
  const position = new Map(entries.map((entry, index) => [entry, index]));
  // A chain message's parallel calls sit on sibling entries; a rewound branch's calls do not count.
  const chainMessages = new Set(chain.flatMap((entry) => messageIdOf(entry) ?? []));
  const callsOf = new Map<string, Set<string>>();
  for (const entry of entries) {
    const id = messageIdOf(entry);
    if (id === undefined || field(entry, "isSidechain") === true) continue;
    callsOf.set(id, new Set([...(callsOf.get(id) ?? []), ...blockIds(entry, "tool_use")]));
  }
  const parallelCalls = new Set(
    [...callsOf.values()].flatMap((ids) => (ids.size > 1 ? [...ids] : [])),
  );
  const answered = new Set<string>();
  const open = new Set<string>();
  let read = 0;
  let cut: Entry | undefined;
  for (const entry of chain) {
    for (const at = position.get(entry)!; read <= at; read++) {
      const seen = entries[read]!;
      if (field(seen, "isSidechain") === true) continue;
      for (const id of blockIds(seen, "tool_result")) answered.add(id);
      const message = messageIdOf(seen);
      if (message !== undefined && chainMessages.has(message)) {
        for (const id of blockIds(seen, "tool_use")) open.add(id);
      }
    }
    for (const id of blockIds(entry, "tool_use")) open.add(id);
    for (const id of open) if (answered.has(id)) open.delete(id);
    // Only the first parallel call's result continues the chain, so a result of a parallel call
    // can be left behind by the next entry; the next assistant entry is the cut instead.
    const parallelResult = blockIds(entry, "tool_result").some((id) => parallelCalls.has(id));
    if (open.size === 0 && isCompletedEntry(entry) && !parallelResult) cut = entry;
  }
  const cutUuid = cut === undefined ? undefined : uuidOf(cut);
  return cutUuid === undefined || compactedAfter(entries, cutUuid) ? undefined : cutUuid;
}

const isRootAssistant = (entry: Entry) =>
  field(entry, "type") === "assistant" &&
  field(entry, "isSidechain") !== true &&
  field(entry, "parent_tool_use_id") == null;

const assistantReplyKey = (entry: Entry) => {
  const messageId = messageIdOf(entry);
  return messageId === undefined ? uuidOf(entry) : `message:${messageId}`;
};

const isThinkingBlock = (block: unknown) => {
  const type = field(block, "type");
  return type === "thinking" || type === "redacted_thinking";
};

const preservedUuids = (
  entries: ReadonlyArray<Entry>,
  boundary: Entry | undefined,
): { readonly uuids: ReadonlySet<string>; readonly unknown: boolean } => {
  const metadata = field(boundary, "compactMetadata");
  const preserved = field(metadata, "preservedMessages") ?? field(metadata, "preserved_messages");
  const ids = field(preserved, "allUuids") ?? field(preserved, "uuids");
  const hasPreservedMessages = preserved !== undefined && preserved !== null;
  if (hasPreservedMessages && !Array.isArray(ids)) {
    return { uuids: new Set(), unknown: true };
  }
  if (Array.isArray(ids)) {
    const strings = ids.filter((id): id is string => typeof id === "string");
    return {
      uuids: new Set(strings),
      unknown:
        strings.length !== ids.length ||
        strings.some((id) => !entries.some((entry) => uuidOf(entry) === id)),
    };
  }
  const segment = field(metadata, "preservedSegment") ?? field(metadata, "preserved_segment");
  if (segment === undefined || segment === null) return { uuids: new Set(), unknown: false };
  const head = field(segment, "headUuid") ?? field(segment, "head_uuid");
  const tail = field(segment, "tailUuid") ?? field(segment, "tail_uuid");
  if (typeof head !== "string" || typeof tail !== "string") {
    return { uuids: new Set(), unknown: true };
  }
  const start = entries.findIndex((entry) => uuidOf(entry) === head);
  const end = entries.findIndex((entry) => uuidOf(entry) === tail);
  if (start < 0 || end < start) return { uuids: new Set(), unknown: true };
  return {
    uuids: new Set(
      entries
        .slice(start, end + 1)
        .map(uuidOf)
        .filter((uuid): uuid is string => uuid !== undefined),
    ),
    unknown: false,
  };
};

/** The messages Claude loads through the cut, including retained and split reply entries. */
const entriesLoadedThroughCut = (
  entries: ReadonlyArray<Entry>,
  cutPoint: string | undefined,
): ReadonlyArray<Entry> | null | undefined => {
  if (cutPoint === undefined) return entries;
  const chain = activeChain(entries);
  const loadedChain = chain ?? entries;
  const end = loadedChain.findIndex((entry) => uuidOf(entry) === cutPoint);
  if (end < 0) return undefined;
  const throughCut = loadedChain.slice(0, end + 1);
  const boundaryIndex = throughCut.findLastIndex(isCompactBoundary);
  const boundary = boundaryIndex < 0 ? undefined : throughCut[boundaryIndex];
  const preserved = preservedUuids(entries, boundary);
  if (preserved.unknown) return null;
  const retained = preserved.uuids;
  const startUuid = boundary === undefined ? undefined : uuidOf(boundary);
  const start =
    startUuid === undefined
      ? 0
      : Math.max(
          0,
          entries.findIndex((entry) => uuidOf(entry) === startUuid),
        );
  const selected = throughCut.slice(boundaryIndex + 1);
  const cutEntryIndex = entries.findIndex((entry) => uuidOf(entry) === cutPoint);
  const retainedEntries = entries.filter((entry) => {
    const uuid = uuidOf(entry);
    return uuid !== undefined && retained.has(uuid);
  });
  const selectedForGrouping = [...selected, ...retainedEntries];
  const selectedKeys = new Set(
    selectedForGrouping
      .filter(isRootAssistant)
      .map(assistantReplyKey)
      .filter((key): key is string => key !== undefined),
  );
  const siblings = entries.filter((entry, index) => {
    if (!isRootAssistant(entry)) return false;
    const key = assistantReplyKey(entry);
    const uuid = uuidOf(entry);
    return (
      key !== undefined &&
      selectedKeys.has(key) &&
      ((index >= start && index <= cutEntryIndex) || (uuid !== undefined && retained.has(uuid)))
    );
  });
  return [...new Set([...selected, ...siblings, ...retainedEntries])];
};

/** Whether selected root replies are only thinking, grouped by `message.id` snapshots. */
export function claudeCompactionCutIsThinkingOnly(
  entries: Entries,
  cutPoint?: string,
  retainedEntries?: Entries,
): boolean {
  if (entries === undefined) return false;
  const selected = entriesLoadedThroughCut(entries, cutPoint);
  if (selected === null) return true;
  if (selected === undefined) return false;
  const groupingEntries =
    cutPoint === undefined ? [...selected, ...(retainedEntries ?? [])] : selected;
  const selectedKeys = new Set(
    groupingEntries
      .filter(isRootAssistant)
      .map(assistantReplyKey)
      .filter((key): key is string => key !== undefined),
  );
  if (selectedKeys.size === 0) return false;

  const groups = new Map<string, Array<unknown>>();
  for (const entry of cutPoint === undefined
    ? [...entries, ...(retainedEntries ?? [])]
    : selected) {
    if (!isRootAssistant(entry)) continue;
    const key = assistantReplyKey(entry);
    if (key === undefined || !selectedKeys.has(key)) continue;
    const content = field(field(entry, "message"), "content");
    const group = groups.get(key) ?? [];
    if (Array.isArray(content) && content.length > 0) {
      group.push(...content);
    }
    groups.set(key, group);
  }
  return [...groups.values()].some(
    (content) => content.length > 0 && content.every(isThinkingBlock),
  );
}

const lastBoundaryBefore = (entries: ReadonlyArray<Entry>, cutPoint?: string) => {
  const chain = activeChain(entries) ?? entries;
  const end =
    cutPoint === undefined
      ? chain.length - 1
      : chain.findIndex((entry) => uuidOf(entry) === cutPoint);
  return (end < 0 ? chain : chain.slice(0, end + 1)).findLast(isCompactBoundary);
};

/** Whether a prepared copy uses only the current Claude transcript shape. */
export function claudePreparedCompactionShapeIsSafe(
  source: Entries,
  cutPoint?: string,
  tail: Entries = source,
  retainedEntries?: Entries,
  metadataEntries: Entries = source,
): boolean {
  if (source === undefined || tail === undefined || metadataEntries === undefined) return false;
  const boundary = lastBoundaryBefore(metadataEntries ?? [], cutPoint);
  const metadata = field(boundary, "compactMetadata");
  if (
    field(metadata, "preservedSegment") !== undefined ||
    field(metadata, "preserved_segment") !== undefined
  ) {
    return false;
  }
  const preserved = field(metadata, "preservedMessages") ?? field(metadata, "preserved_messages");
  const ids = field(preserved, "allUuids") ?? field(preserved, "uuids");
  const available = [...metadataEntries, ...(retainedEntries ?? [])];
  if (preserved !== undefined) {
    if (!Array.isArray(ids)) return false;
    if (
      ids.some((id) => typeof id !== "string" || !available.some((entry) => uuidOf(entry) === id))
    ) {
      return false;
    }
  }
  const selected = cutPoint === undefined ? tail : entriesLoadedThroughCut(source, cutPoint);
  if (selected === undefined || selected === null) return false;
  const retained = preservedUuids(metadataEntries, boundary);
  if (retained.unknown) return false;
  const retainedOnly = available.filter((entry) => {
    const uuid = uuidOf(entry);
    return uuid !== undefined && retained.uuids.has(uuid);
  });
  const relevant = [...selected, ...(metadataEntries === source ? [] : tail), ...retainedOnly];
  for (const entry of relevant) {
    if (!isRootAssistant(entry)) continue;
    const content = field(field(entry, "message"), "content");
    if (!Array.isArray(content) || content.length === 0) return false;
  }
  const retainedGroups = new Map<string, Array<unknown>>();
  for (const entry of retainedOnly) {
    if (!isRootAssistant(entry)) continue;
    const key = assistantReplyKey(entry);
    if (key === undefined) continue;
    const content = field(field(entry, "message"), "content");
    const group = retainedGroups.get(key) ?? [];
    if (Array.isArray(content)) group.push(...content);
    retainedGroups.set(key, group);
  }
  if (
    [...retainedGroups.values()].some(
      (content) => content.length > 0 && content.every(isThinkingBlock),
    )
  ) {
    return false;
  }
  if (cutPoint !== undefined) {
    const cutIndex = source.findIndex((entry) => uuidOf(entry) === cutPoint);
    const selectedKeys = new Set(
      selected
        .filter(isRootAssistant)
        .map(assistantReplyKey)
        .filter((key): key is string => key !== undefined),
    );
    if (
      source.some((entry, index) => {
        if (index <= cutIndex || !isRootAssistant(entry)) return false;
        const key = assistantReplyKey(entry);
        return key !== undefined && selectedKeys.has(key);
      })
    ) {
      return false;
    }
  }
  return true;
}

// Claude sizes a resumed session by its last recorded usage. The source's usage still counts what
// the summary replaced, so Claude would compact the copy again. Its next response records the real size.
function withoutTokenUsage(message: unknown) {
  const usage = field(message, "usage");
  if (typeof usage !== "object" || usage === null) return message;
  return {
    ...(message as object),
    usage: {
      ...usage,
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    },
  };
}

/**
 * The source's work after `cutPoint` to append to the compacted copy, or undefined when the
 * source no longer continues from the cut (compacted, rewound) or an entry is not one this
 * understands. `lines` re-chains each appended entry after the copy's newest entry and records
 * the source entry it came from, as Claude's own fork does; `size` is how many ids it takes.
 */
export function claudePreparedCompactionTail(input: {
  /** Read with `keepAfter: cutPoint`, so the tail is whole. */
  readonly source: Entries;
  readonly settledCursor?: string | null | undefined;
  readonly copy: ReadonlyArray<object>;
  readonly sourceSessionId: string;
  readonly copySessionId: string;
  readonly cutPoint: string;
}) {
  const sourceEntries = input.source;
  const copyEntries = input.copy;
  const sourceChain = sourceEntries === undefined ? undefined : activeChain(sourceEntries);
  if (sourceEntries === undefined || sourceChain === undefined) {
    return undefined;
  }
  const cutIndex = sourceChain.findIndex((entry) => uuidOf(entry) === input.cutPoint);
  if (cutIndex < 0 || compactedAfter(sourceEntries, input.cutPoint)) return undefined;
  const copiedCut = copyEntries.findLastIndex(
    (entry) => field(field(entry, "forkedFrom"), "messageUuid") === input.cutPoint,
  );
  const boundary = copyEntries.findLastIndex(
    (entry) => field(entry, "type") === "system" && field(entry, "subtype") === "compact_boundary",
  );
  if (
    copiedCut < 0 ||
    boundary <= copiedCut ||
    !copyEntries
      .slice(boundary + 1)
      .some((entry) => isChainEntry(entry) && field(entry, "isCompactSummary") === true)
  )
    return undefined;
  const copyHead = copyEntries.findLast(isChainEntry);
  const copyHeadUuid = copyHead === undefined ? undefined : uuidOf(copyHead);
  if (copyHeadUuid === undefined) return undefined;

  const tail = tailWithParallelCalls(sourceEntries, sourceChain, cutIndex, input.cutPoint);
  if (tail === undefined || tail.some((entry) => outputDropped.has(entry))) return undefined;
  if (
    input.settledCursor != null &&
    !sourceChain.some((entry) => uuidOf(entry) === input.settledCursor) &&
    !tail.some((entry) => uuidOf(entry) === input.settledCursor)
  )
    return undefined;
  // Every call in the tail gets exactly one result after it and no entry repeats, or the copy
  // would not match what Claude loads. A call a Stop cut off falls back too.
  const calls = new Set<string>();
  const results = new Set<string>();
  const uuids = new Set<string>();
  for (const entry of tail) {
    const uuid = uuidOf(entry)!;
    if (uuids.has(uuid)) return undefined;
    uuids.add(uuid);
    for (const id of blockIds(entry, "tool_use")) {
      if (calls.has(id)) return undefined;
      calls.add(id);
    }
    for (const id of blockIds(entry, "tool_result")) {
      if (!calls.has(id) || results.has(id)) return undefined;
      results.add(id);
    }
  }
  if (results.size !== calls.size) return undefined;
  if (tail.some((entry) => field(entry, "sessionId") !== input.sourceSessionId)) return undefined;
  const lines = (newUuid: () => string) => {
    const copiedUuids = new Map<string, string>();
    const rendered: Array<string> = [];
    let parentUuid = copyHeadUuid;
    for (const entry of tail) {
      const sourceUuid = uuidOf(entry)!;
      const uuid = newUuid();
      copiedUuids.set(sourceUuid, uuid);
      const {
        logicalParentUuid: _logicalParent,
        sourceToolAssistantUUID,
        message,
        ...rest
      } = entry as Record<string, unknown>;
      const toolAssistant =
        typeof sourceToolAssistantUUID === "string"
          ? copiedUuids.get(sourceToolAssistantUUID)
          : undefined;
      rendered.push(
        JSON.stringify({
          ...rest,
          message: withoutTokenUsage(message),
          uuid,
          parentUuid,
          sessionId: input.copySessionId,
          forkedFrom: { sessionId: input.sourceSessionId, messageUuid: sourceUuid },
          ...(toolAssistant === undefined ? {} : { sourceToolAssistantUUID: toolAssistant }),
        }),
      );
      parentUuid = uuid;
    }
    // Claude resumes at the newest last-prompt's leaf when the copy has one.
    if (copyEntries.some((entry) => field(entry, "type") === "last-prompt") && tail.length > 0) {
      rendered.push(
        JSON.stringify({
          type: "last-prompt",
          leafUuid: parentUuid,
          sessionId: input.copySessionId,
        }),
      );
    }
    return rendered;
  };
  // Claude relinks preserved messages from before the boundary when it resumes the copy.
  // Older versions identify the retained splice by its segment endpoints.
  const preserved = preservedUuids(copyEntries, copyEntries[boundary]);
  if (preserved.unknown) return undefined;
  if (preserved.uuids.size > 0) {
    const keep = preserved.uuids;
    const retained = copyEntries.filter((entry) => {
      const uuid = uuidOf(entry);
      return uuid !== undefined && keep.has(uuid);
    });
    if (retained.length !== keep.size) return undefined;
    return {
      entries: tail,
      size: tail.length,
      lines,
      retained: retained.concat(tail),
    };
  }
  return {
    entries: tail,
    size: tail.length,
    lines,
    retained: tail,
  };
}

/**
 * The entry in this transcript that is `cursor`, or that a fork copied from it. Undefined when
 * neither is here; `sources` lists the sessions this one copied entries from.
 */
export function claudeCursorInTranscript(
  entries: Entries,
  cursor: string,
): { readonly uuid: string | undefined; readonly sources: ReadonlyArray<string> } {
  const sources = new Set<string>();
  let copied: string | undefined;
  for (const entry of entries ?? []) {
    const uuid = uuidOf(entry);
    if (uuid === cursor) return { uuid, sources: [] };
    const forkedFrom = field(entry, "forkedFrom");
    const sourceSession = field(forkedFrom, "sessionId");
    if (typeof sourceSession === "string") sources.add(sourceSession);
    if (uuid !== undefined && field(forkedFrom, "messageUuid") === cursor) copied ??= uuid;
  }
  return { uuid: copied, sources: [...sources] };
}

/** The entry copied from `sourceUuid` of `sourceSessionId`, when this transcript holds one. */
export function claudeCopyOf(
  entries: Entries,
  sourceSessionId: string,
  sourceUuid: string,
): string | undefined {
  for (const entry of entries ?? []) {
    const forkedFrom = field(entry, "forkedFrom");
    if (
      field(forkedFrom, "sessionId") === sourceSessionId &&
      field(forkedFrom, "messageUuid") === sourceUuid
    ) {
      return uuidOf(entry);
    }
  }
  return undefined;
}
