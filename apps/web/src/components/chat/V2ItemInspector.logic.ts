import type { OrchestrationV2FileChangeDetail, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { turnItemHasDetail } from "@t3tools/client-runtime/work-log/item-detail";
import { isHostPath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";

export function fileReadNotFoundText(
  item: OrchestrationV2TurnItem,
  output: string | null,
  cwd: string | undefined,
): string | null {
  if (item.type !== "dynamic_tool" || item.status !== "failed") return null;
  const match = /^(File not found:)[ \t]*([^\r\n]+)$/.exec(output?.trim() ?? "");
  const path = match?.[2]?.trim();
  if (!match || !path) return null;
  if (isHostPath(path)) return `${match[1]} ${path}`;

  const paths = collectToolFilePaths({ input: item.input });
  const [inputPath] = paths;
  const relative = path.replaceAll("\\", "/").replace(/^\.\//, "");
  const absoluteInput =
    paths.length === 1 &&
    inputPath &&
    isHostPath(inputPath) &&
    inputPath.replaceAll("\\", "/").endsWith(`/${relative}`)
      ? inputPath
      : undefined;
  const resolvedPath = absoluteInput ?? (cwd ? resolveWorkspaceFilePath(path, cwd) : path);
  return `${match[1]} ${resolvedPath}`;
}

function editPath(path: string, workspaceRoot: string | undefined): string {
  return workspaceRoot ? resolveWorkspaceFilePath(path, workspaceRoot) : path;
}

function formatFileChangeLine(
  change: OrchestrationV2FileChangeDetail,
  workspaceRoot: string | undefined,
): string {
  const path = editPath(change.path, workspaceRoot);
  const fileTypes = [change.fileType, change.mimeType].filter(Boolean).join(", ");
  const fileType = fileTypes ? ` (${fileTypes})` : "";
  const { operation, oldPath } = change;
  if (oldPath) {
    return `${operation} ${editPath(oldPath, workspaceRoot)} → ${path}${fileType}`;
  }
  return `${operation} ${path}${fileType}`;
}

export function fileChangeInspectorPaths(
  item: Pick<Extract<OrchestrationV2TurnItem, { type: "file_change" }>, "fileName" | "changes">,
  workspaceRoot: string | undefined,
) {
  const changes = item.changes ?? [];
  const change = changes.length === 1 ? changes[0] : undefined;
  if (changes.length === 0) {
    return { filePath: editPath(item.fileName, workspaceRoot), lines: [] };
  }
  if (
    change &&
    !change.oldPath &&
    !change.fileType &&
    !change.mimeType &&
    (change.operation === "update" || change.operation === "modify")
  ) {
    return { filePath: editPath(change.path, workspaceRoot), lines: [] };
  }
  return {
    filePath: null,
    lines: changes.map((change) => ({
      key: JSON.stringify([change.operation, change.oldPath, change.path]),
      text: formatFileChangeLine(change, workspaceRoot),
    })),
  };
}

/** The row label names the file by its path or a tail, optionally wrapped in localized text. */
export function labelNamesFile(label: string, filePath: string): boolean {
  const text = ` ${label.trim().replaceAll("\\", "/")} `;
  const path = filePath.replaceAll("\\", "/");
  for (let start = 0; start < path.length;) {
    if (text.includes(` ${path.slice(start)} `)) return true;
    const slash = path.indexOf("/", start);
    if (slash === -1) break;
    start = slash + 1;
  }
  return false;
}

export function inspectorRepeatsLabel(item: OrchestrationV2TurnItem, label: string): boolean {
  const text = label.trim();
  if (!text) return false;
  switch (item.type) {
    case "system_notice":
      return item.message.trim() === text;
    case "notification":
      return (
        item.detail?.trim() === text ||
        (item.source.kind === "command" && item.summary === text && !turnItemHasDetail(item))
      );
    case "approval_request":
      return item.prompt?.trim() === text;
    case "file_search":
      return !item.results?.length && item.pattern?.trim() === text;
    case "web_search": {
      const patterns = item.patterns ?? [];
      // The label joins queries with ", "; the panel's one-per-line list is the only unambiguous view.
      if (patterns.length > 1 && patterns.some((pattern) => pattern.includes(","))) return false;
      return !item.results?.length && patterns.join(", ").trim() === text;
    }
    default:
      return false;
  }
}

/** The row label already shows a search pattern unless the provider titled the search itself. */
export function fileSearchInspectorShowsPattern(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "file_search" }>,
): boolean {
  const pattern = item.pattern?.trim();
  return Boolean(pattern && item.title && !item.title.includes(pattern));
}

export function inspectorHasDetail(item: OrchestrationV2TurnItem): boolean {
  return item.type === "file_search"
    ? Boolean(item.results?.length) || fileSearchInspectorShowsPattern(item)
    : turnItemHasDetail(item);
}
