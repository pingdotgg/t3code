import type {
  ChatAttachment,
  MessageId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2FileChangeDetail,
  OrchestrationV2FileSearchResult,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadExport,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  OrchestrationV2WebSearchResult,
  ThreadExportFormat,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface ThreadExportAttachment {
  readonly id: string;
  readonly type: ChatAttachment["type"];
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface ThreadExportMetadata {
  readonly id: ThreadId;
  readonly title: string;
  readonly projectId: string;
  readonly provider: string;
  readonly model: string;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

export interface ThreadExportMessageEntry {
  readonly kind: "message";
  readonly id: string;
  readonly position: number;
  readonly role: "user" | "assistant" | "system";
  readonly createdAt: string;
  readonly text: string;
  readonly phase?: "commentary" | "partial_answer" | "final_answer";
  readonly attachments?: ReadonlyArray<ThreadExportAttachment>;
}

export type ThreadExportToolEntry =
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "command_execution";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly command: string;
      readonly output?: string;
      readonly exitCode?: number;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "file_change";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly fileName: string;
      readonly additions?: number;
      readonly deletions?: number;
      readonly diff?: string;
      readonly oldText?: string;
      readonly newText?: string;
      readonly changes?: ReadonlyArray<OrchestrationV2FileChangeDetail>;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "file_search";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly pattern?: string;
      readonly results?: ReadonlyArray<OrchestrationV2FileSearchResult>;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "web_search";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly patterns?: ReadonlyArray<string>;
      readonly results?: ReadonlyArray<OrchestrationV2WebSearchResult>;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "dynamic_tool";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly toolName: string | null;
      readonly input: unknown;
      readonly output?: unknown;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "checkpoint";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly checkpointId: string;
      readonly files: ReadonlyArray<{
        readonly path: string;
        readonly additions: number;
        readonly deletions: number;
      }>;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "subagent";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly provider: string;
      readonly childThreadId: string | null;
      readonly prompt: string;
      readonly result: string | null;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "proposed_plan";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly markdown: string;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly position: number;
      readonly toolType: "error";
      readonly title: string | null;
      readonly status: OrchestrationV2TurnItem["status"];
      readonly timestamp: string;
      readonly errorClass: string;
      readonly message: string;
      readonly code: string | null;
    };

export type ThreadExportEntry = ThreadExportMessageEntry | ThreadExportToolEntry;

export interface ThreadExportDocument {
  readonly version: 1;
  readonly thread: ThreadExportMetadata;
  readonly includeTools: boolean;
  readonly entries: ReadonlyArray<ThreadExportEntry>;
}

export type ThreadExportProjectionInput = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "visibleTurnItems" | "updatedAt"
> & {
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
};

export interface ThreadExportOptions {
  readonly format?: ThreadExportFormat;
  readonly includeTools?: boolean;
}

const MAX_FILENAME_SLUG_CHARS = 80;

const MIME_TYPES: Record<ThreadExportFormat, string> = {
  md: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8",
};

function normalizeLineEndings(value: string): string {
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function sanitizeHeadingText(value: string): string {
  return value.replaceAll(/[\r\n\u2028\u2029]+/g, " ").trim();
}

function longestBacktickRun(value: string): number {
  let max = 0;
  let current = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 96) {
      current += 1;
      if (current > max) max = current;
    } else {
      current = 0;
    }
  }
  return max;
}

function formatInlineCode(value: string): string {
  const singleLine = sanitizeHeadingText(value);
  const delimiter = "`".repeat(longestBacktickRun(singleLine) + 1);
  const needsPadding =
    singleLine.startsWith("`") ||
    singleLine.endsWith("`") ||
    (singleLine.startsWith(" ") && singleLine.endsWith(" ") && singleLine.trim().length > 0);
  return needsPadding
    ? `${delimiter} ${singleLine} ${delimiter}`
    : `${delimiter}${singleLine}${delimiter}`;
}

function formatCodeFence(content: string, infoString = ""): string {
  const normalized = normalizeLineEndings(content);
  const fence = "`".repeat(Math.max(3, longestBacktickRun(normalized) + 1));
  const safeInfo = sanitizeHeadingText(infoString).replaceAll("`", "");
  const body =
    normalized.length === 0 ? "" : normalized.endsWith("\n") ? normalized : `${normalized}\n`;
  return `${fence}${safeInfo}\n${body}${fence}`;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function mapAttachments(
  attachments: ReadonlyArray<ChatAttachment> | undefined,
): ReadonlyArray<ThreadExportAttachment> | undefined {
  if (attachments === undefined || attachments.length === 0) return undefined;
  return attachments.map((attachment) => ({
    id: attachment.id,
    type: attachment.type,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  }));
}

function itemTimestamp(item: OrchestrationV2TurnItem): string {
  return DateTime.formatIso(item.completedAt ?? item.startedAt ?? item.updatedAt);
}

function messageTimestamp(item: OrchestrationV2TurnItem): string {
  return DateTime.formatIso(
    item.type === "user_message"
      ? (item.startedAt ?? item.completedAt ?? item.updatedAt)
      : (item.completedAt ?? item.startedAt ?? item.updatedAt),
  );
}

function toToolEntry(row: OrchestrationV2ProjectedTurnItem): ThreadExportToolEntry | undefined {
  const { item } = row;
  const timestamp = itemTimestamp(item);
  switch (item.type) {
    case "command_execution":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "command_execution",
        title: item.title,
        status: item.status,
        timestamp,
        command: item.input,
        ...(item.output === undefined ? {} : { output: item.output }),
        ...(item.exitCode === undefined ? {} : { exitCode: item.exitCode }),
      };
    case "file_change":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "file_change",
        title: item.title,
        status: item.status,
        timestamp,
        fileName: item.fileName,
        ...(item.additions === undefined ? {} : { additions: item.additions }),
        ...(item.deletions === undefined ? {} : { deletions: item.deletions }),
        ...(item.diffStr === undefined ? {} : { diff: item.diffStr }),
        ...(item.oldStr === undefined ? {} : { oldText: item.oldStr }),
        ...(item.newStr === undefined ? {} : { newText: item.newStr }),
        ...(item.changes === undefined ? {} : { changes: item.changes }),
      };
    case "file_search":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "file_search",
        title: item.title,
        status: item.status,
        timestamp,
        ...(item.pattern === undefined ? {} : { pattern: item.pattern }),
        ...(item.results === undefined ? {} : { results: item.results }),
      };
    case "web_search":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "web_search",
        title: item.title,
        status: item.status,
        timestamp,
        ...(item.patterns === undefined ? {} : { patterns: item.patterns }),
        ...(item.results === undefined ? {} : { results: item.results }),
      };
    case "dynamic_tool":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "dynamic_tool",
        title: item.title,
        status: item.status,
        timestamp,
        toolName: item.toolName,
        input: item.input,
        ...(item.output === undefined ? {} : { output: item.output }),
      };
    case "checkpoint":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "checkpoint",
        title: item.title,
        status: item.status,
        timestamp,
        checkpointId: item.checkpointId,
        files: item.files.map((file) => ({
          path: file.path,
          additions: file.additions,
          deletions: file.deletions,
        })),
      };
    case "subagent":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "subagent",
        title: item.title,
        status: item.status,
        timestamp,
        provider: item.providerInstanceId,
        childThreadId: item.childThreadId,
        prompt: item.prompt,
        result: item.result,
      };
    case "proposed_plan":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "proposed_plan",
        title: item.title,
        status: item.status,
        timestamp,
        markdown: item.markdown,
      };
    case "error":
      return {
        kind: "tool",
        id: item.id,
        position: row.position,
        toolType: "error",
        title: item.title,
        status: item.status,
        timestamp,
        errorClass: item.failure.class,
        message: item.failure.message,
        code: item.failure.code,
      };
    default:
      return undefined;
  }
}

