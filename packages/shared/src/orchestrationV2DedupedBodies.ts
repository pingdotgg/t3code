import type { CheckpointId, MessageId, NodeId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

/**
 * For clients that opt in, the server blanks a turn item's body that its record already carries
 * (message text, checkpoint files, a subagent's prompt and result) and marks the field. The client
 * copies the value back from the record. Only a body equal to the record's is blanked, so the
 * restore is exact.
 */
export interface DedupedBodySource {
  readonly messageText: (id: MessageId) => string | undefined;
  readonly checkpointFiles: (id: CheckpointId) => OrchestrationV2Checkpoint["files"] | undefined;
  readonly subagent: (id: NodeId) => WithSubagentBodies | undefined;
}

type SubagentBodies = Pick<OrchestrationV2Subagent, "prompt" | "result">;
type WithSubagentBodies = SubagentBodies & {
  readonly promptOmitted?: true;
  readonly resultOmitted?: true;
};

function sameCheckpointFiles(
  left: OrchestrationV2Checkpoint["files"],
  right: OrchestrationV2Checkpoint["files"],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftFile = left[index];
    const rightFile = right[index];
    if (leftFile === rightFile) continue;
    if (
      leftFile === undefined ||
      rightFile === undefined ||
      leftFile.path !== rightFile.path ||
      leftFile.kind !== rightFile.kind ||
      leftFile.additions !== rightFile.additions ||
      leftFile.deletions !== rightFile.deletions
    ) {
      return false;
    }
  }
  return true;
}

/** For subagent items and for a repeated `subagent.updated`, whose `previous` was sent earlier. */
export function dedupeSubagentBodies<T extends WithSubagentBodies>(
  value: T,
  previous: SubagentBodies | undefined,
): T {
  const prompt = value.prompt !== "" && previous?.prompt === value.prompt;
  const result = value.result !== null && previous?.result === value.result;
  if (!prompt && !result) return value;
  return {
    ...value,
    ...(prompt ? { prompt: "", promptOmitted: true as const } : {}),
    ...(result ? { result: null, resultOmitted: true as const } : {}),
  };
}

/**
 * A marked body whose record is missing, or whose record field is itself blank and marked, stays
 * blank and marked. When `compactItemBodies` compacted a settled record to a preview with
 * `*Omitted: true`, restoring from it preserves the preview and keeps `*Omitted: true` so detail
 * views still know the full body lives on the server.
 */
export function restoreSubagentBodies<T extends WithSubagentBodies>(
  value: T,
  previous: WithSubagentBodies | undefined,
): T {
  if (previous === undefined) return value;
  const restorePrompt =
    value.promptOmitted === true && value.prompt === "" && previous.prompt !== "";
  const restoreResult =
    value.resultOmitted === true && value.result === null && previous.result !== null;
  if (!restorePrompt && !restoreResult) return value;
  const keepPromptOmitted = restorePrompt
    ? previous.promptOmitted === true
    : value.promptOmitted === true;
  const keepResultOmitted = restoreResult
    ? previous.resultOmitted === true
    : value.resultOmitted === true;
  const { promptOmitted: _promptOmitted, resultOmitted: _resultOmitted, ...rest } = value;
  // Dropping both optional markers from `T` and keeping any still-omitted marker leaves a `T`.
  return {
    ...rest,
    ...(restorePrompt ? { prompt: previous.prompt } : {}),
    ...(keepPromptOmitted ? { promptOmitted: true as const } : {}),
    ...(restoreResult ? { result: previous.result } : {}),
    ...(keepResultOmitted ? { resultOmitted: true as const } : {}),
  } as T;
}

export function dedupeTurnItemBodies(
  item: OrchestrationV2TurnItem,
  source: DedupedBodySource,
): OrchestrationV2TurnItem {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.text !== "" && source.messageText(item.messageId) === item.text
        ? { ...item, text: "", textOmitted: true }
        : item;
    case "checkpoint": {
      const files = source.checkpointFiles(item.checkpointId);
      return item.files.length > 0 && files !== undefined && sameCheckpointFiles(files, item.files)
        ? { ...item, files: [], filesOmitted: true }
        : item;
    }
    case "subagent":
      return dedupeSubagentBodies(item, source.subagent(item.subagentId));
    default:
      return item;
  }
}

export function restoreTurnItemBodies(
  item: OrchestrationV2TurnItem,
  source: DedupedBodySource,
): OrchestrationV2TurnItem {
  switch (item.type) {
    case "user_message":
    case "assistant_message": {
      const text = item.textOmitted === true ? source.messageText(item.messageId) : undefined;
      if (text === undefined) return item;
      const { textOmitted: _textOmitted, ...rest } = item;
      return { ...rest, text };
    }
    case "checkpoint": {
      const files =
        item.filesOmitted === true ? source.checkpointFiles(item.checkpointId) : undefined;
      if (files === undefined) return item;
      if (files.length === 0 && (item.filesTotal?.count ?? 0) > 0) return item;
      if (item.filesTotal !== undefined && files.length < item.filesTotal.count) {
        return { ...item, files };
      }
      const { filesOmitted: _filesOmitted, filesTotal: _filesTotal, ...rest } = item;
      return { ...rest, files };
    }
    case "subagent":
      return item.promptOmitted === true || item.resultOmitted === true
        ? restoreSubagentBodies(item, source.subagent(item.subagentId))
        : item;
    default:
      return item;
  }
}

