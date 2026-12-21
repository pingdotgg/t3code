import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

/** One `desktop_act` line as a client shows it; "pending" until its result arrives. */
export interface DesktopCallLine {
  readonly line: string;
  readonly status: "done" | "failed" | "skipped" | "pending";
  readonly detail: string | null;
  readonly seconds: number | null;
  readonly found: { readonly x: number; readonly y: number } | null;
}

/** A `desktop_observe` or `desktop_act` call, read from the turn item's input and output. */
export interface DesktopCall {
  readonly tool: "observe" | "act";
  readonly display: number;
  readonly lines: ReadonlyArray<DesktopCallLine>;
  readonly observed: {
    readonly frontApp: string | null;
    readonly width: number;
    readonly height: number;
    readonly marks: number;
  } | null;
  readonly stopped: string | null;
  readonly error: string | null;
  readonly failed: boolean;
  /** Changes whenever anything shown changes. */
  readonly key: string;
}

const MAX_PARSED_LENGTH = 65_536;
const MAX_DEPTH = 4;
const MAX_BLOCKS = 8;
const LINE_STATUSES = new Set(["done", "failed", "skipped"]);

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

// Providers wrap a tool result in MCP envelopes: structured content, text blocks, JSON strings.
function unwrap(
  value: unknown,
  depth = 0,
): { data: Record<string, unknown> | null; failed: boolean } {
  if (depth > MAX_DEPTH || value == null) return { data: null, failed: false };
  if (typeof value === "string") {
    if (value.length > MAX_PARSED_LENGTH) return { data: null, failed: false };
    try {
      return unwrap(JSON.parse(value), depth + 1);
    } catch {
      return { data: null, failed: false };
    }
  }
  if (Array.isArray(value)) {
    let failed = false;
    for (const block of value.slice(0, MAX_BLOCKS)) {
      const result = unwrap(record(block)?.text ?? block, depth + 1);
      failed ||= result.failed;
      if (result.data !== null) return { data: result.data, failed };
    }
    return { data: null, failed };
  }
  const object = record(value);
  if (object === null) return { data: null, failed: false };
  const failed = object.isError === true || object.is_error === true || object.error != null;
  const content = object.structuredContent ?? object.content;
  if (content !== undefined) {
    const nested = unwrap(content, depth + 1);
    return { data: nested.data ?? (failed ? object : null), failed: failed || nested.failed };
  }
  return { data: object, failed };
}

/** Which desktop tool a tool name is, if any; `desktop_step` shows as act. */
export function desktopToolOf(toolName: string | null | undefined): "observe" | "act" | null {
  const id = resolveT3McpToolId(toolName);
  return id === "desktop_act" || id === "desktop_step"
    ? "act"
    : id === "desktop_observe"
      ? "observe"
      : null;
}

// A `desktop_step` step before its result names its action and target; after, its act lines.
const stepLabel = (step: Record<string, unknown> | null) =>
  [text(step?.action), text(step?.target) ?? text(step?.text)].filter(Boolean).join(" ");

export function parseDesktopCall(
  tool: "observe" | "act",
  input: unknown,
  output: unknown,
): DesktopCall {
  const args = unwrap(input).data;
  const result = unwrap(output);
  const data = result.failed ? null : result.data;
  const display = finite(args?.display) ?? finite(data?.display) ?? 0;
  const commands =
    typeof args?.commands === "string"
      ? args.commands
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line !== "")
      : [];
  const steps = Array.isArray(args?.steps) ? args.steps : null;
  const reported = Array.isArray(data?.results)
    ? data.results
    : Array.isArray(data?.steps)
      ? data.steps
      : [];
  const labels =
    steps === null
      ? commands
      : steps.map(
          (step, index) =>
            text(record(reported[index])?.line)?.replace(/\n/g, "; ") ?? stepLabel(record(step)),
        );
  const lines = labels.map((line, index): DesktopCallLine => {
    const entry = record(reported[index]);
    // A step the actor handed back shows as failed, with its reason.
    const status = entry?.status === "escalated" ? "failed" : entry?.status;
    const found = record(entry?.found);
    const x = finite(found?.x);
    const y = finite(found?.y);
    return {
      line,
      status:
        typeof status === "string" && LINE_STATUSES.has(status)
          ? (status as DesktopCallLine["status"])
          : "pending",
      detail: text(entry?.detail),
      seconds: finite(entry?.seconds),
      found: x === null || y === null ? null : { x, y },
    };
  });
  const screenshot = record(data?.screenshot);
  const observed =
    tool === "observe" && data !== null
      ? {
          frontApp: text(data.frontApp),
          width: finite(screenshot?.width) ?? 0,
          height: finite(screenshot?.height) ?? 0,
          marks: Array.isArray(data.ink) ? data.ink.length : 0,
        }
      : null;
  const stopped = text(data?.stopped);
  const error = result.failed
    ? (text(result.data?.message) ?? text(result.data?.error) ?? text(result.data?.reason))
    : null;
  return {
    tool,
    display,
    lines,
    observed,
    stopped,
    error,
    failed: result.failed,
    key: JSON.stringify([lines, observed, stopped, error]),
  };
}