function buildThreadExportDocument(
  projection: ThreadExportProjectionInput,
  includeTools: boolean,
): ThreadExportDocument {
  const { thread } = projection;
  const messagesById = new Map<MessageId, OrchestrationV2ConversationMessage>();
  if (projection.messages !== undefined) {
    for (const message of projection.messages) {
      messagesById.set(message.id, message);
    }
  }

  const orderedRows = [...projection.visibleTurnItems].sort(
    (left, right) => left.position - right.position,
  );
  const entries: Array<ThreadExportEntry> = [];

  for (const row of orderedRows) {
    const { item } = row;
    if (item.type === "user_message") {
      const text =
        item.textOmitted === true
          ? (messagesById.get(item.messageId)?.text ?? item.text)
          : item.text;
      const attachments = mapAttachments(item.attachments);
      entries.push({
        kind: "message",
        id: item.id,
        position: row.position,
        role: item.createdBy === "system" ? "system" : "user",
        createdAt: messageTimestamp(item),
        text,
        ...(attachments === undefined ? {} : { attachments }),
      });
      continue;
    }

    if (item.type === "assistant_message") {
      const text =
        item.textOmitted === true
          ? (messagesById.get(item.messageId)?.text ?? item.text)
          : item.text;
      const attachments = mapAttachments(item.attachments);
      entries.push({
        kind: "message",
        id: item.id,
        position: row.position,
        role: "assistant",
        createdAt: messageTimestamp(item),
        text,
        ...(item.phase === undefined ? {} : { phase: item.phase }),
        ...(attachments === undefined ? {} : { attachments }),
      });
      continue;
    }

    if (!includeTools) continue;
    const toolEntry = toToolEntry(row);
    if (toolEntry !== undefined) {
      entries.push(toolEntry);
    }
  }

  return {
    version: 1,
    thread: {
      id: thread.id,
      title: thread.title,
      projectId: thread.projectId,
      provider: thread.providerInstanceId,
      model: thread.modelSelection.model,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      createdAt: DateTime.formatIso(thread.createdAt),
      updatedAt: DateTime.formatIso(projection.updatedAt),
      archivedAt: thread.archivedAt === null ? null : DateTime.formatIso(thread.archivedAt),
    },
    includeTools,
    entries,
  };
}

