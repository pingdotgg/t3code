import type {
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2WebSearchResult,
} from "@t3tools/contracts";

import { asRecord, nonBlank } from "./record.ts";

type HistoryItemBase = Omit<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "type" | "toolName" | "input" | "output" | "status" | "title"
>;

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

// Search output stays on the timeline wire, so keep it a preview.
const SEARCH_PREVIEW_MAX_CHARS = 8_000;

function recordedEditPatch(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length < 2) return undefined;
  const lines = (value: string) => (value === "" ? [] : value.replace(/\r?\n$/, "").split(/\r?\n/));
  const hunks: string[] = [];
  for (const occurrence of value as unknown[]) {
    const entry = asRecord(occurrence);
    const { startLine, newStartLine = startLine, oldText, newText } = entry ?? {};
    if (
      typeof startLine !== "number" ||
      !Number.isSafeInteger(startLine) ||
      startLine < 1 ||
      typeof newStartLine !== "number" ||
      !Number.isSafeInteger(newStartLine) ||
      newStartLine < 1 ||
      typeof oldText !== "string" ||
      typeof newText !== "string"
    )
      return undefined;
    const before = lines(oldText);
    const after = lines(newText);
    const newlineChanged = oldText.endsWith("\n") !== newText.endsWith("\n");
    const missingNewline = "\\ No newline at end of file";
    hunks.push(
      [
        `@@ -${startLine},${before.length} +${newStartLine},${after.length} @@`,
        ...before.map((line) => `-${line}`),
        ...(newlineChanged && before.length > 0 && !oldText.endsWith("\n") ? [missingNewline] : []),
        ...after.map((line) => `+${line}`),
        ...(newlineChanged && after.length > 0 && !newText.endsWith("\n") ? [missingNewline] : []),
      ].join("\n"),
    );
  }
  return hunks.join("\n") + "\n";
}

