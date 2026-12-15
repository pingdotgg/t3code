import { field } from "../unknownField.ts";

// Reads Claude Code's undocumented session transcript. Anything this does not recognize makes
// the callers give up, so a format change falls back to a blocking /compact instead of losing turns.

const CHAIN_TYPES: ReadonlySet<unknown> = new Set(["user", "assistant", "attachment", "system"]);

type Entry = object;

// The SDK writes this title when it creates the fork, before an import can claim it.
export const CLAUDE_COMPACTION_TITLE = "T3 Code (background compaction)";

const queuedCommand = (entry: Entry) =>
  field(field(entry, "attachment"), "type") === "queued_command";

const uuidOf = (entry: Entry) => {
  const uuid = field(entry, "uuid");
  return typeof uuid === "string" ? uuid : undefined;
};

const isChainEntry = (entry: Entry) =>
  uuidOf(entry) !== undefined &&
  CHAIN_TYPES.has(field(entry, "type")) &&
  field(entry, "isSidechain") !== true;

const isCompactionEntry = (entry: Entry) =>
  (field(entry, "type") === "system" && field(entry, "subtype") === "compact_boundary") ||
  field(entry, "isCompactSummary") === true;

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

// Only the source tail needs full messages. The prefix needs chain and tool pairing data;
// the fork needs provenance, ownership checks and the cost of any preserved attachments.
function indexEntry(entry: Entry): Entry {
  const message = field(entry, "message");
  return {
    type: field(entry, "type"),
    uuid: uuidOf(entry),
    parentUuid: field(entry, "parentUuid"),
    isSidechain: field(entry, "isSidechain"),
    subtype: field(entry, "subtype"),
    isCompactSummary: field(entry, "isCompactSummary"),
    compactMetadata: field(entry, "compactMetadata"),
    customTitle: field(entry, "customTitle"),
    forkedFrom: field(entry, "forkedFrom"),
    message: {
      id: field(message, "id"),
      stop_reason: field(message, "stop_reason"),
      content: [
        ...blockIds(entry, "tool_use").map((id) => ({ type: "tool_use", id })),
        ...blockIds(entry, "tool_result").map((id) => ({ type: "tool_result", tool_use_id: id })),
      ],
    },
  };
}

export type ClaudeTranscriptRead =
  | { readonly copy?: false; readonly cutPoint?: string; readonly live?: boolean }
  | {
      readonly copy: true;
      readonly detachFrom?: string;
      readonly onCopied?: (index: Entry, entry: Entry) => void;
    };

export function makeClaudeTranscriptReader(options: ClaudeTranscriptRead = {}) {
  const detachFrom = options.copy ? options.detachFrom : undefined;
  const entries: Array<Entry> = [];
  let afterCut = false;
  let hasTasks = false;
  let changed = false;
  let invalid = false;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  function record(line: string, final: boolean) {
    if (invalid || line.trim() === "") return line;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // Only a running writer can still complete an unfinished final line.
      invalid = !(final && !options.copy && options.live);
      return line;
    }
    if (typeof entry !== "object" || entry === null) {
      invalid = true;
      return line;
    }
    if (afterCut || (options.copy && field(entry, "forkedFrom") == null)) {
      entries.push(entry);
    } else {
      const indexed = indexEntry(entry);
      entries.push(indexed);
      if (options.copy) options.onCopied?.(indexed, entry);
      else if (options.cutPoint !== undefined && uuidOf(entry) === options.cutPoint)
        afterCut = true;
    }
    const result = field(entry, "toolUseResult");
    if (
      typeof result === "object" &&
      result !== null &&
      typeof field(result, "backgroundTaskId") === "string"
    ) {
      hasTasks = true;
      if (
        detachFrom !== undefined &&
        field(entry, "type") === "user" &&
        field(field(entry, "forkedFrom"), "sessionId") === detachFrom
      ) {
        Reflect.deleteProperty(result, "backgroundTaskId");
        changed = true;
        return JSON.stringify(entry);
      }
    }
    return line;
  }
  return {
    push(chunk: Uint8Array) {
      if (invalid) return "";
      let lines: Array<string>;
      try {
        lines = decoder.decode(chunk, { stream: true }).split("\n");
        lines[0] = pending + lines[0];
      } catch {
        invalid = true;
        return "";
      }
      pending = lines.pop()!;
      for (const [i, line] of lines.entries()) lines[i] = record(line, false);
      return detachFrom !== undefined && lines.length ? lines.join("\n") + "\n" : "";
    },
    finish() {
      try {
        pending += decoder.decode();
      } catch {
        return undefined;
      }
      const lastLine = record(pending, true);
      return invalid
        ? undefined
        : { entries, hasTasks, changed, lastLine, endsWithNewline: pending === "" };
    },
  };
}

