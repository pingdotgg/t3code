import type {
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import { commandDescription } from "@t3tools/shared/toolActivity";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { MuseItem } from "./protocol.ts";

const decodeToolArgs = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeWebSearchOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          url: Schema.optional(Schema.String),
          title: Schema.optional(Schema.String),
          snippet: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);

type Fields<
  T extends OrchestrationV2TurnItem["type"],
  K extends keyof Extract<OrchestrationV2TurnItem, { type: T }>,
> = Pick<Extract<OrchestrationV2TurnItem, { type: T }>, K>;
type MuseToolPresentation = {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly title: string | null;
} & (
  | Fields<"command_execution", "type" | "input" | "output" | "exitCode" | "description">
  | Fields<"file_change", "type" | "fileName" | "oldStr" | "newStr" | "diffStr">
  | Fields<"web_search", "type" | "patterns" | "results">
  | Fields<"dynamic_tool", "type" | "toolName" | "input" | "output">
);

export function museItemStatus(item: MuseItem): OrchestrationV2TurnItemStatus {
  if (item.status === "inProgress") return "running";
  if (item.status === "cancelled") return "cancelled";
  if (
    item.status === "completed" &&
    !(item.kind === "compaction" && item.outcome && item.outcome !== "compacted")
  )
    return "completed";
  return "failed";
}

export function isMuseCommand(item: MuseItem) {
  return item.kind === "userShell" || /shell|bash|exec_command/i.test(item.tool ?? "");
}

export function museHookRunPresentation(
  item: MuseItem,
  status = museItemStatus(item),
  terminal?: OrchestrationV2TurnItemStatus,
): Extract<MuseToolPresentation, { type: "dynamic_tool" }> | undefined {
  // Wait for the outcome so a silent success never leaves a running row behind.
  if (status === "running") return undefined;
  const output = [
    item.reason || item.failureReason,
    item.visibleOutput || item.text || item.summary?.join("\n") || item.result?.summary,
  ]
    .filter(Boolean)
    .join("\n");
  const outcome = item.runStatus ?? terminal ?? item.status;
  if (status === "completed" && outcome === "completed" && !output.trim()) return undefined;
  return {
    status,
    type: "dynamic_tool",
    toolName: item.kind,
    title: item.fallbackText || item.kind,
    input: "",
    output: output || outcome,
  };
}

export function museToolPresentation(
  item: MuseItem,
  status = museItemStatus(item),
): MuseToolPresentation {
  let args: Record<string, unknown> | undefined;
  if (item.args) {
    try {
      args = decodeToolArgs(item.args);
    } catch {
      // Streaming model-authored arguments may not be valid JSON yet.
    }
  }
  const stringArg = (...keys: string[]) => {
    for (const key of keys) {
      const value = args?.[key];
      if (typeof value === "string") return value;
    }
    return undefined;
  };
  const toolName = item.tool ?? item.kind;
  const title =
    item.kind === "subagent"
      ? item.objective || item.role || "Muse agent"
      : item.kind === "workflow"
        ? item.entryId || "Workflow"
        : toolName;
  const detail =
    status === "failed" ? item.failureReason || `Muse reported ${item.status}.` : undefined;
  const shared = { status, title: detail ? `${title}: ${detail}` : title };
  const text =
    item.visibleOutput ??
    item.result?.summary ??
    item.text ??
    item.summary?.join("\n") ??
    item.finalSummary ??
    item.fallbackText ??
    item.objective ??
    "";
  const output = detail ? [detail, text].filter(Boolean).join("\n") : text;

  if (isMuseCommand(item)) {
    return {
      ...shared,
      type: "command_execution",
      ...commandDescription(args),
      input: item.commandText ?? stringArg("command", "cmd") ?? item.args ?? "",
      output,
      ...(item.exitCode === undefined ? {} : { exitCode: item.exitCode }),
    };
  }
  if (item.kind === "toolCall" && /write|edit|patch/i.test(toolName)) {
    const fileName = stringArg("file_path", "path", "filePath")?.trim();
    if (fileName) {
      const oldStr = stringArg("old_string", "old_str", "oldStr", "oldText");
      const newStr = stringArg("new_string", "new_str", "newStr", "newText", "content");
      const diffStr = stringArg("diff", "patch", "diffStr");
      return {
        ...shared,
        type: "file_change",
        fileName,
        ...(oldStr === undefined ? {} : { oldStr }),
        ...(newStr === undefined ? {} : { newStr }),
        ...(diffStr === undefined ? {} : { diffStr }),
      };
    }
  }
  if (item.kind === "toolCall" && /web|browse|fetch/i.test(toolName)) {
    const query = stringArg("query", "url", "pattern")?.trim();
    const patterns = query ? [query] : [];
    if (Array.isArray(args?.urls)) {
      for (const value of args.urls) {
        const url = typeof value === "string" ? URL.parse(value.trim()) : null;
        if (url?.protocol === "https:" || url?.protocol === "http:") {
          patterns.push(url.origin + url.pathname);
        }
      }
    }
    const pageUrl = stringArg("url")?.trim();
    const hits =
      item.tool === "web_search" && !detail
        ? Option.getOrUndefined(decodeWebSearchOutput(text))?.results.map(
            ({ url, title, snippet }) => ({
              ...(url?.trim() ? { url: url.trim() } : {}),
              ...(title?.trim() ? { title: title.trim() } : {}),
              ...(snippet ? { snippet } : {}),
            }),
          )
        : undefined;
    const results =
      hits ?? (output ? [{ ...(pageUrl ? { url: pageUrl } : {}), snippet: output }] : []);
    return {
      ...shared,
      type: "web_search",
      ...(patterns.length ? { patterns } : {}),
      ...(results.length ? { results } : {}),
    };
  }
  return {
    ...shared,
    type: "dynamic_tool",
    toolName,
    input: args ?? item.args ?? "",
    output,
  };
}