const EFFECT_STATUS: Record<string, OrchestrationV2TurnItemStatus> = {
  pending: "pending",
  running: "running",
  blocked: "waiting",
  completed: "completed",
  skipped: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

/** Whether a Vibe effect state is terminal, so the item gets a `completedAt`. */
export function vibeEffectSettled(entry: Record<string, unknown>): boolean {
  const status = nonBlank(asRecord(entry["state"])?.["status"]);
  return (
    status !== undefined && status !== "pending" && status !== "running" && status !== "blocked"
  );
}

function effectOutput(state: Record<string, unknown> | undefined): string | undefined {
  const outputText = text(state?.["outputText"]);
  if (outputText) return outputText;
  const output = state?.["output"];
  const record = asRecord(output);
  const shellOutput =
    text(record?.["output"]) ||
    [text(record?.["stdout"]), text(record?.["stderr"])].filter(Boolean).join("\n");
  if (shellOutput) return shellOutput;
  // A command that printed nothing still reports an output record with empty fields.
  if (output === null || output === undefined || (record !== undefined && "stdout" in record)) {
    return nonBlank(asRecord(state?.["error"])?.["message"]) ?? nonBlank(state?.["reason"]);
  }
  return typeof output === "string" ? output : JSON.stringify(output, null, 2);
}

/**
 * Projects a non-message Vibe history entry (`reasoning` or `effect`) to a turn item.
 * Returns undefined for entries the timeline does not show (callbacks, notices, checkpoints).
 */
export function vibeHistoryTurnItem(
  base: HistoryItemBase,
  entry: Record<string, unknown>,
): OrchestrationV2TurnItem | undefined {
  if (entry["type"] === "checkpoint" && entry["kind"] === "compaction") {
    const streaming = entry["generationStatus"] === "in_progress";
    const details = asRecord(entry["details"]);
    const beforeTokenCount = details?.["currentContextTokens"];
    const summary = text(details?.["summary"]);
    return {
      ...base,
      status: streaming ? "running" : "completed",
      title: text(entry["message"]) ?? (streaming ? "Compacting context" : "Context compacted"),
      type: "compaction",
      driver: null,
      ...(summary ? { summary } : {}),
      ...(typeof beforeTokenCount === "number" &&
      Number.isInteger(beforeTokenCount) &&
      beforeTokenCount >= 0
        ? { beforeTokenCount }
        : {}),
    };
  }
  if (entry["type"] === "reasoning") {
    const reasoning = text(entry["text"]);
    if (!reasoning) return undefined;
    const streaming = entry["generationStatus"] === "in_progress";
    return {
      ...base,
      status: streaming ? "running" : "completed",
      title: null,
      type: "reasoning",
      text: reasoning,
      streaming,
    };
  }
  if (entry["type"] !== "effect") return undefined;

  const detail = asRecord(entry["detail"]);
  const state = asRecord(entry["state"]);
  const input = asRecord(detail?.["input"]);
  // Vibe names MCP tools `mcp_<server>.<tool>`; T3's tool labels expect `mcp__<server>__<tool>`.
  const toolName =
    nonBlank(detail?.["toolName"])?.replace(/^mcp_([^.]+)\.(.+)$/, "mcp__$1__$2") ?? null;
  const status = EFFECT_STATUS[nonBlank(state?.["status"]) ?? ""] ?? "running";
  const title =
    nonBlank(asRecord(detail?.["display"])?.["summary"]) ?? nonBlank(entry["title"]) ?? null;
  const outputRecord = asRecord(state?.["output"]);
  const common = { ...base, status, title };

  switch (nonBlank(detail?.["kind"])) {
    case "shell": {
      const output = effectOutput(state);
      const exitCode = outputRecord?.["exitCode"];
      return {
        ...common,
        type: "command_execution",
        input: nonBlank(input?.["command"]) ?? title ?? toolName ?? "shell",
        ...(output === undefined ? {} : { output }),
        ...(typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : {}),
        ...(status === "failed" || asRecord(state?.["display"])?.["success"] === false
          ? { outputIndicatesFailure: true }
          : {}),
      };
    }
    case "file_edit":
    case "file_write": {
      const fileName = nonBlank(input?.["filePath"]);
      if (fileName === undefined) break;
      const occurrences = outputRecord?.["occurrences"];
      const diffStr = recordedEditPatch(occurrences);
      if (diffStr !== undefined) return { ...common, type: "file_change", fileName, diffStr };
      const singleOccurrence =
        Array.isArray(occurrences) && occurrences.length === 1
          ? asRecord(occurrences[0])
          : undefined;
      const changes = Array.isArray(input?.["changes"]) ? input["changes"].map(asRecord) : [];
      const oldStr =
        text(singleOccurrence?.["oldText"]) ??
        text(outputRecord?.["oldString"]) ??
        text(input?.["oldString"]) ??
        (detail?.["kind"] === "file_write" ? text(outputRecord?.["previousContent"]) : undefined) ??
        (changes.length > 0
          ? changes.map((c) => text(c?.["oldString"]) ?? "").join("\n")
          : undefined);
      const newStr =
        text(singleOccurrence?.["newText"]) ??
        text(outputRecord?.["newString"]) ??
        text(input?.["newString"]) ??
        text(input?.["content"]) ??
        (changes.length > 0
          ? changes.map((c) => text(c?.["newString"]) ?? "").join("\n")
          : undefined);
      return {
        ...common,
        type: "file_change",
        fileName,
        ...(oldStr === undefined ? {} : { oldStr }),
        ...(newStr === undefined ? {} : { newStr }),
      };
    }
    case "file_search": {
      const pattern = nonBlank(input?.["pattern"]);
      const matches = outputRecord?.["parsedMatches"];
      const results = Array.isArray(matches)
        ? matches.flatMap((match: unknown) => {
            const record = asRecord(match);
            const fileName = nonBlank(record?.["path"]);
            if (fileName === undefined) return [];
            const line = record?.["line"];
            return [
              {
                fileName,
                ...(typeof line === "number" && Number.isInteger(line) && line > 0 ? { line } : {}),
              },
            ];
          })
        : [];
      return {
        ...common,
        type: "file_search",
        ...(pattern === undefined ? {} : { pattern }),
        results,
      };
    }
    case "web_search": {
      const answer = nonBlank(outputRecord?.["answer"]);
      const sources = outputRecord?.["sources"];
      const results: OrchestrationV2WebSearchResult[] = [];
      if (answer !== undefined)
        results.push({ snippet: answer.slice(0, SEARCH_PREVIEW_MAX_CHARS) });
      if (Array.isArray(sources)) {
        for (const source of sources as unknown[]) {
          const record = asRecord(source);
          const url = nonBlank(record?.["url"]);
          const title = nonBlank(record?.["title"]);
          if (url !== undefined) results.push({ url, ...(title === undefined ? {} : { title }) });
        }
      }
      if (status === "failed" && results.length === 0) {
        const diagnostic = nonBlank(asRecord(state?.["error"])?.["message"]) ?? effectOutput(state);
        if (diagnostic?.trim())
          results.push({ snippet: diagnostic.slice(0, SEARCH_PREVIEW_MAX_CHARS) });
      }
      const query = nonBlank(input?.["query"]);
      return {
        ...common,
        type: "web_search",
        ...(query === undefined ? {} : { patterns: [query] }),
        ...(results.length === 0 ? {} : { results }),
      };
    }
  }
  const output = effectOutput(state);
  return {
    ...common,
    type: "dynamic_tool",
    toolName,
    input: detail?.["input"] ?? null,
    ...(output === undefined ? {} : { output }),
  };
}