function formatRoleLabel(role: ThreadExportMessageEntry["role"]): string {
  switch (role) {
    case "user":
      return "User";
    case "assistant":
      return "Assistant";
    case "system":
      return "System";
  }
}

function formatToolMarkdown(entry: ThreadExportToolEntry): string {
  const lines: Array<string> = [];
  switch (entry.toolType) {
    case "command_execution": {
      const headingTitle = entry.title ? `: ${sanitizeHeadingText(entry.title)}` : "";
      lines.push(`### Tool: Command${headingTitle} (${entry.status}, ${entry.timestamp})`);
      lines.push("");
      lines.push(formatCodeFence(entry.command, "sh"));
      if (entry.exitCode !== undefined) {
        lines.push("");
        lines.push(`Exit code: ${formatInlineCode(String(entry.exitCode))}`);
      }
      if (entry.output !== undefined && entry.output.length > 0) {
        lines.push("");
        lines.push("**Output:**");
        lines.push("");
        lines.push(formatCodeFence(entry.output, "text"));
      }
      return lines.join("\n");
    }
    case "file_change": {
      const stats: Array<string> = [];
      if (entry.additions !== undefined) stats.push(`+${entry.additions}`);
      if (entry.deletions !== undefined) stats.push(`-${entry.deletions}`);
      const statsSuffix = stats.length > 0 ? ` (${stats.join(" / ")})` : "";
      lines.push(
        `### Tool: File Change: ${formatInlineCode(entry.fileName)}${statsSuffix} (${entry.status}, ${entry.timestamp})`,
      );
      if (entry.changes !== undefined && entry.changes.length > 0) {
        lines.push("");
        for (const change of entry.changes) {
          const from = change.oldPath ? ` from ${formatInlineCode(change.oldPath)}` : "";
          lines.push(
            `- ${sanitizeHeadingText(change.operation)} ${formatInlineCode(change.path)}${from}`,
          );
        }
      }
      if (entry.diff !== undefined && entry.diff.length > 0) {
        lines.push("");
        lines.push(formatCodeFence(entry.diff, "diff"));
      } else if (entry.oldText !== undefined || entry.newText !== undefined) {
        if (entry.oldText !== undefined) {
          lines.push("");
          lines.push("**Before:**");
          lines.push("");
          lines.push(formatCodeFence(entry.oldText, "text"));
        }
        if (entry.newText !== undefined) {
          lines.push("");
          lines.push("**After:**");
          lines.push("");
          lines.push(formatCodeFence(entry.newText, "text"));
        }
      }
      return lines.join("\n");
    }
    case "file_search": {
      const pattern = entry.pattern ? ` ${formatInlineCode(entry.pattern)}` : "";
      lines.push(`### Tool: File Search${pattern} (${entry.status}, ${entry.timestamp})`);
      if (entry.results !== undefined && entry.results.length > 0) {
        lines.push("");
        for (const result of entry.results) {
          const location =
            result.line === undefined
              ? result.fileName
              : result.column === undefined
                ? `${result.fileName}:${result.line}`
                : `${result.fileName}:${result.line}:${result.column}`;
          const preview = result.preview ? `: ${sanitizeHeadingText(result.preview)}` : "";
          lines.push(`- ${formatInlineCode(location)}${preview}`);
        }
      }
      return lines.join("\n");
    }
    case "web_search": {
      const patterns =
        entry.patterns && entry.patterns.length > 0
          ? ` ${entry.patterns.map((pattern) => formatInlineCode(pattern)).join(", ")}`
          : "";
      lines.push(`### Tool: Web Search${patterns} (${entry.status}, ${entry.timestamp})`);
      if (entry.results !== undefined && entry.results.length > 0) {
        lines.push("");
        for (const result of entry.results) {
          const label = sanitizeHeadingText(result.title ?? result.url ?? "Result");
          const url = result.url ? ` (${formatInlineCode(result.url)})` : "";
          lines.push(`- ${label}${url}`);
        }
      }
      return lines.join("\n");
    }
    case "dynamic_tool": {
      const name = entry.toolName ?? entry.title ?? "Tool";
      lines.push(`### Tool: ${formatInlineCode(name)} (${entry.status}, ${entry.timestamp})`);
      if (entry.input !== undefined) {
        lines.push("");
        lines.push("**Input:**");
        lines.push("");
        lines.push(formatCodeFence(safeJsonStringify(entry.input), "json"));
      }
      if (entry.output !== undefined) {
        lines.push("");
        lines.push("**Output:**");
        lines.push("");
        lines.push(
          formatCodeFence(
            typeof entry.output === "string" ? entry.output : safeJsonStringify(entry.output),
            typeof entry.output === "string" ? "text" : "json",
          ),
        );
      }
      return lines.join("\n");
    }
    case "checkpoint": {
      lines.push(
        `### Tool: Checkpoint ${formatInlineCode(entry.checkpointId)} (${entry.status}, ${entry.timestamp})`,
      );
      if (entry.files.length > 0) {
        lines.push("");
        for (const file of entry.files) {
          lines.push(`- ${formatInlineCode(file.path)} (+${file.additions} / -${file.deletions})`);
        }
      }
      return lines.join("\n");
    }
    case "subagent": {
      const headingTitle = entry.title ? `: ${sanitizeHeadingText(entry.title)}` : "";
      lines.push(`### Tool: Subagent${headingTitle} (${entry.status}, ${entry.timestamp})`);
      lines.push("");
      lines.push(`- **Provider:** ${formatInlineCode(entry.provider)}`);
      if (entry.childThreadId !== null) {
        lines.push(`- **Child Thread ID:** ${formatInlineCode(entry.childThreadId)}`);
      }
      if (entry.prompt.length > 0) {
        lines.push("");
        lines.push("**Prompt:**");
        lines.push("");
        lines.push(formatCodeFence(entry.prompt, "text"));
      }
      if (entry.result !== null && entry.result.length > 0) {
        lines.push("");
        lines.push("**Result:**");
        lines.push("");
        lines.push(formatCodeFence(entry.result, "text"));
      }
      return lines.join("\n");
    }
    case "proposed_plan": {
      const headingTitle = entry.title ? `: ${sanitizeHeadingText(entry.title)}` : "";
      lines.push(`### Proposed Plan${headingTitle} (${entry.status}, ${entry.timestamp})`);
      lines.push("");
      lines.push(formatCodeFence(entry.markdown, "markdown"));
      return lines.join("\n");
    }
    case "error": {
      const headingTitle = entry.title ? `: ${sanitizeHeadingText(entry.title)}` : "";
      const code = entry.code === null ? "" : `, code: ${formatInlineCode(entry.code)}`;
      lines.push(`### Error${headingTitle} (${entry.errorClass}${code}, ${entry.timestamp})`);
      lines.push("");
      lines.push(formatCodeFence(entry.message, "text"));
      return lines.join("\n");
    }
  }
}

