import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

type FileChange = Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>;

function isStoppedEdit(item: OrchestrationV2TurnItem): item is FileChange {
  return (
    item.type === "file_change" && (item.status === "interrupted" || item.status === "cancelled")
  );
}

function isCancelledApproval(item: OrchestrationV2TurnItem): boolean {
  return item.type === "approval_request" && item.status === "cancelled";
}

/** The paths an approval prompt names: one per line, or the `path` of a tool input shown as JSON. */
function promptPaths(prompt: string): ReadonlyArray<string> {
  if (!prompt.startsWith("{")) return prompt.split("\n");
  // Long inputs are cut, so the prompt as a whole may not parse.
  const literal = /^ {2}"(?:path|file_path)": (".*"),?$/m.exec(prompt)?.[1];
  if (literal === undefined) return [];
  try {
    // Pi drops a leading @ before it opens the file.
    return [String(JSON.parse(literal)).replace(/^@/, "")];
  } catch {
    return [];
  }
}

/** `asked` is a path, or `folder/*` when the approval is for a folder outside the project. */
function approvalCoversFile(asked: string, fileName: string): boolean {
  const path = asked.replaceAll("\\", "/");
  const file = fileName.replaceAll("\\", "/");
  return (
    path === file ||
    path.endsWith(`/${file}`) ||
    file.endsWith(`/${path}`) ||
    (path.endsWith("/*") && file.startsWith(path.slice(0, -1)))
  );
}

/** A patch stopped before it ran carries its tool's name in place of a file. */
const PATCH_TOOL_NAMES: ReadonlySet<string> = new Set(["apply_patch", "patch"]);

/** Pi cuts long tool inputs, which can drop the path. */
const CUT_PROMPT = /\n\.\.\. \d+ more characters not shown/;

/** Edits that never ran, because the turn stopped while their approval was still waiting. */
function editsStoppedBeforeApproval(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlySet<TurnItemId> {
  const stopped = new Set<TurnItemId>();
  const edits = items.filter(isStoppedEdit);
  if (edits.length === 0) return stopped;
  for (const approval of items) {
    if (approval.type !== "approval_request" || approval.status !== "cancelled") continue;
    const candidates = edits.filter(
      (edit) =>
        edit.threadId === approval.threadId &&
        edit.runId === approval.runId &&
        !stopped.has(edit.id),
    );
    const nativeId = approval.nativeItemRef?.nativeId;
    let edit =
      nativeId == null
        ? undefined
        : candidates.find((candidate) => candidate.nativeItemRef?.nativeId === nativeId);
    // Some providers give the approval an id of its own; its prompt then lists the paths.
    if (edit === undefined && approval.requestKind === "file-change" && approval.prompt) {
      const asked = promptPaths(approval.prompt);
      const earlier = candidates.filter((candidate) => candidate.ordinal < approval.ordinal);
      edit = earlier.findLast((candidate) =>
        asked.some((path) => approvalCoversFile(path, candidate.fileName)),
      );
      const pathUnknown = asked.length === 0 && CUT_PROMPT.test(approval.prompt);
      const only = earlier.length === 1 ? earlier[0] : undefined;
      if (only && (pathUnknown || PATCH_TOOL_NAMES.has(only.fileName))) edit ??= only;
    }
    if (edit) stopped.add(edit.id);
  }
  return stopped;
}

type Rows = ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>;

/** The rows around `index` up to the user messages on either side; `end` is exclusive. */
function turnBounds(rows: Rows, index: number): { readonly start: number; readonly end: number } {
  let start = index;
  while (start > 0 && rows[start - 1]!.item.type !== "user_message") start -= 1;
  let end = index + 1;
  while (end < rows.length && rows[end]!.item.type !== "user_message") end += 1;
  return { start, end };
}

/**
 * Whether the row at an index is an edit that never ran. Only a stopped edit reads other rows, and
 * only those of its own turn, once per turn.
 */
export function createStoppedEditLookup(rows: Rows): (index: number) => boolean {
  let turn = { start: 0, end: 0 };
  let stopped: ReadonlySet<TurnItemId> = new Set();
  return (index) => {
    const { item } = rows[index]!;
    if (!isStoppedEdit(item)) return false;
    if (index < turn.start || index >= turn.end) {
      turn = turnBounds(rows, index);
      stopped = editsStoppedBeforeApproval(rows.slice(turn.start, turn.end).map((row) => row.item));
    }
    return stopped.has(item.id);
  };
}

/** Stopped edits that the row at `index` can settle: none unless it is a cancelled approval. */
export function stoppedEditsBeforeApproval(rows: Rows, index: number): ReadonlyArray<number> {
  const edits: number[] = [];
  if (!isCancelledApproval(rows[index]!.item)) return edits;
  for (let row = index - 1; row >= 0 && rows[row]!.item.type !== "user_message"; row -= 1) {
    if (isStoppedEdit(rows[row]!.item)) edits.push(row);
  }
  return edits;
}
