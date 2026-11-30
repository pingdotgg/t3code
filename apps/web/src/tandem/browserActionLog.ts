import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { WorkLogToolLifecycleStatus } from "@t3tools/client-runtime/work-log/presentation";
import { t3ToolResultIndicatesFailure } from "@t3tools/client-runtime/t3ToolSummary";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

export type DynamicToolItem = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;

export interface BrowserAction {
  readonly row: ThreadStructureVisibleTurnItem;
  readonly item: DynamicToolItem;
  readonly status: WorkLogToolLifecycleStatus;
  readonly detail: string | null;
}

const MAX_DETAIL = 140;

const isBrowserTool = (id: string | null) =>
  id !== null && (id.startsWith("preview_") || id.startsWith("t3_preview_"));

function browserActionStatus(item: DynamicToolItem): WorkLogToolLifecycleStatus {
  if (item.status === "failed" || t3ToolResultIndicatesFailure(item.output)) return "failed";
  switch (item.status) {
    case "completed":
    case "idle":
      return "completed";
    case "cancelled":
    case "interrupted":
      return "stopped";
    default:
      return "inProgress";
  }
}

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const clip = (value: string) =>
  value.length > MAX_DETAIL ? `${value.slice(0, MAX_DETAIL - 1)}…` : value;

/** A short, human-readable target for one call: the URL, element, keys or text it used. */
export function browserActionDetail(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const fields = input as Record<string, unknown>;
  const target = fields.target as Record<string, unknown> | undefined;
  const port = typeof target?.port === "number" ? `localhost:${target.port}` : undefined;
  const element = text(fields.locator) ?? text(fields.selector);
  const point =
    typeof fields.x === "number" && typeof fields.y === "number"
      ? `(${Math.round(fields.x)}, ${Math.round(fields.y)})`
      : undefined;
  const typed = text(fields.text);
  const values = Array.isArray(fields.values) ? fields.values.join(", ") : undefined;
  const paths = Array.isArray(fields.paths) ? fields.paths.join(", ") : undefined;
  const scroll =
    typeof fields.deltaX === "number" || typeof fields.deltaY === "number"
      ? `Δ ${fields.deltaX ?? 0}, ${fields.deltaY ?? 0}`
      : undefined;
  const drag =
    text(fields.source) && text(fields.target)
      ? `${text(fields.source)} → ${text(fields.target)}`
      : undefined;

  let detail: string | undefined;
  switch (fields.action) {
    case "type":
      detail = typed && (element ? `"${typed}" → ${element}` : `"${typed}"`);
      break;
    case "press":
      detail = text(fields.key);
      break;
    case "select":
      detail = values && (element ? `${values} → ${element}` : values);
      break;
    case "upload":
      detail = paths;
      break;
    case "scroll":
      detail = scroll && (element ? `${scroll} · ${element}` : scroll);
      break;
    case "drag":
      detail = drag;
      break;
    default:
      detail =
        text(fields.url) ??
        port ??
        element ??
        point ??
        typed ??
        text(fields.expression) ??
        (typeof fields.width === "number" && typeof fields.height === "number"
          ? `${fields.width}×${fields.height}`
          : undefined);
  }
  return detail ? clip(detail.replace(/\s+/g, " ")) : null;
}

/** The thread's preview browser tool calls, oldest first, as the transcript holds them. */
export function browserActions(
  rows: ReadonlyArray<ThreadStructureVisibleTurnItem>,
): ReadonlyArray<BrowserAction> {
  const actions: BrowserAction[] = [];
  for (const row of rows) {
    const item = row.item;
    if (item.type !== "dynamic_tool" || !isBrowserTool(resolveT3McpToolId(item.toolName))) continue;
    actions.push({
      row,
      item,
      status: browserActionStatus(item),
      detail: browserActionDetail(item.input),
    });
  }
  return actions;
}

/** MCP error output arrives as the tool result's JSON; show only the message it carries. */
export function browserActionErrorText(output: string): string {
  try {
    const { content } = JSON.parse(output) as { content?: unknown };
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const text = content
        .map((part) => (part as { text?: unknown })?.text)
        .filter((part): part is string => typeof part === "string")
        .join("\n");
      if (text) return text;
    }
  } catch {
    // Not JSON: already plain text.
  }
  return output;
}