// A fork can also be opened from Claude itself. Never append to or delete someone else's work.
export function isUnusedClaudeCompaction(entries: ReadonlyArray<Entry>, interruptedCut?: string) {
  const title = entries.findLast((entry) => field(entry, "type") === "custom-title");
  if (field(title, "customTitle") !== CLAUDE_COMPACTION_TITLE) return false;
  return entries.every((entry, index) => {
    if (field(entry, "forkedFrom") != null || field(entry, "isSidechain") === true) return true;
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
    if (field(entry, "type") === "queue-operation" && field(entry, "operation") === "enqueue")
      return field(entry, "content") === "/compact";
    if (field(entry, "type") !== "user" || field(entry, "isCompactSummary") === true) return true;
    const content = field(field(entry, "message"), "content");
    return (
      typeof content === "string" &&
      /^(<local-command-(caveat|stdout)>|<command-name>\/compact<\/command-name>)/.test(content)
    );
  });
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

const messageIdOf = (entry: Entry) => {
  const id = field(field(entry, "message"), "id");
  return field(entry, "type") === "assistant" && typeof id === "string" ? id : undefined;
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
export function claudeCompactionCutPoint(entries: ReadonlyArray<Entry>): string | undefined {
  const chain = activeChain(entries);
  if (chain === undefined) return undefined;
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

/**
 * The lines that append the source's work after `cutPoint` to the compacted copy, or undefined
 * when the source no longer continues from the cut (compacted, rewound) or an entry is not one
 * this understands. Each appended entry is re-chained after the copy's newest entry and records
 * the source entry it came from, as Claude's own fork does.
 */
export function claudePreparedCompactionTail(input: {
  readonly source: ReadonlyArray<Entry>;
  readonly settledCursor?: string | null | undefined;
  readonly copy: ReadonlyArray<Entry>;
  readonly sourceSessionId: string;
  readonly copySessionId: string;
  readonly cutPoint: string;
  readonly newUuid: () => string;
}) {
  const { source: sourceEntries, copy: copyEntries } = input;
  const sourceChain = activeChain(sourceEntries);
  if (sourceChain === undefined) {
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
  let parentUuid = copyHead === undefined ? undefined : uuidOf(copyHead);
  if (parentUuid === undefined) return undefined;

  const tail = tailWithParallelCalls(sourceEntries, sourceChain, cutIndex, input.cutPoint);
  if (tail === undefined) return undefined;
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
  const copiedUuids = new Map<string, string>();
  const lines: Array<string> = [];
  for (const entry of tail) {
    if (field(entry, "sessionId") !== input.sourceSessionId) return undefined;
    const sourceUuid = uuidOf(entry)!;
    const uuid = input.newUuid();
    copiedUuids.set(sourceUuid, uuid);
    const {
      logicalParentUuid: _logicalParent,
      sourceToolAssistantUUID,
      ...rest
    } = entry as Record<string, unknown>;
    const toolAssistant =
      typeof sourceToolAssistantUUID === "string"
        ? copiedUuids.get(sourceToolAssistantUUID)
        : undefined;
    lines.push(
      JSON.stringify({
        ...rest,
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
    lines.push(
      JSON.stringify({ type: "last-prompt", leafUuid: parentUuid, sessionId: input.copySessionId }),
    );
  }
  // Claude relinks preserved messages from before the boundary when it resumes the copy.
  // Older versions only identify a segment, so keep the source's conservative budget there.
  const metadata = field(copyEntries[boundary], "compactMetadata");
  const preserved = field(metadata, "preservedMessages");
  const ids = field(preserved, "allUuids") ?? field(preserved, "uuids");
  if (Array.isArray(ids)) {
    const keep = new Set<unknown>(ids);
    const retained = copyEntries.filter((entry) => keep.has(uuidOf(entry)));
    return { lines, retained: retained.length === keep.size ? retained.concat(tail) : undefined };
  }
  return {
    lines,
    retained: preserved || field(metadata, "preservedSegment") ? undefined : tail,
  };
}

/**
 * The entry in this transcript that is `cursor`, or that a fork copied from it. Undefined when
 * neither is here; `sources` lists the sessions this one copied entries from.
 */
export function claudeCursorInTranscript(
  entries: ReadonlyArray<Entry>,
  cursor: string,
): { readonly uuid: string | undefined; readonly sources: ReadonlyArray<string> } {
  const sources = new Set<string>();
  let copied: string | undefined;
  for (const entry of entries) {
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
  entries: ReadonlyArray<Entry>,
  sourceSessionId: string,
  sourceUuid: string,
): string | undefined {
  for (const entry of entries) {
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