function serializeThreadExportMarkdown(document: ThreadExportDocument): string {
  const { thread } = document;
  const title = sanitizeHeadingText(thread.title) || "Untitled thread";
  const sections: Array<string> = [];

  const metadataLines: Array<string> = [
    `# ${title}`,
    "",
    `- **Thread ID:** ${formatInlineCode(thread.id)}`,
    `- **Provider:** ${formatInlineCode(thread.provider)}`,
    `- **Model:** ${formatInlineCode(thread.model)}`,
    `- **Created:** ${formatInlineCode(thread.createdAt)}`,
    `- **Updated:** ${formatInlineCode(thread.updatedAt)}`,
  ];
  if (thread.branch !== null) {
    metadataLines.push(`- **Branch:** ${formatInlineCode(thread.branch)}`);
  }
  if (thread.worktreePath !== null) {
    metadataLines.push(`- **Worktree:** ${formatInlineCode(thread.worktreePath)}`);
  }
  if (thread.archivedAt !== null) {
    metadataLines.push(`- **Archived:** ${formatInlineCode(thread.archivedAt)}`);
  }
  sections.push(metadataLines.join("\n"));

  if (document.entries.length === 0) {
    sections.push("_No messages._");
    return `${sections.join("\n\n---\n\n")}\n`;
  }

  for (const entry of document.entries) {
    if (entry.kind === "message") {
      const lines: Array<string> = [`## ${formatRoleLabel(entry.role)} (${entry.createdAt})`];
      const body = normalizeLineEndings(entry.text).trimEnd();
      if (body.length > 0) {
        lines.push("", body);
      }
      if (entry.attachments !== undefined && entry.attachments.length > 0) {
        lines.push("", "**Attachments:**", "");
        for (const attachment of entry.attachments) {
          lines.push(
            `- ${formatInlineCode(attachment.name)} (${formatInlineCode(attachment.mimeType)}, ${attachment.sizeBytes} bytes)`,
          );
        }
      }
      sections.push(lines.join("\n"));
    } else {
      sections.push(formatToolMarkdown(entry));
    }
  }

  return `${sections.join("\n\n---\n\n")}\n`;
}