/** Builds each index on first lookup, so a snapshot without marked items builds none. */
function snapshotBodySource(projection: OrchestrationV2ThreadProjection): DedupedBodySource {
  let messages: Map<MessageId, string> | undefined;
  let checkpoints: Map<CheckpointId, OrchestrationV2Checkpoint["files"]> | undefined;
  let subagents: Map<NodeId, OrchestrationV2Subagent> | undefined;
  return {
    messageText: (id) =>
      (messages ??= new Map(projection.messages.map((message) => [message.id, message.text]))).get(
        id,
      ),
    checkpointFiles: (id) =>
      (checkpoints ??= new Map(
        projection.checkpoints.map((checkpoint) => [checkpoint.id, checkpoint.files]),
      )).get(id),
    subagent: (id) =>
      (subagents ??= new Map(projection.subagents.map((subagent) => [subagent.id, subagent]))).get(
        id,
      ),
  };
}

/**
 * Inherited rows belong to another thread, whose records this projection lacks. Maps each item
 * once, so an item shared by `visibleTurnItems` and `turnItems` stays one object.
 */
function mapLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
  map: (item: OrchestrationV2TurnItem) => OrchestrationV2TurnItem,
): OrchestrationV2ThreadProjection {
  const mapped = new Map<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  let changed = false;
  const once = (item: OrchestrationV2TurnItem) => {
    let next = mapped.get(item);
    if (next === undefined) {
      next = map(item);
      mapped.set(item, next);
      changed ||= next !== item;
    }
    return next;
  };
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) return row;
    const item = once(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const turnItems = projection.turnItems.map(once);
  return changed ? { ...projection, visibleTurnItems, turnItems } : projection;
}

export function dedupeSnapshotBodies(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const source = snapshotBodySource(projection);
  return mapLocalTurnItems(projection, (item) => dedupeTurnItemBodies(item, source));
}

/** Call on every decoded snapshot before reducers or caches see it. */
export function restoreSnapshotBodies(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const source = snapshotBodySource(projection);
  return mapLocalTurnItems(projection, (item) => restoreTurnItemBodies(item, source));
}

function historyPageBodySource(
  page: Pick<OrchestrationV2ThreadHistoryPage, "messages" | "subagents">,
): DedupedBodySource {
  let messages: Map<MessageId, string> | undefined;
  let subagents: Map<NodeId, OrchestrationV2Subagent> | undefined;
  return {
    messageText: (id) =>
      page.messages === undefined || page.messages.length === 0
        ? undefined
        : (messages ??= new Map(page.messages.map((message) => [message.id, message.text]))).get(
            id,
          ),
    checkpointFiles: () => undefined,
    subagent: (id) =>
      page.subagents === undefined || page.subagents.length === 0
        ? undefined
        : (subagents ??= new Map(page.subagents.map((subagent) => [subagent.id, subagent]))).get(
            id,
          ),
  };
}

function mapHistoryPageItems<
  Page extends Pick<OrchestrationV2ThreadHistoryPage, "items" | "messages" | "subagents">,
>(page: Page, map: (item: OrchestrationV2TurnItem) => OrchestrationV2TurnItem): Page {
  let changed = false;
  const items = page.items.map((row) => {
    const item = map(row.item);
    if (item === row.item) return row;
    changed = true;
    return { ...row, item };
  });
  return changed ? { ...page, items } : page;
}

export function dedupeHistoryPageBodies<
  Page extends Pick<OrchestrationV2ThreadHistoryPage, "items" | "messages" | "subagents">,
>(page: Page): Page {
  if (
    (page.messages === undefined || page.messages.length === 0) &&
    (page.subagents === undefined || page.subagents.length === 0)
  ) {
    return page;
  }
  const source = historyPageBodySource(page);
  return mapHistoryPageItems(page, (item) => dedupeTurnItemBodies(item, source));
}

export function restoreHistoryPageBodies<
  Page extends Pick<OrchestrationV2ThreadHistoryPage, "items" | "messages" | "subagents">,
>(page: Page): Page {
  if (
    (page.messages === undefined || page.messages.length === 0) &&
    (page.subagents === undefined || page.subagents.length === 0)
  ) {
    return page;
  }
  const source = historyPageBodySource(page);
  return mapHistoryPageItems(page, (item) => restoreTurnItemBodies(item, source));
}