function serializeThreadExportJson(document: ThreadExportDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function buildThreadExportFilename(
  thread: Pick<OrchestrationV2AppThread, "id" | "title">,
  format: ThreadExportFormat,
): string {
  const slug = thread.title
    .normalize("NFKD")
    .replaceAll(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, MAX_FILENAME_SLUG_CHARS)
    .replaceAll(/-+$/g, "");
  const fallbackId = thread.id.replaceAll(/[^a-zA-Z0-9_-]+/g, "").slice(0, 64);
  const base = slug.length > 0 ? slug : fallbackId.length > 0 ? `thread-${fallbackId}` : "thread";
  return `${base}.${format}`;
}

export function formatThreadExport(
  projection: ThreadExportProjectionInput,
  options: ThreadExportOptions = {},
): OrchestrationV2ThreadExport {
  const format = options.format ?? "md";
  const includeTools = options.includeTools === true;
  const document = buildThreadExportDocument(projection, includeTools);
  const content =
    format === "json"
      ? serializeThreadExportJson(document)
      : serializeThreadExportMarkdown(document);
  return {
    threadId: projection.thread.id,
    title: projection.thread.title,
    format,
    filename: buildThreadExportFilename(projection.thread, format),
    mimeType: MIME_TYPES[format],
    content,
  };
}
