// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite reads the native session database read-only.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import type {
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
} from "@t3tools/contracts/orchestrationV2";
import type {
  AcpCommandProgress,
  AcpPromptBackgroundActivity,
  AcpSubagentTranscriptEntry,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import { protoFields } from "./AntigravityConfig.ts";
export { protoFields };
import {
  boundAntigravityToolText,
  isCutAntigravityToolText,
  sanitizeAntigravityToolPayload,
} from "./AntigravityProtocol.ts";

// Field numbers from the runtime's trajectory protos (exa.cortex_pb).
const STEP_METADATA = 5;
const METADATA_TOOL_CALL = 4;
const STEP_PLANNER_RESPONSE = 20;
const PLANNER_REPLY_TEXT = 1;
const PLANNER_TOOL_CALLS = 7;
const STEP_SYSTEM_MESSAGE = 114;
const SYSTEM_MESSAGE_TEXT = 1;
const STEP_GENERIC_TOOL_CALL = 140;
const GENERIC_TOOL_RESULT = 2;
const GENERIC_TOOL_RESULT_TEXT = 1;
const STEP_INVOKE_SUBAGENT = 143;
const INVOKE_SPECS = 9;
const INVOKE_RESULTS = 10;
const INVOKE_SUBAGENT_STEP_TYPE = 127;
const GENERIC_TOOL_STEP_TYPE = 132;

// One open reads at most this much; past any bound the batch view stays as it was.
const MAX_STEP_BYTES = 1024 * 1024;
const MAX_INVOKE_ROWS = 200;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_CHILDREN = 16;
const TRANSCRIPT_BYTE_CAP = 256 * 1024;
const BATCH_TRANSCRIPT_BYTES = 512 * 1024;
const STEP_TEXT_CAP = 4_000;
const TOOL_INPUT_CAP = 1_000;
const MAX_MESSAGE_FILES = 8_192;
const MAX_INBOX_DIRECTORY_FILES = 16_384;
const MAX_REMEMBERED_INBOXES = 16;
const MAX_DETACHED_CHILDREN = 1_024;
const INBOX_READ_CONCURRENCY = 32;

/** T3's title for a batch whose launch text it never saw. */
export const ANTIGRAVITY_SUBAGENT_BATCH_TITLE = "Antigravity subagent batch";

interface AntigravityChildLaunch {
  readonly role: string;
  readonly prompt: string;
}

const LaunchInput = Schema.Struct({ Role: Schema.String, Prompt: Schema.String });
const SwarmAddInput = Schema.Struct({
  action: Schema.String,
  name: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  brief: Schema.optional(Schema.String),
  n: Schema.optional(Schema.Number),
  tasks: Schema.optional(Schema.Array(Schema.String)),
});
// agy 1.5 launches one child per call with a flat input; earlier releases send a batch.
const decodeLaunchInput = Schema.decodeUnknownOption(
  Schema.Union([Schema.Struct({ Subagents: Schema.NonEmptyArray(LaunchInput) }), LaunchInput]),
);
const decodeSwarmAddInput = Schema.decodeUnknownOption(SwarmAddInput);

// The tool input is untrusted; a huge `n` must not allocate a launch per requested worker.
const MAX_SWARM_ADD_LAUNCHES = 64;

function swarmAddLaunches(input: unknown): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const decoded = Option.getOrUndefined(decodeSwarmAddInput(input));
  if (decoded === undefined || decoded.action.trim().toLowerCase() !== "add") return undefined;
  const baseName = decoded.name?.trim().replace(/^@/, "") ?? "";
  const brief = decoded.brief?.trim() ?? "";
  const tasks = decoded.tasks ?? [];
  const requestedCount =
    decoded.n !== undefined && Number.isFinite(decoded.n) ? Math.trunc(decoded.n) : 0;
  const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_ADD_LAUNCHES);
  const roleSuffix =
    decoded.role !== undefined && decoded.role.trim().length > 0 && decoded.role !== "worker"
      ? ` (${decoded.role.trim()})`
      : "";

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        role: baseName.length > 0 ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt,
      },
    ];
  }

  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : task || brief;
    const role =
      baseName.length > 0
        ? `@${baseName}-${index + 1}${roleSuffix}`
        : `Swarm worker ${index + 1}${roleSuffix}`;
    return { role, prompt };
  });
}

/** `invoke_subagent` or native `swarm` (`action: "add"`) arguments. */
export function antigravitySubagentLaunches(
  input: unknown,
): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const classic = Option.getOrUndefined(
    Option.map(decodeLaunchInput(input), (decoded) =>
      ("Subagents" in decoded ? decoded.Subagents : [decoded]).map((entry) => ({
        role: entry.Role,
        prompt: entry.Prompt,
      })),
    ),
  );
  return classic ?? swarmAddLaunches(input);
}

/** Batch title and prompt; reads match permission-prompt tool call ids against this exact text. */
export function describeAntigravitySubagentLaunches(
  launches: ReadonlyArray<AntigravityChildLaunch>,
) {
  const [only] = launches;
  return launches.length === 1 && only !== undefined
    ? { title: only.role, prompt: only.prompt }
    : {
        title: launches.map((launch) => launch.role).join(", "),
        prompt: launches.map((launch) => `${launch.role}\n${launch.prompt}`).join("\n\n"),
      };
}

// Keep a leading byte order mark: T3 stores launch text with it.
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const messages = (bytes: Uint8Array, field: number) =>
  protoFields(bytes).flatMap(([number, value]) => (number === field ? [value] : []));
const message = (bytes: Uint8Array | undefined, field: number) =>
  bytes === undefined ? undefined : messages(bytes, field)[0];
const text = (bytes: Uint8Array | undefined, field: number) => {
  const value = message(bytes, field);
  return value === undefined ? undefined : textDecoder.decode(value);
};

interface InvokeRecord {
  readonly toolCallId: string | undefined;
  readonly launches: ReadonlyArray<AntigravityChildLaunch>;
  readonly children: ReadonlyArray<{
    readonly conversationId: string;
    readonly logUri?: string | undefined;
  }>;
}

const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/;

/** Undefined for steps this reader cannot decode, so they never count as proof. */
const safely =
  <A>(decode: (payload: Uint8Array) => A) =>
  (payload: Uint8Array): A | undefined => {
    try {
      return decode(payload);
    } catch {
      return undefined;
    }
  };

const decodeInvokeRecord = safely((payload): InvokeRecord | undefined => {
  const invoke = message(payload, STEP_INVOKE_SUBAGENT);
  if (invoke === undefined) return undefined;
  const children = messages(invoke, INVOKE_RESULTS).map((result) => ({
    conversationId: text(result, 1) ?? "",
    logUri: text(result, 2) ?? "",
  }));
  if (!children.every((child) => NATIVE_ID.test(child.conversationId))) return undefined;
  return {
    toolCallId: text(message(message(payload, STEP_METADATA), METADATA_TOOL_CALL), 1),
    launches: messages(invoke, INVOKE_SPECS).map((spec) => ({
      role: text(spec, 2) ?? "",
      prompt: text(spec, 3) ?? "",
    })),
    children,
  };
});

/** What a protobuf `PLANNER_RESPONSE` step payload answered; `undefined` if unreadable. */
export const antigravityPlannerStepReply = safely((payload) => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined) return undefined;
  return {
    hasToolCalls: messages(planner, PLANNER_TOOL_CALLS).length > 0,
    // Every turn end reads this; bytes stop at the first word instead of decoding a long reply.
    blank:
      message(planner, PLANNER_REPLY_TEXT)?.every(
        (byte) => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d),
      ) === true,
  };
});

const plannerInvokeCallIds = safely((payload): ReadonlyArray<string> => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined) return [];
  return messages(planner, PLANNER_TOOL_CALLS).flatMap((call) => {
    const id = text(call, 1);
    return text(call, 2) === "invoke_subagent" && id !== undefined ? [id] : [];
  });
});

const payloadOf = (row: unknown) =>
  row !== null &&
  typeof row === "object" &&
  "step_payload" in row &&
  row.step_payload instanceof Uint8Array
    ? row.step_payload
    : undefined;

interface BatchLaunch {
  readonly title: string | null;
  readonly prompt: string;
}

const plannerCallIdsAt = (database: NodeSqlite.DatabaseSync, plannerIdx: number) => {
  const planner = payloadOf(
    database
      .prepare(
        "SELECT step_payload FROM steps WHERE idx = ? AND step_format = 0 AND length(step_payload) <= ?",
      )
      .get(plannerIdx, MAX_STEP_BYTES),
  );
  return planner === undefined ? undefined : plannerInvokeCallIds(planner);
};

/**
 * Auto-approved calls carry `<sessionId>:<plannerStep>`; the record with that planner call's id
 * is the proof. Permission prompts carry a random id, so the launch text must match one record
 * no auto-approved sibling claims, and no sibling may share the text.
 */
function findInvokeRecord(
  database: NodeSqlite.DatabaseSync,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
): InvokeRecord | undefined {
  const plannerIdxOf = (nativeTaskId: string) => {
    const stepId = /^(.+):(\d+)$/.exec(nativeTaskId);
    return stepId === null ? undefined : stepId[1] === input.rootSessionId ? Number(stepId[2]) : -1;
  };
  const plannerIdx = plannerIdxOf(input.nativeTaskId);
  if (plannerIdx !== undefined) {
    if (plannerIdx < 0) return undefined;
    const callIds = plannerCallIdsAt(database, plannerIdx) ?? [];
    const [callId] = callIds;
    if (callIds.length !== 1) return undefined;
    // The record follows the planner step that issued the call.
    let rows = 0;
    let bytes = 0;
    for (const row of database
      .prepare(
        // SQLite returns only in-bound payloads, so an oversized row never reaches this process.
        "SELECT length(step_payload) AS size, CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload FROM steps WHERE step_type = ? AND step_format = 0 AND idx > ? ORDER BY idx",
      )
      .iterate(MAX_STEP_BYTES, INVOKE_SUBAGENT_STEP_TYPE, plannerIdx)) {
      const size = row !== null && typeof row === "object" && "size" in row ? Number(row.size) : 0;
      rows += 1;
      bytes += size;
      if (rows > MAX_INVOKE_ROWS || size > MAX_STEP_BYTES || bytes > MAX_SCAN_BYTES)
        return undefined;
      const payload = payloadOf(row);
      const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
      if (record !== undefined && record.toolCallId === callId) return complete(record);
    }
    return undefined;
  }
  const totals = database
    .prepare(
      "SELECT count(*) AS rows, coalesce(sum(length(step_payload)), 0) AS bytes, coalesce(max(length(step_payload)), 0) AS largest, sum(step_format != 0) AS other FROM steps WHERE step_type = ?",
    )
    .get(INVOKE_SUBAGENT_STEP_TYPE);
  const total = (key: string) =>
    totals !== undefined && key in totals ? Number(totals[key as keyof typeof totals] ?? 0) : 0;
  const sameText = (launch: BatchLaunch) =>
    launch.title === input.launch.title && launch.prompt === input.launch.prompt;
  if (
    input.siblings.some(sameText) ||
    total("rows") > MAX_INVOKE_ROWS ||
    total("bytes") > MAX_SCAN_BYTES ||
    total("largest") > MAX_STEP_BYTES ||
    total("other") > 0
  ) {
    return undefined;
  }
  const claimed = new Set<string>();
  for (const sibling of input.siblings) {
    const idx = plannerIdxOf(sibling.nativeTaskId);
    // A sibling whose launch text is missing, or cut under the same roles, or whose planner step
    // is unreadable, cannot be ruled out.
    if (idx === undefined) {
      if (
        sibling.title === ANTIGRAVITY_SUBAGENT_BATCH_TITLE ||
        (sibling.title !== null && isCutAntigravityToolText(sibling.title)) ||
        (isCutAntigravityToolText(sibling.prompt) &&
          (sibling.title === null || sibling.title === input.launch.title))
      )
        return undefined;
      continue;
    }
    if (idx < 0) continue;
    const callIds = plannerCallIdsAt(database, idx);
    if (callIds === undefined || callIds.length === 0) return undefined;
    for (const callId of callIds) claimed.add(callId);
  }
  const matches: Array<InvokeRecord> = [];
  for (const row of database
    .prepare("SELECT step_payload FROM steps WHERE step_type = ? ORDER BY idx")
    .iterate(INVOKE_SUBAGENT_STEP_TYPE)) {
    const payload = payloadOf(row);
    const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
    // An unreadable record could be an identical launch, so uniqueness is unproven.
    if (record === undefined) return undefined;
    if (record.toolCallId !== undefined && claimed.has(record.toolCallId)) continue;
    // T3 stored the launch from the bounded tool payload, so bound the record the same way.
    const described = describeAntigravitySubagentLaunches(
      record.launches.map((launch) => ({
        role: boundAntigravityToolText(launch.role),
        prompt: boundAntigravityToolText(launch.prompt),
      })),
    );
    if (sameText(described)) {
      matches.push(record);
    }
  }
  const [match] = matches;
  return matches.length === 1 && match !== undefined ? complete(match) : undefined;
}

const complete = (record: InvokeRecord) =>
  record.launches.length === record.children.length && record.children.length <= MAX_CHILDREN
    ? record
    : undefined;

const TranscriptLine = Schema.Struct({
  step_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  source: Schema.optional(Schema.String),
  type: Schema.String,
  status: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  thinking: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  tool_calls: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Unknown) })),
  ),
  truncated_fields: Schema.optional(Schema.Array(Schema.String)),
});
type TranscriptStep = typeof TranscriptLine.Type;
const decodeTranscriptLine = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptLine));

const REASONING_TEXT_CAP = 16_000;
const ASSISTANT_TEXT_CAP = 32_000;
const TOOL_OUTPUT_CAP = 8_000;

const READ_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
]);
const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const EXECUTE_TOOL_NAMES = new Set(["run_command", "bash", "shell"]);
const FILE_SEARCH_TOOL_NAMES = new Set(["grep_search", "find_by_name", "glob", "ripgrep"]);
const WEB_SEARCH_TOOL_NAMES = new Set(["search_web", "web_search"]);
const WEB_FETCH_TOOL_NAMES = new Set(["read_url_content", "fetch_url"]);

const NON_TOOL_RESULT_STEP_TYPES = new Set([
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "USER_INPUT",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

function parseTranscriptTimestamp(value: string | undefined): DateTime.Utc | undefined {
  return value === undefined ? undefined : Option.getOrUndefined(DateTime.make(value));
}

function stringField(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function rawStringField(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

// Linear scan: transcript content is untrusted and can be hundreds of KiB, so no backtracking regex.
function deliveredSystemMessageBody(content: string): string | undefined {
  const openTag = "<SYSTEM_MESSAGE>";
  for (
    let open = content.indexOf(openTag);
    open !== -1;
    open = content.indexOf(openTag, open + 1)
  ) {
    let start = open + openTag.length;
    let sawNewline = false;
    while (start < content.length && /\s/u.test(content[start]!)) {
      if (content[start] === "\n") sawNewline = true;
      start += 1;
    }
    if (!sawNewline || !content.startsWith("[Message]", start)) continue;
    const close = content.indexOf("</SYSTEM_MESSAGE>", start);
    return content.slice(start, close === -1 ? undefined : close).trim();
  }
  return undefined;
}

/** Extracts the delivered body from an inter-agent `<SYSTEM_MESSAGE>[Message] ... content=...</SYSTEM_MESSAGE>`. */
function extractDeliveredSystemMessage(content: string | undefined): string | undefined {
  if (content === undefined) return undefined;
  const inner =
    deliveredSystemMessageBody(content) ??
    (content.trimStart().startsWith("[Message]") ? content.trim() : undefined);
  if (inner === undefined) return undefined;
  const contentMarker = " content=";
  const contentIndex = inner.indexOf(contentMarker);
  if (contentIndex === -1) return undefined;
  const text = inner.slice(contentIndex + contentMarker.length).trim();
  return text.length > 0 ? text : undefined;
}

/** Strips Antigravity's repeated `Created At:` / `Completed At:` header lines from `GENERIC` outputs. */
function cleanToolResultContent(content: string | undefined): string | undefined {
  if (content === undefined) return undefined;
  const lines = content.split(/\r?\n/u);
  let index = 0;
  while (index < lines.length && /^(?:Created At|Completed At):\s+/u.test(lines[index] ?? "")) {
    index += 1;
  }
  const cleaned = lines.slice(index).join("\n").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function transcriptStepToolStatus(
  resultStep: TranscriptStep | undefined,
  finalize: boolean,
): {
  readonly status: NonNullable<AcpToolCallState["status"]>;
  readonly projectedStatus?: "interrupted" | undefined;
} {
  if (resultStep === undefined) {
    return finalize
      ? { status: "failed", projectedStatus: "interrupted" }
      : { status: "inProgress" };
  }
  const normalized = resultStep.status?.trim().toUpperCase();
  if (
    normalized === "ERROR" ||
    normalized === "FAILED" ||
    normalized === "CANCELED" ||
    normalized === "CANCELLED"
  ) {
    return { status: "failed" };
  }
  if (normalized === "RUNNING" || normalized === "PENDING" || normalized === "IN_PROGRESS") {
    return finalize
      ? { status: "failed", projectedStatus: "interrupted" }
      : { status: "inProgress" };
  }
  return { status: "completed" };
}

function transcriptToolCallToAcpState(input: {
  readonly toolCallId: string;
  readonly call: NonNullable<TranscriptStep["tool_calls"]>[number];
  readonly resultStep: TranscriptStep | undefined;
  readonly finalize: boolean;
}): {
  readonly toolCall: AcpToolCallState;
  readonly projectedStatus?: "interrupted" | undefined;
} {
  const decodedArgs = toolArguments(input.call.args);
  const rawInput = Predicate.isObject(decodedArgs)
    ? (decodedArgs as Record<string, unknown>)
    : undefined;
  const { status, projectedStatus } = transcriptStepToolStatus(input.resultStep, input.finalize);
  const errorText = input.resultStep?.error?.trim();
  const contentText = cleanToolResultContent(input.resultStep?.content);
  const outputText =
    status === "failed" ? errorText || contentText : (contentText ?? (errorText || undefined));
  const boundedOutput =
    outputText === undefined ? undefined : boundAntigravityToolText(outputText, TOOL_OUTPUT_CAP);
  const sanitizedInput = sanitizeAntigravityToolPayload(rawInput ?? decodedArgs);
  const sanitizedInputRecord = Predicate.isObject(sanitizedInput)
    ? (sanitizedInput as Record<string, unknown>)
    : undefined;
  const toolSummary = stringField(rawInput, ["toolSummary"]);
  const name = input.call.name.trim();
  const lower = name.toLowerCase();

  if (READ_TOOL_NAMES.has(lower)) {
    const targetPath = stringField(rawInput, [
      "Path",
      "AbsolutePath",
      "File",
      "DirectoryPath",
      "path",
      "file_path",
      "filePath",
    ]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "read",
        status,
        ...(targetPath === undefined ? { title: toolSummary ?? name } : {}),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(targetPath === undefined ? {} : { locations: [{ path: targetPath }] }),
        },
      },
    };
  }

  if (EDIT_TOOL_NAMES.has(lower)) {
    const targetPath = stringField(rawInput, [
      "Path",
      "TargetFile",
      "AbsolutePath",
      "path",
      "file_path",
      "filePath",
    ]);
    const oldText = rawStringField(rawInput, ["Target", "TargetContent", "old_str", "oldText"]);
    const newText = rawStringField(rawInput, [
      "Replacement",
      "ReplacementContent",
      "Content",
      "CodeContent",
      "new_str",
      "newText",
    ]);
    const diffContent =
      targetPath !== undefined && newText !== undefined
        ? [
            {
              type: "diff",
              path: targetPath,
              ...(oldText === undefined
                ? {}
                : { oldText: boundAntigravityToolText(oldText, TOOL_OUTPUT_CAP) }),
              newText: boundAntigravityToolText(newText, TOOL_OUTPUT_CAP),
            },
          ]
        : undefined;
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "edit",
        status,
        ...(targetPath === undefined ? { title: toolSummary ?? name } : {}),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(targetPath === undefined ? {} : { locations: [{ path: targetPath }] }),
          ...(diffContent === undefined ? {} : { content: diffContent }),
        },
      },
    };
  }

  if (EXECUTE_TOOL_NAMES.has(lower)) {
    const command = stringField(rawInput, [
      "CommandLine",
      "command_line",
      "commandLine",
      "command",
    ]);
    const cwd = stringField(rawInput, [
      "Cwd",
      "WorkingDirectory",
      "working_dir",
      "workingDir",
      "cwd",
    ]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "execute",
        status,
        title: toolSummary ?? command ?? name,
        ...(command === undefined ? {} : { command }),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(command === undefined ? {} : { command }),
          ...(cwd === undefined ? {} : { cwd }),
        },
      },
    };
  }

  if (FILE_SEARCH_TOOL_NAMES.has(lower)) {
    const query = stringField(rawInput, ["Query", "Pattern", "query", "pattern"]);
    const searchPath = stringField(rawInput, [
      "SearchPath",
      "SearchDirectory",
      "DirectoryPath",
      "path",
      "Path",
    ]);
    const normalizedInput = {
      ...sanitizedInputRecord,
      ...(query === undefined ? {} : { query, pattern: query }),
      ...(searchPath === undefined ? {} : { path: searchPath }),
    };
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "search",
        status,
        ...(toolSummary === undefined ? {} : { title: toolSummary }),
        data: {
          rawInput: normalizedInput,
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(searchPath === undefined ? {} : { locations: [{ path: searchPath }] }),
        },
      },
    };
  }

  if (WEB_SEARCH_TOOL_NAMES.has(lower)) {
    const query = stringField(rawInput, ["query", "Query", "search_query", "q"]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "search",
        status,
        title: "Web search",
        data: {
          title: "Web search",
          rawInput: {
            ...sanitizedInputRecord,
            ...(query === undefined ? {} : { query }),
          },
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
        },
      },
    };
  }

  if (WEB_FETCH_TOOL_NAMES.has(lower)) {
    const url = stringField(rawInput, ["Url", "url", "URL"]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "fetch",
        status,
        title: toolSummary ?? name,
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(url === undefined ? {} : { locations: [{ path: url }] }),
        },
      },
    };
  }

  const title = name.startsWith("mcp_") ? `Run ${name}` : (toolSummary ?? name);
  return {
    projectedStatus,
    toolCall: {
      toolCallId: input.toolCallId,
      kind: "other",
      status,
      title,
      data: {
        ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
        ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
      },
    },
  };
}

const TRUNCATION_MARKER = /<truncated \d+ bytes>/;
const CUT_PROBE_LENGTH = 64;
// A byte cut can split a multibyte character, so the probes stay clear of the cut edge.
const CUT_EDGE_SLACK = 4;

/**
 * Whether a step whose long content the runtime cut in the middle is the envelope around
 * `launchPrompt`: the text on both sides of the cut marker must come from the prompt.
 */
function isCutLaunchEnvelope(step: TranscriptStep, launchPrompt: string): boolean {
  const content = step.content;
  if (content === undefined || step.truncated_fields?.includes("content") !== true) return false;
  const marker = TRUNCATION_MARKER.exec(content);
  if (marker === null) return false;
  const head = content.slice(0, marker.index).trimEnd().slice(0, -CUT_EDGE_SLACK);
  const tail = content
    .slice(marker.index + marker[0].length)
    .trimStart()
    .slice(CUT_EDGE_SLACK);
  const headProbe = head.slice(-CUT_PROBE_LENGTH);
  const tailProbe = tail.slice(0, CUT_PROBE_LENGTH);
  return (
    headProbe.length === CUT_PROBE_LENGTH &&
    tailProbe.length === CUT_PROBE_LENGTH &&
    launchPrompt.includes(headProbe) &&
    launchPrompt.includes(tailProbe)
  );
}

/**
 * Index of the last step of the runtime's opening system messages that end with the launch prompt
 * the view already shows, or -1. A swarm worker's prompt arrives after a board-wake notice, and the
 * runtime orders its task and brief differently from the launch text, so each part must appear.
 */
function openingEnvelopeEnd(steps: ReadonlyArray<TranscriptStep>, launchPrompt: string): number {
  if (steps[0]?.step_index !== 0) return -1;
  if (launchPrompt === "") return steps[0].type === "SYSTEM_MESSAGE" ? 0 : -1;
  const parts = launchPrompt
    .split("\n\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.type === "CHECKPOINT") continue;
    if (step.type !== "SYSTEM_MESSAGE") return -1;
    const content = step.content ?? "";
    if (parts.every((part) => content.includes(part)) || isCutLaunchEnvelope(step, launchPrompt))
      return index;
  }
  return -1;
}

/**
 * Projects an Antigravity child conversation's `transcript.jsonl` into standard ACP subagent
 * timeline entries (thinking, typed tool calls paired with their results, follow-up user messages,
 * assistant messages, and errors).
 */
export function transcriptToSubagentEntries(
  contents: string,
  options: {
    readonly prompt: string;
    readonly childPrefix?: string | undefined;
    readonly childLabel?: string | undefined;
    readonly finalize?: boolean | undefined;
    /** `contents` is a tail whose earlier steps were cut off. */
    readonly truncated?: boolean | undefined;
  },
): ReadonlyArray<AcpSubagentTranscriptEntry> {
  const steps = contents.split("\n").flatMap((line) => {
    const decoded = decodeTranscriptLine(line);
    return Option.isSome(decoded) ? [decoded.value] : [];
  });
  const prefix = options.childPrefix ?? "";
  const label = options.childLabel?.trim() || undefined;
  const finalize = options.finalize === true;
  const launchPrompt = options.prompt.trim();
  const entries: Array<AcpSubagentTranscriptEntry> = [];
  let headCutOff = options.truncated === true;
  const openingEnd = openingEnvelopeEnd(steps, launchPrompt);

  for (let index = openingEnd + 1; index < steps.length; index += 1) {
    const step = steps[index]!;
    const createdAt = parseTranscriptTimestamp(step.created_at);

    if (step.type === "CHECKPOINT") continue;

    // Results at the head of a tail belong to a planner step that was cut off, so a failed one
    // is that step's failed tool call and not an error of its own.
    if (headCutOff && !NON_TOOL_RESULT_STEP_TYPES.has(step.type)) continue;
    headCutOff = false;

    if (step.type === "SYSTEM_MESSAGE") {
      const delivered = extractDeliveredSystemMessage(step.content);
      if (delivered !== undefined) {
        entries.push({
          kind: "user_message",
          itemId: `${prefix}step:${step.step_index}:user`,
          text: capText(delivered, ASSISTANT_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "USER_INPUT") {
      const text = step.content?.trim();
      if (text) {
        entries.push({
          kind: "user_message",
          itemId: `${prefix}step:${step.step_index}:user`,
          text: capText(text, ASSISTANT_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "ERROR_MESSAGE") {
      const message = (step.error ?? step.content ?? "").trim();
      if (message) {
        entries.push({
          kind: "error",
          itemId: `${prefix}step:${step.step_index}:error`,
          message: capText(message, STEP_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      const thinking = step.thinking?.trim();
      if (thinking) {
        const stepStatus = step.status?.trim().toUpperCase();
        const running =
          !finalize &&
          (stepStatus === "RUNNING" || stepStatus === "PENDING" || stepStatus === "IN_PROGRESS");
        entries.push({
          kind: "reasoning",
          itemId: `${prefix}step:${step.step_index}:thinking`,
          title: label ? `${label} · Thinking` : "Thinking",
          text: capText(thinking, REASONING_TEXT_CAP),
          status: running ? "running" : "completed",
          createdAt,
        });
      }

      const content = step.content?.trim();
      if (content) {
        const capped = capText(content, ASSISTANT_TEXT_CAP);
        entries.push({
          kind: "assistant_message",
          itemId: `${prefix}step:${step.step_index}:assistant`,
          text: label ? `**${label}**\n\n${capped}` : capped,
          createdAt,
        });
      }

      const calls = step.tool_calls ?? [];
      if (calls.length > 0) {
        // Pair each tool call 1-to-1 with the following tool-result steps until the next turn boundary.
        const resultSteps: Array<TranscriptStep> = [];
        let cursor = index + 1;
        while (cursor < steps.length && resultSteps.length < calls.length) {
          const candidate = steps[cursor]!;
          if (candidate.type === "CHECKPOINT") {
            cursor += 1;
            continue;
          }
          if (NON_TOOL_RESULT_STEP_TYPES.has(candidate.type)) break;
          resultSteps.push(candidate);
          cursor += 1;
        }
        index = cursor - 1;

        for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
          const call = calls[callIndex]!;
          const resultStep = resultSteps[callIndex];
          const itemId = `${prefix}step:${step.step_index}:tool:${callIndex}`;
          const { toolCall, projectedStatus } = transcriptToolCallToAcpState({
            toolCallId: itemId,
            call,
            resultStep,
            finalize,
          });
          entries.push({
            kind: "tool",
            itemId,
            toolCall,
            ...(projectedStatus === undefined ? {} : { projectedStatus }),
            createdAt: parseTranscriptTimestamp(resultStep?.created_at) ?? createdAt,
          });
        }
      }
      continue;
    }

    // Any standalone error step outside a planner response still surfaces visibly.
    if (step.status?.trim().toUpperCase() === "ERROR") {
      const message = (step.error ?? cleanToolResultContent(step.content) ?? "").trim();
      if (message) {
        entries.push({
          kind: "error",
          itemId: `${prefix}step:${step.step_index}:error`,
          message: capText(message, STEP_TEXT_CAP),
          createdAt,
        });
      }
    }
  }

  return entries;
}

// The runtime records each tool argument value as JSON text.
const decodeArgument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const toolArguments = (args: unknown) =>
  Predicate.isObject(args)
    ? Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          typeof value === "string" ? Option.getOrElse(decodeArgument(value), () => value) : value,
        ]),
      )
    : (args ?? {});

const capText = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit)}…`;

/** Skips the runtime's opening envelope around the launch prompt the view already shows. */
function transcriptSteps(
  contents: string,
  prompt: string,
): ReadonlyArray<OrchestrationV2NativeChildStep> {
  const launchPrompt = prompt.trim();
  return contents.split("\n").flatMap((line) =>
    Option.match(decodeTranscriptLine(line), {
      onNone: () => [],
      onSome: (step) =>
        step.step_index === 0 &&
        step.type === "SYSTEM_MESSAGE" &&
        launchPrompt !== "" &&
        (step.content?.includes(launchPrompt) === true || isCutLaunchEnvelope(step, launchPrompt))
          ? []
          : [
              {
                index: step.step_index,
                type: step.type,
                status: step.status ?? null,
                text:
                  step.content !== undefined || step.error !== undefined
                    ? capText(step.content ?? step.error ?? "", STEP_TEXT_CAP)
                    : null,
                toolCalls: (step.tool_calls ?? []).map((call) => ({
                  name: call.name,
                  input: capText(JSON.stringify(toolArguments(call.args)), TOOL_INPUT_CAP),
                })),
              },
            ],
    }),
  );
}

/** Reads the tail of the transcript at the named child's own unlinked profile path. */
async function readChildTranscriptRaw(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  byteCap: number,
) {
  const expected = (
    await antigravityManagedPath(
      profileRoot,
      [
        "antigravity-acp",
        "brain",
        child.conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ],
      "file",
    )
  )?.path;
  if (expected === undefined) return undefined;
  if (child.logUri !== undefined) {
    let named: string;
    try {
      named = NodeURL.fileURLToPath(child.logUri);
    } catch {
      return undefined;
    }
    if ((await NodeFSP.realpath(named).catch(() => undefined)) !== expected) return undefined;
  }
  const handle = await NodeFSP.open(
    expected,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const tailStart = Math.max(0, stat.size - byteCap);
    // One extra byte tells whether the retained tail starts on a line boundary.
    const readStart = Math.max(0, tailStart - 1);
    const buffer = Buffer.alloc(stat.size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const bytes = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) return { contents: "", truncated: true };
      lineStart = newline + 1;
    }
    const contents = bytes.toString("utf8", lineStart);
    return { contents, truncated: tailStart > 0 };
  } finally {
    await handle.close();
  }
}

async function readChildTranscript(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  prompt: string,
  byteCap: number,
) {
  const raw = await readChildTranscriptRaw(profileRoot, child, byteCap);
  if (raw === undefined) return undefined;
  return {
    steps: raw.contents.length === 0 ? [] : transcriptSteps(raw.contents, prompt),
    truncated: raw.truncated,
  };
}

class AntigravityChildWorkReadError extends Schema.TaggedError<AntigravityChildWorkReadError>()(
  "AntigravityChildWorkReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read Antigravity subagent records.";
  }
}

type DetachedInvokeLookup = (
  profileRoot: string,
  rootSessionId: string,
  nativeTaskId: string,
) => Promise<InvokeRecord | undefined>;

async function resolveAntigravityInvokeRecord(
  profileRoot: string,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
    readonly detachedLookup?: DetachedInvokeLookup | undefined;
  },
): Promise<InvokeRecord | undefined> {
  const detached = await (input.detachedLookup ?? findDetachedInvokeRecord)(
    profileRoot,
    input.rootSessionId,
    input.nativeTaskId,
  );
  if (detached !== undefined) return detached;
  if (input.childSessionId != null && NATIVE_ID.test(input.childSessionId)) {
    return {
      toolCallId: input.nativeTaskId,
      launches: [{ role: input.launch.title ?? "", prompt: input.launch.prompt }],
      children: [{ conversationId: input.childSessionId }],
    };
  }
  const databasePath = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${input.rootSessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return undefined;
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    return findInvokeRecord(database, input);
  } finally {
    database.close();
  }
}

const BACKGROUND_TASK_ID = /^(?:([A-Za-z0-9-]{1,64})\/)?task-(\d{1,9})$/;
const PLANNER_RESPONSE_STEP_TYPE = 15;
const SYSTEM_MESSAGE_STEP_TYPE = 101;
const DONE_STEP_STATUS = 3;
const CANCELED_STEP_STATUS = 6;
const ERROR_STEP_STATUS = 7;
const MAX_TOOL_CALL_ID_BYTES = 256;
const MAX_COMMAND_SCAN_ROWS = 512;
const MAX_COMMAND_SCAN_WINDOW = 2_048;
const MAX_TERMINAL_SCAN_SLICES = 32;
const MAX_TERMINAL_SCAN_SLICE_BYTES = 4 * 1024 * 1024;
const MAX_REMEMBERED_COMMAND_STEPS = 256;
const UNAVAILABLE_COMMAND_PROGRESS: AcpCommandProgress = { status: "unavailable" };
const ENDED_COMMAND_PROGRESS: AcpCommandProgress = { status: "ended" };
const rememberedCommandSteps = new Map<string, number>();

interface CommandTerminalScanCursor {
  readonly toolCallId: string;
  systemCheckedIdx: number;
  toolCheckedIdx: number;
  readonly pendingManageTaskIdxs: Set<number>;
  terminal: boolean;
}

const rememberedTerminalScans = new Map<string, CommandTerminalScanCursor>();

function rememberCommandStep(cacheKey: string, stepIdx: number) {
  rememberedCommandSteps.delete(cacheKey);
  rememberedCommandSteps.set(cacheKey, stepIdx);
  if (rememberedCommandSteps.size > MAX_REMEMBERED_COMMAND_STEPS) {
    const [oldest] = rememberedCommandSteps.keys();
    if (oldest !== undefined) rememberedCommandSteps.delete(oldest);
  }
}

function rememberTerminalScan(scanKey: string, cursor: CommandTerminalScanCursor) {
  rememberedTerminalScans.delete(scanKey);
  rememberedTerminalScans.set(scanKey, cursor);
  if (rememberedTerminalScans.size > MAX_REMEMBERED_COMMAND_STEPS) {
    const [oldest] = rememberedTerminalScans.keys();
    if (oldest !== undefined) rememberedTerminalScans.delete(oldest);
  }
}

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const blobOf = (row: unknown, column: string) =>
  row !== null && typeof row === "object" && column in row
    ? (() => {
        const value = (row as Record<string, unknown>)[column];
        return value instanceof Uint8Array ? value : undefined;
      })()
    : undefined;

const rowStatus = (row: unknown) =>
  row !== null && typeof row === "object" && "status" in row && typeof row.status === "number"
    ? row.status
    : null;

const metadataToolCallId = safely((metadata) => text(message(metadata, METADATA_TOOL_CALL), 1));
const metadataToolCallName = safely((metadata) => text(message(metadata, METADATA_TOOL_CALL), 2));
const stepToolCallId = safely((payload) =>
  text(message(message(payload, STEP_METADATA), METADATA_TOOL_CALL), 1),
);
const stepToolCallName = safely((payload) =>
  text(message(message(payload, STEP_METADATA), METADATA_TOOL_CALL), 2),
);
const stepSystemMessageText = safely((payload) =>
  text(message(payload, STEP_SYSTEM_MESSAGE), SYSTEM_MESSAGE_TEXT),
);
const stepGenericToolResultText = safely((payload) =>
  text(
    message(message(payload, STEP_GENERIC_TOOL_CALL), GENERIC_TOOL_RESULT),
    GENERIC_TOOL_RESULT_TEXT,
  ),
);

function rowToolCallId(row: unknown): string | undefined {
  const meta = blobOf(row, "metadata");
  if (meta !== undefined) return metadataToolCallId(meta);
  const payload = blobOf(row, "step_payload");
  return payload === undefined ? undefined : stepToolCallId(payload);
}

function rowToolCallName(row: unknown): string | undefined {
  const meta = blobOf(row, "metadata");
  if (meta !== undefined) return metadataToolCallName(meta);
  const payload = blobOf(row, "step_payload");
  return payload === undefined ? undefined : stepToolCallName(payload);
}

function findCommandStep(
  database: NodeSqlite.DatabaseSync,
  cacheKey: string,
  toolCallId: string,
):
  | {
      readonly idx: number;
      readonly status: number | null;
      readonly hasFormat: boolean;
      readonly hasStatus: boolean;
      readonly hasMetadata: boolean;
    }
  | undefined {
  const columns = new Set(
    database
      .prepare("SELECT name FROM pragma_table_info('steps')")
      .all()
      .flatMap((column) =>
        column !== null &&
        typeof column === "object" &&
        "name" in column &&
        typeof column.name === "string"
          ? [column.name]
          : [],
      ),
  );
  if (!columns.has("idx") || !columns.has("step_type") || !columns.has("step_payload")) {
    return undefined;
  }
  const hasStatus = columns.has("status");
  const hasFormat = columns.has("step_format");
  const hasMetadata = columns.has("metadata");
  const formatFilter = hasFormat ? "AND step_format = 0" : "";
  const selectColumns = `idx, ${hasStatus ? "status" : "NULL"} AS status,
    ${hasMetadata ? "CASE WHEN length(metadata) <= ? THEN metadata END" : "NULL"} AS metadata,
    CASE WHEN ${hasMetadata ? "metadata IS NULL AND " : ""}length(step_payload) <= ? THEN step_payload END AS step_payload`;
  const sizeParams = hasMetadata ? [MAX_STEP_BYTES, MAX_STEP_BYTES] : [MAX_STEP_BYTES];

  // Fast path: direct primary-key read once this call id's step index is known.
  const cachedIdx = rememberedCommandSteps.get(cacheKey);
  if (cachedIdx !== undefined) {
    const row = database
      .prepare(`SELECT ${selectColumns} FROM steps WHERE idx = ? ${formatFilter}`)
      .get(...sizeParams, cachedIdx);
    if (row !== undefined && rowToolCallId(row) === toolCallId) {
      rememberCommandStep(cacheKey, cachedIdx);
      return { idx: cachedIdx, status: rowStatus(row), hasFormat, hasStatus, hasMetadata };
    }
    rememberedCommandSteps.delete(cacheKey);
  }

  // Bounded reverse walk preferring compact `metadata` blobs over full `step_payload`s.
  const maxRow = database.prepare("SELECT max(idx) AS maxIdx FROM steps").get();
  const maxIdx =
    maxRow !== undefined && typeof maxRow.maxIdx === "number" ? maxRow.maxIdx : undefined;
  if (maxIdx === undefined) return undefined;
  const minIdx = maxIdx - MAX_COMMAND_SCAN_WINDOW;
  let rows = 0;
  let bytes = 0;
  const statement = database.prepare(
    `SELECT ${selectColumns}
     FROM steps
     WHERE idx >= ? AND step_type NOT IN (?, ?) ${formatFilter}
     ORDER BY idx DESC`,
  );
  for (const row of statement.iterate(
    ...sizeParams,
    minIdx,
    PLANNER_RESPONSE_STEP_TYPE,
    SYSTEM_MESSAGE_STEP_TYPE,
  )) {
    rows += 1;
    if (rows > MAX_COMMAND_SCAN_ROWS) return undefined;
    const meta = blobOf(row, "metadata");
    const payload = meta === undefined ? blobOf(row, "step_payload") : undefined;
    bytes += (meta?.byteLength ?? 0) + (payload?.byteLength ?? 0);
    if (bytes > MAX_SCAN_BYTES) return undefined;
    if (row === null || typeof row !== "object") continue;
    const idx = "idx" in row && typeof row.idx === "number" ? row.idx : undefined;
    if (idx === undefined) continue;
    const id =
      meta !== undefined
        ? metadataToolCallId(meta)
        : payload === undefined
          ? undefined
          : stepToolCallId(payload);
    if (id !== toolCallId) continue;
    rememberCommandStep(cacheKey, idx);
    return { idx, status: rowStatus(row), hasFormat, hasStatus, hasMetadata };
  }
  return undefined;
}

async function checkTerminalBackgroundTaskStep(
  database: NodeSqlite.DatabaseSync,
  sessionId: string,
  scanKey: string,
  toolCallId: string,
  step: {
    readonly idx: number;
    readonly hasFormat: boolean;
    readonly hasStatus: boolean;
    readonly hasMetadata: boolean;
  },
  signal: AbortSignal,
): Promise<"live" | "terminal" | "unknown"> {
  const maxRow = database.prepare("SELECT max(idx) AS maxIdx FROM steps").get();
  const maxIdx = typeof maxRow?.maxIdx === "number" ? maxRow.maxIdx : step.idx;
  let cursor = rememberedTerminalScans.get(scanKey);
  if (
    cursor === undefined ||
    cursor.toolCallId !== toolCallId ||
    maxIdx < cursor.systemCheckedIdx ||
    maxIdx < cursor.toolCheckedIdx
  ) {
    cursor = {
      toolCallId,
      systemCheckedIdx: step.idx,
      toolCheckedIdx: step.idx,
      pendingManageTaskIdxs: new Set(),
      terminal: false,
    };
  }
  rememberTerminalScan(scanKey, cursor);
  if (cursor.terminal) return "terminal";

  const taskId = `${sessionId}/task-${step.idx}`;
  const formatFilter = step.hasFormat ? "AND step_format = 0" : "";
  const fetchPayload = database.prepare(
    `SELECT CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload
     FROM steps WHERE idx = ? ${formatFilter}`,
  );
  const fetchPendingManageTask = database.prepare(
    `SELECT ${step.hasStatus ? "status" : "NULL"} AS status,
       CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload
     FROM steps WHERE idx = ? ${formatFilter}`,
  );

  // 0. Re-check any `manage_task` step that was still running when an earlier sample saw it.
  for (const pendingIdx of cursor.pendingManageTaskIdxs) {
    const row = fetchPendingManageTask.get(MAX_STEP_BYTES, pendingIdx);
    if (row === undefined) {
      cursor.pendingManageTaskIdxs.delete(pendingIdx);
      continue;
    }
    const status = rowStatus(row);
    if (status === CANCELED_STEP_STATUS || status === ERROR_STEP_STATUS) {
      cursor.pendingManageTaskIdxs.delete(pendingIdx);
      continue;
    }
    if (status !== null && status !== DONE_STEP_STATUS) continue;
    const payload = payloadOf(row);
    if (payload === undefined) return "unknown";
    cursor.pendingManageTaskIdxs.delete(pendingIdx);
    const resultText = stepGenericToolResultText(payload);
    if (resultText !== undefined && BACKGROUND_TASK_CANCELLED.exec(resultText)?.[1] === taskId) {
      cursor.terminal = true;
      return "terminal";
    }
  }

  // 1. Incrementally scan `SYSTEM_MESSAGE` notices in event-loop-friendly ascending slices.
  const nextSystemRows = database.prepare(
    `SELECT idx, length(step_payload) AS size,
       CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload
     FROM steps
     WHERE idx > ? AND step_type = ? ${formatFilter}
     ORDER BY idx ASC
     LIMIT ?`,
  );
  for (let slice = 0; slice < MAX_TERMINAL_SCAN_SLICES; slice += 1) {
    if (signal.aborted) return "unknown";
    if (slice > 0) {
      await yieldToEventLoop();
      if (cursor.terminal) return "terminal";
      if (signal.aborted) return "unknown";
    }
    let rows = 0;
    let sliceBytes = 0;
    let hitByteBound = false;
    for (const row of nextSystemRows.iterate(
      MAX_STEP_BYTES,
      cursor.systemCheckedIdx,
      SYSTEM_MESSAGE_STEP_TYPE,
      MAX_COMMAND_SCAN_ROWS,
    )) {
      const idx =
        row !== null && typeof row === "object" && "idx" in row && typeof row.idx === "number"
          ? row.idx
          : undefined;
      const size = row !== null && typeof row === "object" && "size" in row ? Number(row.size) : 0;
      if (idx === undefined || size > MAX_STEP_BYTES) return "unknown";
      if (rows > 0 && sliceBytes + size > MAX_TERMINAL_SCAN_SLICE_BYTES) {
        hitByteBound = true;
        break;
      }
      rows += 1;
      sliceBytes += size;
      const payload = payloadOf(row);
      const content = payload === undefined ? undefined : stepSystemMessageText(payload);
      if (
        content !== undefined &&
        systemNoticeBackgroundTask(content, BACKGROUND_TASK_TERMINAL) === taskId
      ) {
        cursor.terminal = true;
        return "terminal";
      }
      cursor.systemCheckedIdx = Math.max(cursor.systemCheckedIdx, idx);
    }
    if (!hitByteBound && rows < MAX_COMMAND_SCAN_ROWS) break;
    if (slice === MAX_TERMINAL_SCAN_SLICES - 1) return "unknown";
  }

  // 2. Incrementally scan generic tool steps for paired `manage_task` cancel results.
  const selectCancelColumns = `idx, ${step.hasStatus ? "status" : "NULL"} AS status,
    ${step.hasMetadata ? "CASE WHEN length(metadata) <= ? THEN metadata END" : "NULL"} AS metadata,
    CASE WHEN ${step.hasMetadata ? "metadata IS NULL AND " : ""}length(step_payload) <= ? THEN step_payload END AS step_payload`;
  const cancelSizeParams = step.hasMetadata ? [MAX_STEP_BYTES, MAX_STEP_BYTES] : [MAX_STEP_BYTES];
  const nextToolRows = database.prepare(
    `SELECT ${selectCancelColumns}
     FROM steps
     WHERE idx > ? AND step_type = ? ${formatFilter}
     ORDER BY idx ASC
     LIMIT ?`,
  );
  for (let slice = 0; slice < MAX_TERMINAL_SCAN_SLICES; slice += 1) {
    if (signal.aborted) return "unknown";
    if (slice > 0) {
      await yieldToEventLoop();
      if (cursor.terminal) return "terminal";
      if (signal.aborted) return "unknown";
    }
    let rows = 0;
    let sliceBytes = 0;
    let hitByteBound = false;
    for (const row of nextToolRows.iterate(
      ...cancelSizeParams,
      cursor.toolCheckedIdx,
      GENERIC_TOOL_STEP_TYPE,
      MAX_COMMAND_SCAN_ROWS,
    )) {
      const idx =
        row !== null && typeof row === "object" && "idx" in row && typeof row.idx === "number"
          ? row.idx
          : undefined;
      if (idx === undefined) return "unknown";
      const meta = blobOf(row, "metadata");
      const inlinePayload = meta === undefined ? blobOf(row, "step_payload") : undefined;
      const rowBytes = (meta?.byteLength ?? 0) + (inlinePayload?.byteLength ?? 0);
      if (rows > 0 && sliceBytes + rowBytes > MAX_TERMINAL_SCAN_SLICE_BYTES) {
        hitByteBound = true;
        break;
      }
      rows += 1;
      sliceBytes += rowBytes;
      if (rowToolCallName(row) === "manage_task") {
        const status = rowStatus(row);
        if (status === CANCELED_STEP_STATUS || status === ERROR_STEP_STATUS) {
          cursor.toolCheckedIdx = Math.max(cursor.toolCheckedIdx, idx);
          continue;
        }
        if (status !== null && status !== DONE_STEP_STATUS) {
          cursor.pendingManageTaskIdxs.add(idx);
          cursor.toolCheckedIdx = Math.max(cursor.toolCheckedIdx, idx);
          continue;
        }
        const payload = inlinePayload ?? payloadOf(fetchPayload.get(MAX_STEP_BYTES, idx));
        if (payload === undefined) return "unknown";
        if (inlinePayload === undefined) sliceBytes += payload.byteLength;
        const resultText = stepGenericToolResultText(payload);
        if (
          resultText !== undefined &&
          BACKGROUND_TASK_CANCELLED.exec(resultText)?.[1] === taskId
        ) {
          cursor.terminal = true;
          return "terminal";
        }
      }
      cursor.toolCheckedIdx = Math.max(cursor.toolCheckedIdx, idx);
    }
    if (!hitByteBound && rows < MAX_COMMAND_SCAN_ROWS) break;
    if (slice === MAX_TERMINAL_SCAN_SLICES - 1) return "unknown";
  }

  return cursor.terminal ? "terminal" : "live";
}

/** agy names a background task after the session step that started it; that step has the call id. */
export const readAntigravityBackgroundTaskToolCallId = Effect.fn(
  "readAntigravityBackgroundTaskToolCallId",
)(function* (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly taskId: string;
}) {
  const parsed = BACKGROUND_TASK_ID.exec(input.taskId);
  if (parsed === null || !NATIVE_ID.test(input.sessionId)) return undefined;
  if (parsed[1] !== undefined && parsed[1] !== input.sessionId) return undefined;
  const read = async () => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return undefined;
    const file = await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${input.sessionId}.db`],
      "file",
    );
    if (file === undefined) return undefined;
    const stepIdx = Number(parsed[2]);
    const database = new NodeSqlite.DatabaseSync(file.path, { readOnly: true });
    try {
      const payload = payloadOf(
        database
          .prepare(
            "SELECT step_payload FROM steps WHERE idx = ? AND step_format = 0 AND length(step_payload) <= ?",
          )
          .get(stepIdx, MAX_STEP_BYTES),
      );
      const toolCallId = payload === undefined ? undefined : stepToolCallId(payload);
      if (toolCallId !== undefined) {
        rememberCommandStep(`${file.path}\0${toolCallId}`, stepIdx);
      }
      return toolCallId;
    } finally {
      database.close();
    }
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => undefined));
});

/**
 * Progress state for a backgrounded `run_command` whose stdout/stderr streams only to agy's task
 * log file (`task-<stepIdx>.log`) and not over ACP. Distinguishes a live command with no output
 * yet (`token: null`) from ended commands and unreadable/unavailable state so silent commands
 * still expire on schedule.
 */
export const readAntigravityBackgroundCommandProgress = Effect.fn(
  "readAntigravityBackgroundCommandProgress",
)(function* (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly toolCallId: string;
}): Effect.fn.Return<AcpCommandProgress> {
  if (
    !NATIVE_ID.test(input.sessionId) ||
    input.toolCallId.length === 0 ||
    input.toolCallId.length > MAX_TOOL_CALL_ID_BYTES
  ) {
    return UNAVAILABLE_COMMAND_PROGRESS;
  }
  const read = async (signal: AbortSignal): Promise<AcpCommandProgress> => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined || signal.aborted) return UNAVAILABLE_COMMAND_PROGRESS;
    const file = await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${input.sessionId}.db`],
      "file",
    );
    if (file === undefined || signal.aborted) return UNAVAILABLE_COMMAND_PROGRESS;
    let stepIdx: number | undefined;
    const database = new NodeSqlite.DatabaseSync(file.path, { readOnly: true });
    try {
      database.exec("PRAGMA busy_timeout = 100");
      const step = findCommandStep(database, `${file.path}\0${input.toolCallId}`, input.toolCallId);
      if (step === undefined) return UNAVAILABLE_COMMAND_PROGRESS;
      if (
        step.status === DONE_STEP_STATUS ||
        step.status === CANCELED_STEP_STATUS ||
        step.status === ERROR_STEP_STATUS
      ) {
        return ENDED_COMMAND_PROGRESS;
      }
      const state = await checkTerminalBackgroundTaskStep(
        database,
        input.sessionId,
        `${file.path}\0${step.idx}`,
        input.toolCallId,
        step,
        signal,
      );
      if (state === "terminal") return ENDED_COMMAND_PROGRESS;
      if (state === "unknown") return UNAVAILABLE_COMMAND_PROGRESS;
      stepIdx = step.idx;
    } finally {
      database.close();
    }
    if (signal.aborted) return UNAVAILABLE_COMMAND_PROGRESS;
    const taskLog = await antigravityManagedPath(
      profileRoot,
      [
        "antigravity-acp",
        "brain",
        input.sessionId,
        ".system_generated",
        "tasks",
        `task-${stepIdx}.log`,
      ],
      "file",
    );
    if (taskLog === undefined || taskLog.info.size <= 0) {
      return { status: "active", token: null };
    }
    return {
      status: "active",
      token: `${stepIdx}:${taskLog.info.size}:${Math.trunc(taskLog.info.mtimeMs)}`,
    };
  };
  return yield* Effect.tryPromise({
    try: (signal) => read(signal),
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => UNAVAILABLE_COMMAND_PROGRESS));
});

interface SubagentTranscript {
  readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
  readonly model?: string | undefined;
}

/** The model a session last replied with; the swarm roster has a newer one after a switch. */
function latestPlannerModel(contents: string): string | undefined {
  const lines = contents.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const step = Option.getOrUndefined(decodeTranscriptLine(lines[index]!));
    const model = step?.type === "PLANNER_RESPONSE" ? step.model?.trim() : undefined;
    if (model) return model;
  }
  return undefined;
}

/**
 * Reads standard timeline entries (thinking, typed tool calls, messages, errors) from the native
 * Antigravity child transcript(s) launched by a subagent call. Fails closed to an empty array.
 */
export const readAntigravitySubagentTranscript = Effect.fn("readAntigravitySubagentTranscript")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
    readonly finalize?: boolean | undefined;
    readonly detachedLookup?: DetachedInvokeLookup | undefined;
  }): Effect.fn.Return<SubagentTranscript> {
    if (!NATIVE_ID.test(input.rootSessionId)) return { entries: [] };
    const read = async (): Promise<SubagentTranscript> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return { entries: [] };
      const record = await resolveAntigravityInvokeRecord(profileRoot, input);
      if (record === undefined) return { entries: [] };
      const { launches, children } = record;
      const byteCap = Math.min(
        TRANSCRIPT_BYTE_CAP,
        Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
      );
      const multiChild = children.length > 1;
      const swarmMembers = await readDiskSwarmMembersByConversationId(
        profileRoot,
        input.rootSessionId,
      );
      const perChild = await Promise.all(
        children.map(async (child, index) => {
          const rosterModel = swarmMembers.get(child.conversationId)?.model;
          const raw = await readChildTranscriptRaw(profileRoot, child, byteCap).catch(
            () => undefined,
          );
          if (raw === undefined || raw.contents.length === 0)
            return { entries: [], model: rosterModel };
          const launch = launches[index];
          // Prefix even a lone child, so its item ids hold when a sibling appears later.
          const entries = transcriptToSubagentEntries(raw.contents, {
            prompt: launch?.prompt ?? input.launch.prompt,
            childPrefix: `${child.conversationId}:`,
            childLabel: multiChild ? launch?.role || child.conversationId : undefined,
            finalize: input.finalize,
            truncated: raw.truncated,
          }).map((entry) => ({ ...entry, childKey: child.conversationId }));
          return { entries, model: rosterModel ?? latestPlannerModel(raw.contents) };
        }),
      );
      // A batch's children share one subagent record, so it names a model only when they agree.
      const models = new Set(perChild.flatMap((child) => child.model ?? []));
      const model = models.size === 1 ? [...models][0] : undefined;
      if (!multiChild) return { entries: perChild.flatMap((child) => child.entries), model };
      // Undated entries inherit their child's previous timestamp so the comparator stays total.
      const entries = perChild
        .flatMap((child) => {
          let lastMs = 0;
          return child.entries.map((entry) => {
            lastMs =
              entry.createdAt === undefined ? lastMs : DateTime.toEpochMillis(entry.createdAt);
            return { entry, ms: lastMs };
          });
        })
        .map((keyed, position) => ({ ...keyed, position }))
        .sort((left, right) => left.ms - right.ms || left.position - right.position)
        .map(({ entry }) => entry);
      return { entries, model };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed((): SubagentTranscript => ({ entries: [] })));
  },
);

/** Shares one detached sibling-inbox scan across children finishing or adopted in the same wave. */
export function makeAntigravitySubagentTranscriptBatch(): typeof readAntigravitySubagentTranscript {
  let scan: ReturnType<typeof scanDetachedLaunches> | undefined;
  const detachedLookup: DetachedInvokeLookup = async (profileRoot, rootSessionId, nativeTaskId) => {
    const current = (scan ??= scanDetachedLaunches(profileRoot, rootSessionId));
    const launches = await current.catch(() => undefined);
    if (launches !== undefined) {
      return resolveDetachedInvokeRecord(profileRoot, rootSessionId, nativeTaskId, launches);
    }
    // A sibling's inbox can be unreadable for a moment, so the next child of the wave looks again.
    if (scan === current) scan = undefined;
    return undefined;
  };
  return (input) => readAntigravitySubagentTranscript({ ...input, detachedLookup });
}

/** Children a subagent tool call launched, proven by the parent's own session record. */
export const readAntigravityChildWork = Effect.fn("readAntigravityChildWork")(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly nativeTaskId: string;
  readonly launch: BatchLaunch;
  /** The thread's other Antigravity batches from this instance. */
  readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
}) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  const resolved = yield* Effect.tryPromise({
    try: async () => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const record = await resolveAntigravityInvokeRecord(profileRoot, input);
      return record === undefined ? undefined : { profileRoot, record };
    },
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  });
  if (resolved === undefined) return [];
  const { profileRoot } = resolved;
  const { launches, children } = resolved.record;
  // One budget for the whole batch, so the response stays small however many children ran.
  const byteCap = Math.min(
    TRANSCRIPT_BYTE_CAP,
    Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
  );
  return yield* Effect.forEach(
    children,
    (child, index) =>
      Effect.tryPromise({
        try: async (): Promise<OrchestrationV2NativeChildWork> => {
          const transcript = await readChildTranscript(
            profileRoot,
            child,
            launches[index]?.prompt ?? "",
            byteCap,
          ).catch(() => undefined);
          return {
            conversationId: child.conversationId,
            role: launches[index]?.role ?? "",
            prompt: launches[index]?.prompt ?? "",
            steps: transcript?.steps ?? null,
            truncated: transcript?.truncated ?? false,
          };
        },
        catch: (cause) => new AntigravityChildWorkReadError({ cause }),
      }),
    { concurrency: "unbounded" },
  );
});

const decodeChildMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sender: Schema.String,
      timestamp: Schema.optional(Schema.String),
      priority: Schema.optional(Schema.String),
      content: Schema.optional(Schema.String),
      sourceMetadata: Schema.optional(
        Schema.Struct({
          conversationId: Schema.optional(Schema.String),
          tool: Schema.optional(
            Schema.Struct({
              conversationId: Schema.optional(Schema.String),
              toolCall: Schema.optional(
                Schema.Struct({
                  id: Schema.String,
                  name: Schema.String,
                  argumentsJson: Schema.optional(Schema.String),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
);

const decodeDetachedSubagent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      conversationId: Schema.optional(Schema.String),
      state: Schema.optional(Schema.String),
      subagentDescriptor: Schema.optional(
        Schema.Struct({
          role: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);

/** Reads one direct file inside an already-verified managed directory without following links. */
async function readManagedChildFile(
  directoryPath: string,
  name: string,
  maxBytes = MAX_STEP_BYTES,
): Promise<string | undefined> {
  const filePath = NodePath.join(directoryPath, name);
  const info = await NodeFSP.lstat(filePath).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) {
    return undefined;
  }
  const handle = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  ).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const stat = await handle.stat().catch(() => undefined);
    if (stat === undefined || !stat.isFile() || stat.size > maxBytes) return undefined;
    return await handle.readFile("utf8").catch(() => undefined);
  } finally {
    await handle.close();
  }
}

type ChildMessage = Option.Option.Value<ReturnType<typeof decodeChildMessage>>;

async function listInbox(profileRoot: string, conversationId: string) {
  const directory = ["antigravity-acp", "brain", conversationId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return undefined;
  // `read.json` is the runtime's read receipts, not a message.
  const names = (await NodeFSP.readdir(inbox.path)).filter(
    (name) => name.endsWith(".json") && name !== "read.json",
  );
  return { path: inbox.path, names };
}

/** Streams messages in bounded batches. Throws on an unreadable file. */
async function forEachMessageFile(
  inboxPath: string,
  names: ReadonlyArray<string>,
  onMessage: (message: ChildMessage, name: string) => void,
): Promise<void> {
  for (let offset = 0; offset < names.length; offset += INBOX_READ_CONCURRENCY) {
    const batch = await Promise.all(
      names.slice(offset, offset + INBOX_READ_CONCURRENCY).map(async (name) => {
        const raw = await readManagedChildFile(inboxPath, name);
        if (raw === undefined) throw new Error("Unreadable");
        return { name, message: Option.getOrThrow(decodeChildMessage(raw)) };
      }),
    );
    for (const { name, message } of batch) {
      onMessage(message, name);
    }
  }
}

/** Streams a conversation's inbox. Throws past a bound or on an unreadable file. */
async function forEachInboxMessage(
  profileRoot: string,
  conversationId: string,
  onMessage: (message: ChildMessage) => void,
): Promise<void> {
  const inbox = await listInbox(profileRoot, conversationId);
  if (inbox === undefined) return;
  if (inbox.names.length > MAX_MESSAGE_FILES) throw new Error("Too many messages");
  await forEachMessageFile(inbox.path, inbox.names, onMessage);
}

/** A conversation's inbox. Throws past a bound or on a file it cannot read, so nothing is proven. */
async function readInbox(
  profileRoot: string,
  conversationId: string,
): Promise<ReadonlyArray<ChildMessage>> {
  const messages: Array<ChildMessage> = [];
  await forEachInboxMessage(profileRoot, conversationId, (message) => {
    messages.push(message);
  });
  return messages;
}

async function listDetachedChildIds(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  const children = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "subagents"],
    "directory",
  );
  if (children === undefined) return undefined;
  const entries = await NodeFSP.readdir(children.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const childIds = entries.flatMap((name) =>
    name.endsWith(".json") && NATIVE_ID.test(name.slice(0, -5)) ? [name.slice(0, -5)] : [],
  );
  return childIds.length > MAX_DETACHED_CHILDREN ? undefined : childIds;
}

function detachedLaunchCall(message: ChildMessage, rootSessionId: string) {
  const tool = message.sourceMetadata?.tool;
  const call = tool?.toolCall;
  return message.sender === rootSessionId &&
    (tool?.conversationId === undefined || tool.conversationId === rootSessionId) &&
    (call?.name === "invoke_subagent" || call?.name === "swarm")
    ? call
    : undefined;
}

const messageTime = (message: Pick<ChildMessage, "timestamp">, missing: number) => {
  const time = message.timestamp === undefined ? Number.NaN : Date.parse(message.timestamp);
  return Number.isNaN(time) ? missing : time;
};

// agy writes one of these to the parent when a server restart or the user's Stop ends every
// subagent and background task. It leaves the stopped children's records ALIVE.
const STOP_NOTICE_REASONS = [
  "stopped due to server restart",
  "stopped due to user force cancellation",
] as const;

// A child's idle report quotes its last response, so only a notice that names no child counts.
const isStopNotice = (message: ChildMessage) =>
  message.sender === "system" &&
  message.sourceMetadata?.conversationId === undefined &&
  (message.content ?? "").startsWith("[Notice]") &&
  STOP_NOTICE_REASONS.some((reason) => message.content?.includes(reason));

interface ParentInboxSummary {
  readonly names: Set<string>;
  readonly reported: Map<string | undefined, number>;
  stoppedAt: number | undefined;
}

const longParentInboxes = new Map<string, ParentInboxSummary>();

/**
 * Polls reread the parent's inbox, so past `MAX_MESSAGE_FILES` only files not summarized yet are
 * opened. agy writes a message file once and never edits it; a removed one starts the summary over.
 */
function parentInboxSummary(inboxPath: string, names: ReadonlyArray<string>): ParentInboxSummary {
  const fresh = (): ParentInboxSummary => ({
    names: new Set(),
    reported: new Map(),
    stoppedAt: undefined,
  });
  if (names.length <= MAX_MESSAGE_FILES) return fresh();
  const known = longParentInboxes.get(inboxPath);
  const present = known === undefined ? 0 : names.filter((name) => known.names.has(name)).length;
  const summary = known !== undefined && present === known.names.size ? known : fresh();
  longParentInboxes.delete(inboxPath);
  longParentInboxes.set(inboxPath, summary);
  if (longParentInboxes.size > MAX_REMEMBERED_INBOXES) {
    const [oldest] = longParentInboxes.keys();
    if (oldest !== undefined) longParentInboxes.delete(oldest);
  }
  return summary;
}

/**
 * Latest report per child in the parent's inbox (an undated report counts as the latest), and
 * when agy last told the parent that it stopped all of its subagents.
 */
async function readParentInbox(profileRoot: string, rootSessionId: string) {
  const inbox = await listInbox(profileRoot, rootSessionId);
  if (inbox === undefined) {
    return { reported: new Map<string | undefined, number>(), stoppedAt: undefined };
  }
  const summary = parentInboxSummary(inbox.path, inbox.names);
  const { reported } = summary;
  const unread = inbox.names.filter((name) => !summary.names.has(name));
  await forEachMessageFile(inbox.path, unread, (message, name) => {
    // A child that ends its turn without send_message is reported by the runtime's
    // "has gone idle" notice, which names the child only in its metadata.
    const childId =
      message.sender === "system" ? message.sourceMetadata?.conversationId : message.sender;
    const time = messageTime(message, Number.POSITIVE_INFINITY);
    reported.set(childId, Math.max(reported.get(childId) ?? Number.NEGATIVE_INFINITY, time));
    const noticeAt = isStopNotice(message) ? messageTime(message, Number.NaN) : Number.NaN;
    if (!Number.isNaN(noticeAt)) {
      summary.stoppedAt = Math.max(summary.stoppedAt ?? noticeAt, noticeAt);
    }
    summary.names.add(name);
  });
  // A copy, because an overlapping read of the same inbox may still add to the summary.
  return { reported: new Map(reported), stoppedAt: summary.stoppedAt };
}

type ParentInbox = Awaited<ReturnType<typeof readParentInbox>>;

function parentInboxReader(profileRoot: string, rootSessionId: string) {
  let inbox: Promise<ParentInbox | null> | undefined;
  return () => (inbox ??= readParentInbox(profileRoot, rootSessionId).catch(() => null));
}

/**
 * A reported child is at work again once its parent, or any agent above it, writes to it
 * (e.g. `send_message`) after its report.
 */
function instructedSinceReport(
  reported: ReadonlyMap<string | undefined, number>,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  ancestorIds: ReadonlyArray<string>,
) {
  const lastReport = reported.get(childId);
  if (lastReport === undefined) return true;
  return childInbox.some(
    (message) =>
      ancestorIds.includes(message.sender) &&
      messageTime(message, Number.NEGATIVE_INFINITY) > lastReport,
  );
}

const MAX_DESCENDANT_DEPTH = 4;

/**
 * A reported child may only have sent an interim update while subagents it launched (recorded under
 * its own `subagents/`) still work; agy kills that whole tree when the root runtime recycles.
 */
async function hasDescendantAtWork(
  profileRoot: string,
  ancestorIds: ReadonlyArray<string>,
  depth = 0,
): Promise<boolean> {
  if (depth >= MAX_DESCENDANT_DEPTH) return false;
  const parentId = ancestorIds.at(-1);
  if (parentId === undefined) return false;
  const childIds = await listDetachedChildIds(profileRoot, parentId);
  if (childIds === undefined || childIds.length === 0) return false;
  let parent: ParentInbox | undefined;
  for (const childId of childIds) {
    const record = await readDetachedSubagent(profileRoot, parentId, childId);
    if (record === undefined || record.state === "SUBAGENT_STATE_KILLED") continue;
    parent ??= await readParentInbox(profileRoot, parentId).catch(() => undefined);
    if (parent === undefined) return false;
    const childInbox = await readInbox(profileRoot, childId).catch(() => undefined);
    if (childInbox === undefined) continue;
    const working =
      instructedSinceReport(parent.reported, childId, childInbox, ancestorIds) ||
      (await hasDescendantAtWork(profileRoot, [...ancestorIds, childId], depth + 1));
    if (working && !(await stoppedByNotice(profileRoot, childId, childInbox, parent.stoppedAt))) {
      return true;
    }
  }
  return false;
}

function swarmRoleLabel(descriptorRole: string | undefined): string | undefined {
  const trimmed = descriptorRole?.trim() ?? "";
  const match = /^Swarm Worker \((.+)\)$/.exec(trimmed);
  return match?.[1] !== undefined ? `@${match[1].trim()}` : undefined;
}

const decodeSwarmRoster = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      members: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            conversation_id: Schema.optional(Schema.String),
            role: Schema.optional(Schema.String),
            killed: Schema.optional(Schema.Boolean),
            desired_state: Schema.optional(Schema.String),
            phase: Schema.optional(Schema.String),
            wake_mode: Schema.optional(Schema.String),
            applied_model: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
);

interface DiskSwarmMember {
  readonly name: string;
  readonly role: string;
  readonly killed: boolean;
  readonly parked: boolean;
  readonly stopped: boolean;
  readonly working: boolean;
  readonly model: string | undefined;
}

const BACKGROUND_TASK_STARTED = /^Tool is running as a background task with task id: (\S+)$/mu;
const BACKGROUND_TASK_FINISHED = /^Task id "([^"]+)" finished with result:/u;
const BACKGROUND_TASK_TERMINAL =
  /^Task id "([^"]+)" (?:finished|was canceled|failed) with result:/u;
const BACKGROUND_TASK_CANCELLED =
  /^(?:Created At: .*\nCompleted At: .*\n)*Task "([^"]+)" cancelled\.\s*$/u;
const RUNNING_STEP_STATUSES = new Set(["RUNNING", "PENDING", "IN_PROGRESS"]);
const isRunningStep = (step: TranscriptStep) =>
  RUNNING_STEP_STATUSES.has(step.status?.trim().toUpperCase() ?? "");
const recordedSince = (step: TranscriptStep, agentStartedAt: number) => {
  const createdAt = parseTranscriptTimestamp(step.created_at);
  return createdAt !== undefined && DateTime.toEpochMillis(createdAt) >= agentStartedAt;
};

/**
 * The task a system notice is from. The notice's header is its first `[Message] ` line, and the
 * task sends it itself, so the sender is the task id. The result text after it can quote anything.
 */
function systemNoticeBackgroundTask(content: string, pattern: RegExp) {
  const start = content.startsWith("[Message] ") ? 0 : content.indexOf("\n[Message] ") + 1;
  if (start === 0 && !content.startsWith("[Message] ")) return undefined;
  const end = content.indexOf("\n", start);
  const header = content.slice(start, end === -1 ? undefined : end);
  const contentAt = header.indexOf(" content=");
  if (contentAt === -1) return undefined;
  const sender = header
    .slice(0, contentAt)
    .split(" ")
    .find((field) => field.startsWith("sender="))
    ?.slice("sender=".length);
  const taskId = pattern.exec(header.slice(contentAt + " content=".length))?.[1];
  return taskId !== undefined && taskId === sender ? taskId : undefined;
}

function finishedBackgroundTask(content: string) {
  return systemNoticeBackgroundTask(content, BACKGROUND_TASK_FINISHED);
}

/**
 * agy returns a backgrounded command to the model as a `RUNNING` step that names a task id,
 * and never rewrites that step. The end arrives later as a system finish notice or as the result
 * of a `manage_task` cancel call. A task announced before `agentStartedAt` belonged to an earlier
 * agent process and died with it.
 */
function hasLiveBackgroundTask(steps: ReadonlyArray<TranscriptStep>, agentStartedAt: number) {
  const live = new Set<string>();
  let calls: ReadonlyArray<string | undefined> = [];
  let resultIndex = 0;
  for (const step of steps) {
    if (step.type === "CHECKPOINT") continue;
    // Results pair 1-to-1 with the planner's calls in order, as in the transcript projection.
    if (NON_TOOL_RESULT_STEP_TYPES.has(step.type)) {
      calls =
        step.type === "PLANNER_RESPONSE" ? (step.tool_calls ?? []).map((call) => call.name) : [];
      resultIndex = 0;
      const finished =
        step.type === "SYSTEM_MESSAGE" && step.content !== undefined
          ? finishedBackgroundTask(step.content)
          : undefined;
      if (finished !== undefined) live.delete(finished);
      continue;
    }
    const call = calls[resultIndex];
    resultIndex += 1;
    const content = step.content;
    if (content === undefined) continue;
    if (call === "manage_task") {
      const cancelled = BACKGROUND_TASK_CANCELLED.exec(content)?.[1];
      if (cancelled !== undefined) live.delete(cancelled);
      continue;
    }
    if (!isRunningStep(step) || !recordedSince(step, agentStartedAt)) continue;
    const taskId = BACKGROUND_TASK_STARTED.exec(content)?.[1];
    if (taskId !== undefined) live.add(taskId);
  }
  return live.size > 0;
}

async function readDiskSwarmMembersByConversationId(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyMap<string, DiskSwarmMember>> {
  const file = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return new Map();
  const raw = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (raw === undefined) return new Map();
  const decoded = Option.getOrUndefined(decodeSwarmRoster(raw));
  const members = decoded?.members;
  if (members === undefined) return new Map();
  const byConversation = new Map<string, DiskSwarmMember>();
  for (const [name, member] of Object.entries(members)) {
    const convId = member.conversation_id;
    if (convId === undefined || convId === rootSessionId || !NATIVE_ID.test(convId)) continue;
    const role = member.role ?? "worker";
    if (role === "coordinator") continue;
    const killed =
      member.killed === true || member.desired_state === "KILLED" || member.phase === "KILLED";
    const stopped = member.desired_state === "STOPPED" || member.phase === "STOPPED";
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything";
    const working =
      !killed &&
      member.wake_mode === "working" &&
      (member.desired_state === undefined || member.desired_state === "RUNNING") &&
      (member.phase === undefined || member.phase === "RUNNING");
    const model = member.applied_model?.trim() || undefined;
    byConversation.set(convId, { name, role, killed, parked, stopped, working, model });
  }
  return byConversation;
}

async function readDetachedSubagent(profileRoot: string, rootSessionId: string, childId: string) {
  const file = await antigravityManagedPath(
    profileRoot,
    [
      "antigravity-acp",
      "brain",
      rootSessionId,
      ".system_generated",
      "subagents",
      `${childId}.json`,
    ],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return undefined;
  const contents = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (contents === undefined) return undefined;
  const record = Option.getOrUndefined(decodeDetachedSubagent(contents));
  return record !== undefined &&
    (record.conversationId === undefined || record.conversationId === childId)
    ? record
    : undefined;
}

type DetachedLaunches = ReadonlyMap<
  string,
  ReadonlyArray<{ readonly childId: string; readonly message: ChildMessage }>
>;

/**
 * agy 1.5 records detached children under `subagents/` instead of a SQLite `INVOKE_SUBAGENT` step;
 * the child's own inbox carries the parent's launching `invoke_subagent` tool call id.
 */
async function scanDetachedLaunches(
  profileRoot: string,
  rootSessionId: string,
): Promise<DetachedLaunches | undefined> {
  const childIds = await listDetachedChildIds(profileRoot, rootSessionId);
  if (childIds === undefined || childIds.length === 0) return undefined;
  const launches = new Map<string, Array<{ childId: string; message: ChildMessage }>>();
  for (const childId of childIds) {
    const readable = await forEachInboxMessage(profileRoot, childId, (message) => {
      const id = detachedLaunchCall(message, rootSessionId)?.id;
      if (id === undefined) return;
      const entries = launches.get(id);
      if (entries === undefined) launches.set(id, [{ childId, message }]);
      else if (entries.at(-1)?.childId !== childId) entries.push({ childId, message });
    }).then(
      () => true,
      () => false,
    );
    // An unreadable or oversized sibling inbox could also claim an id, so uniqueness is unproven.
    if (!readable) return undefined;
  }
  return launches;
}

async function resolveDetachedInvokeRecord(
  profileRoot: string,
  rootSessionId: string,
  nativeTaskId: string,
  launches: DetachedLaunches,
): Promise<InvokeRecord | undefined> {
  const matches: Array<InvokeRecord & { readonly isSwarm: boolean }> = [];
  for (const { childId, message: launchMessage } of launches.get(nativeTaskId) ?? []) {
    const subagent = await readDetachedSubagent(profileRoot, rootSessionId, childId);
    if (subagent === undefined) return undefined;
    const call = launchMessage.sourceMetadata?.tool?.toolCall;
    const isSwarm = call?.name === "swarm";
    const argumentsJson = call?.argumentsJson;
    const parsedArgs =
      argumentsJson === undefined
        ? undefined
        : Option.getOrUndefined(decodeArgument(argumentsJson));
    const argLaunches = antigravitySubagentLaunches(parsedArgs);
    const descriptorLabel = swarmRoleLabel(subagent.subagentDescriptor?.role);
    const matchedLaunch =
      isSwarm && descriptorLabel !== undefined
        ? (argLaunches?.find((entry) => entry.role.startsWith(descriptorLabel)) ?? {
            role: descriptorLabel,
            prompt: launchMessage.content ?? argLaunches?.[0]?.prompt ?? "",
          })
        : argLaunches?.[0];
    matches.push({
      isSwarm,
      toolCallId: nativeTaskId,
      launches: [
        matchedLaunch ?? {
          role: descriptorLabel ?? subagent.subagentDescriptor?.role ?? "",
          prompt: launchMessage.content ?? "",
        },
      ],
      children: [{ conversationId: childId }],
    });
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1 && matches.every((entry) => entry.isSwarm)) {
    const ordered = [...matches].sort((left, right) =>
      (left.launches[0]?.role ?? "").localeCompare(right.launches[0]?.role ?? "", undefined, {
        numeric: true,
      }),
    );
    return {
      toolCallId: nativeTaskId,
      launches: ordered.flatMap((entry) => entry.launches),
      children: ordered.flatMap((entry) => entry.children),
    };
  }
  return undefined;
}

async function findDetachedInvokeRecord(
  profileRoot: string,
  rootSessionId: string,
  nativeTaskId: string,
): Promise<InvokeRecord | undefined> {
  const launches = await scanDetachedLaunches(profileRoot, rootSessionId);
  return launches === undefined
    ? undefined
    : resolveDetachedInvokeRecord(profileRoot, rootSessionId, nativeTaskId, launches);
}

const PENDING_REPLY_TAIL_BYTES = 64 * 1024;
const HIGH_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_HIGH";
const LOW_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_LOW";

const decodeReadReceipts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean)),
);

const decodeInboxPriorityMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      priority: Schema.optional(Schema.String),
      timestamp: Schema.optional(Schema.String),
    }),
  ),
);

/**
 * Whether a high-priority message no older than `since` waits unread; `undefined` when the inbox
 * cannot be read in full.
 */
async function readUnreadWakingInboxMessage(
  profileRoot: string,
  sessionId: string,
  since = Number.NEGATIVE_INFINITY,
): Promise<boolean | undefined> {
  const directory = ["antigravity-acp", "brain", sessionId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return false;
  const entries = await NodeFSP.readdir(inbox.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const messageNames = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (messageNames.length === 0) return false;
  if (messageNames.length > MAX_INBOX_DIRECTORY_FILES) return undefined;
  let readReceipts: Readonly<Record<string, boolean>> = {};
  if (entries.includes("read.json")) {
    const rawReceipts = await readManagedChildFile(inbox.path, "read.json");
    if (rawReceipts === undefined) return undefined;
    const decodedReceipts = decodeReadReceipts(rawReceipts);
    if (Option.isNone(decodedReceipts)) return undefined;
    readReceipts = decodedReceipts.value;
  }
  const unreadNames = messageNames.filter((name) => readReceipts[name.slice(0, -5)] !== true);
  if (unreadNames.length === 0) return false;
  if (unreadNames.length > MAX_MESSAGE_FILES) return undefined;
  let unreadable = false;
  for (const name of unreadNames) {
    const raw = await readManagedChildFile(inbox.path, name);
    const decoded = raw === undefined ? Option.none() : decodeInboxPriorityMessage(raw);
    if (Option.isNone(decoded)) {
      unreadable = true;
      continue;
    }
    if (decoded.value.id !== undefined && readReceipts[decoded.value.id] === true) continue;
    if (
      decoded.value.priority === HIGH_PRIORITY_MESSAGE &&
      messageTime(decoded.value, Number.POSITIVE_INFINITY) >= since
    ) {
      return true;
    }
  }
  return unreadable ? undefined : false;
}

async function readLastTranscriptLine(
  profileRoot: string,
  sessionId: string,
  skipCheckpoints = false,
): Promise<(TranscriptStep & { readonly compacted: boolean }) | undefined> {
  const transcript = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  if (transcript === undefined) return undefined;
  const handle = await NodeFSP.open(
    transcript.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return undefined;
    for (const byteCap of [PENDING_REPLY_TAIL_BYTES, TRANSCRIPT_BYTE_CAP]) {
      const start = Math.max(0, stat.size - byteCap);
      const buffer = Buffer.alloc(stat.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      let end = bytesRead;
      let compacted = false;
      while (end > 0) {
        if (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d) {
          end -= 1;
          continue;
        }
        const newline = buffer.lastIndexOf(0x0a, end - 1);
        if (newline === -1 && start > 0) break;
        const line = buffer.toString("utf8", newline + 1, end);
        const step = Option.getOrUndefined(decodeTranscriptLine(line));
        if (step === undefined) return undefined;
        if (!skipCheckpoints || step.type !== "CHECKPOINT") return { ...step, compacted };
        compacted = true;
        end = newline;
      }
      if (start === 0) return undefined;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * agy keeps a stopped child ALIVE and resumes it only on a waking message, whatever its last step.
 * So a child is stopped when its newest step predates the stop notice and nothing woke it since.
 * `created_at` has whole seconds: a step in the notice's second, or an unreadable record, stays at work.
 */
async function stoppedByNotice(
  profileRoot: string,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  stoppedAt: number | undefined,
  knownStep?: TranscriptStep,
): Promise<boolean> {
  if (stoppedAt === undefined) return false;
  const stoppedSecond = Math.floor(stoppedAt / 1000) * 1000;
  // A low-priority notice (e.g. its killed task's report) arrives after the stop without waking it.
  const wokenSince = childInbox.some(
    (message) =>
      message.priority !== LOW_PRIORITY_MESSAGE &&
      messageTime(message, Number.POSITIVE_INFINITY) >= stoppedSecond,
  );
  if (wokenSince) return false;
  const lastStep =
    knownStep ?? (await readLastTranscriptLine(profileRoot, childId).catch(() => undefined));
  const stepAt = parseTranscriptTimestamp(lastStep?.created_at);
  if (lastStep === undefined || stepAt === undefined) return false;
  if (DateTime.toEpochMillis(stepAt) >= stoppedSecond) return false;
  const unreadWake = await readUnreadWakingInboxMessage(profileRoot, childId).catch(
    () => undefined,
  );
  if (unreadWake !== false) return false;
  // A wake dequeued between the two reads leaves no unread message but appends a step.
  const stepAfterInbox = await readLastTranscriptLine(profileRoot, childId).catch(() => undefined);
  return (
    stepAfterInbox?.step_index === lastStep.step_index &&
    stepAfterInbox.type === lastStep.type &&
    stepAfterInbox.status === lastStep.status
  );
}

// A restart can leave a canceled worker marked working. Board messages alone cannot
// disprove that roster entry, so require a stop notice and check for a later wake.
async function stoppedSwarmWorker(
  profileRoot: string,
  childId: string,
  getParent: () => Promise<ParentInbox | null>,
  childInbox?: ReadonlyArray<ChildMessage>,
) {
  const step = await readLastTranscriptLine(profileRoot, childId).catch(() => undefined);
  if (step?.type !== "PLANNER_RESPONSE" || step.status !== "CANCELED") return false;
  const stoppedAt = (await getParent())?.stoppedAt;
  if (stoppedAt === undefined) return false;
  const messages = childInbox ?? (await readInbox(profileRoot, childId).catch(() => undefined));
  return messages !== undefined && stoppedByNotice(profileRoot, childId, messages, stoppedAt, step);
}

/**
 * The model named on the latest `PLANNER_RESPONSE` since the last user prompt in the session's
 * `transcript.jsonl` tail. agy reports the model it ran only there, not over ACP.
 */
export const readAntigravityExecutedModel = Effect.fn("readAntigravityExecutedModel")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return undefined;
    const read = async (): Promise<string | undefined> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const transcript = await antigravityManagedPath(
        profileRoot,
        [
          "antigravity-acp",
          "brain",
          input.sessionId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ],
        "file",
      );
      if (transcript === undefined) return undefined;
      const handle = await NodeFSP.open(
        transcript.path,
        NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) return undefined;
        const start = Math.max(0, stat.size - TRANSCRIPT_BYTE_CAP);
        const buffer = Buffer.alloc(stat.size - start);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          const step = Option.getOrUndefined(decodeTranscriptLine(lines[index]!));
          if (step === undefined) continue;
          if (step.type === "USER_INPUT") return undefined;
          const model = step.type === "PLANNER_RESPONSE" ? step.model?.trim() : undefined;
          if (model) return model;
        }
        return undefined;
      } finally {
        await handle.close();
      }
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  },
);

/**
 * True when `agy` still owes a reply: to a queued or dequeued high-priority wake, or to a tool
 * result that compaction followed. A bare tool result does not count, because a released command
 * or a worker continuation can end the turn on one.
 * Fails closed when records are missing, linked, or unreadable.
 */
export const readAntigravityPendingReply = Effect.fn("readAntigravityPendingReply")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string;
    readonly promptSentAt?: number | undefined;
  }) {
    if (!NATIVE_ID.test(input.sessionId)) return false;
    const read = async (): Promise<boolean> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return false;
      // agy can leave a wake unread for good; one the latest prompt did not drain owes no reply.
      if (
        (await readUnreadWakingInboxMessage(profileRoot, input.sessionId, input.promptSentAt)) ===
        true
      ) {
        return true;
      }
      const lastStep = await readLastTranscriptLine(profileRoot, input.sessionId, true);
      if (lastStep === undefined) return false;
      if (lastStep.compacted && !NON_TOOL_RESULT_STEP_TYPES.has(lastStep.type)) {
        return lastStep.status === "DONE" || lastStep.status === "ERROR" || isRunningStep(lastStep);
      }
      if (lastStep.type !== "SYSTEM_MESSAGE") return false;
      return (
        lastStep.content === undefined ||
        lastStep.content.includes(`priority=${HIGH_PRIORITY_MESSAGE}`) ||
        !lastStep.content.includes(`priority=${LOW_PRIORITY_MESSAGE}`)
      );
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => false));
  },
);

interface AntigravityChildrenAtWork {
  readonly atWork: ReadonlyArray<string>;
  readonly parked: ReadonlyArray<string>;
  readonly ended: ReadonlyArray<string>;
  readonly workerIds?: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Roster model of each launch whose swarm workers all run the same one. */
  readonly models?: ReadonlyMap<string, string>;
}

/**
 * agy 1.5 children outlive their launch call and report no end: one is done once its message or idle
 * notice is in the parent's inbox or its record says killed. `atWork` holds the launch ids of the rest,
 * `parked` those of live swarm workers on `swarm_wait`, and `ended` those whose records say every
 * worker was killed or stopped. All are empty when the records prove nothing.
 */
export const readAntigravityChildrenAtWork = Effect.fn("readAntigravityChildrenAtWork")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly toolCallIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly parkedChildrenOnly?: boolean;
    readonly parkedTaskIds?: ReadonlyArray<string>;
  }) {
    const nothing: AntigravityChildrenAtWork = { atWork: [], parked: [], ended: [] };
    if (!NATIVE_ID.test(input.rootSessionId) || input.toolCallIds.length === 0) return nothing;
    const read = async (): Promise<AntigravityChildrenAtWork> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return nothing;
      const detachedChildIds =
        input.parkedChildrenOnly === true
          ? undefined
          : await listDetachedChildIds(profileRoot, input.rootSessionId);
      const swarmMembers = await readDiskSwarmMembersByConversationId(
        profileRoot,
        input.rootSessionId,
      );
      if (detachedChildIds === undefined && swarmMembers.size === 0) return nothing;
      const taskIdsByChildSessionId = new Map<string, Array<string>>();
      const workerIds = new Map<string, Array<string>>();
      const dead = new Set<string>();
      for (const taskId of input.toolCallIds) {
        const ids =
          input.childSessionIds?.get(taskId) ??
          (taskId.startsWith("swarm:") ? [taskId.slice(6)] : []);
        for (const id of ids) {
          if (!NATIVE_ID.test(id)) continue;
          const tasks = taskIdsByChildSessionId.get(id) ?? [];
          tasks.push(taskId);
          taskIdsByChildSessionId.set(id, tasks);
        }
        if (input.parkedChildrenOnly || input.parkedTaskIds?.includes(taskId)) {
          workerIds.set(taskId, [...ids]);
        }
      }
      const directTaskIds = (childId: string) => taskIdsByChildSessionId.get(childId) ?? [];
      const rememberWorker = (taskId: string, childId: string) => {
        const ids = workerIds.get(taskId) ?? [];
        if (!ids.includes(childId)) ids.push(childId);
        workerIds.set(taskId, ids);
      };
      const launchTaskIds = (messages: ReadonlyArray<ChildMessage>) =>
        messages.flatMap((message) => {
          const launch = detachedLaunchCall(message, input.rootSessionId);
          return launch !== undefined && input.toolCallIds.includes(launch.id) ? [launch.id] : [];
        });
      const workerModels = new Map<string, Set<string | undefined>>();
      const rememberModel = (taskId: string, member: DiskSwarmMember | undefined) => {
        if (member === undefined) return;
        workerModels.set(taskId, (workerModels.get(taskId) ?? new Set()).add(member.model));
      };
      const directIds = new Set(
        [...taskIdsByChildSessionId.values()]
          .flat()
          .concat(input.toolCallIds.filter((taskId) => taskId.startsWith("swarm:"))),
      );
      // A dead worker's inbox only matters for a task no worker is directly known for.
      let launchLookups = input.toolCallIds.some((taskId) => !directIds.has(taskId))
        ? MAX_DETACHED_CHILDREN
        : 0;
      const ended = new Set<string>();
      const markEnded = async (childId: string) => {
        dead.add(childId);
        const direct = directTaskIds(childId);
        if (!input.parkedChildrenOnly && direct.length === 0 && launchLookups > 0) {
          launchLookups -= 1;
          direct.push(...launchTaskIds(await readInbox(profileRoot, childId).catch(() => [])));
        }
        for (const taskId of direct) {
          ended.add(taskId);
          rememberModel(taskId, swarmMembers.get(childId));
        }
      };
      const parkedTaskIds = new Set(input.parkedTaskIds);
      const childIds = new Set<string>();
      let swarmCount = 0;
      for (const [convId, member] of swarmMembers) {
        // A wake poll uses the bindings learned at discovery. Never scan unrelated inboxes.
        if (input.parkedChildrenOnly && !taskIdsByChildSessionId.has(convId)) continue;
        if (member.killed || member.stopped) {
          await markEnded(convId);
          continue;
        }
        if (swarmCount >= MAX_DETACHED_CHILDREN) break;
        swarmCount += 1;
        childIds.add(convId);
      }
      for (const convId of detachedChildIds ?? []) {
        childIds.add(convId);
      }
      const getParent = parentInboxReader(profileRoot, input.rootSessionId);
      const atWork = new Set<string>();
      const parked = new Set<string>();
      for (const childId of childIds) {
        const swarmMember = swarmMembers.get(childId);
        if (swarmMember !== undefined && (swarmMember.killed || swarmMember.stopped)) continue;
        if (swarmMember !== undefined && !swarmMember.parked && !swarmMember.working) continue;
        const matched = swarmMember?.parked === true ? parked : atWork;
        // `manage_subagents` kill only marks the record; a killed child never reports.
        const subagent = await readDetachedSubagent(profileRoot, input.rootSessionId, childId);
        if (
          subagent?.state === "SUBAGENT_STATE_KILLED" ||
          (swarmMember?.working && (await stoppedSwarmWorker(profileRoot, childId, getParent)))
        ) {
          await markEnded(childId);
          continue;
        }
        const direct = directTaskIds(childId);
        // A parked worker the roster does not list (unreadable or malformed) proves nothing.
        if (swarmMember === undefined && direct.some((taskId) => parkedTaskIds.has(taskId))) {
          continue;
        }
        let childMessages: ReadonlyArray<ChildMessage> | undefined;
        // Swarm workers report board notices into the coordinator inbox while still active;
        // live roster state in members.json takes precedence over historical inbox entries.
        if (swarmMember === undefined) {
          const parentInbox = await getParent();
          if (parentInbox === null) continue;
          const { reported, stoppedAt } = parentInbox;
          if (reported.has(childId)) {
            try {
              childMessages = await readInbox(profileRoot, childId);
            } catch {
              continue;
            }
            if (
              !instructedSinceReport(reported, childId, childMessages, [input.rootSessionId]) &&
              !(await hasDescendantAtWork(profileRoot, [input.rootSessionId, childId]).catch(
                () => false,
              ))
            ) {
              continue;
            }
          }
          if (stoppedAt !== undefined) {
            childMessages ??= await readInbox(profileRoot, childId).catch(() => undefined);
            if (
              childMessages !== undefined &&
              (await stoppedByNotice(profileRoot, childId, childMessages, stoppedAt))
            ) {
              continue;
            }
          }
        }
        for (const taskId of direct) {
          if (swarmMember !== undefined) rememberWorker(taskId, childId);
          rememberModel(taskId, swarmMember);
          matched.add(taskId);
        }
        if (swarmMember !== undefined && direct.length > 0) continue;
        if (childMessages === undefined) {
          try {
            childMessages = await readInbox(profileRoot, childId);
          } catch {
            continue;
          }
        }
        for (const message of childMessages) {
          const launch = detachedLaunchCall(message, input.rootSessionId);
          if (launch === undefined || !input.toolCallIds.includes(launch.id)) continue;
          if (
            swarmMember === undefined &&
            (launch.name === "swarm" || parkedTaskIds.has(launch.id))
          )
            continue;
          if (swarmMember !== undefined) rememberWorker(launch.id, childId);
          rememberModel(launch.id, swarmMember);
          matched.add(launch.id);
        }
      }
      const models = new Map<string, string>();
      for (const [taskId, [model, ...others]] of workerModels) {
        if (model !== undefined && others.length === 0) models.set(taskId, model);
      }
      // One launch can add several workers; the task is at work while any of them is.
      return {
        atWork: [...atWork],
        parked: [...parked].filter((taskId) => !atWork.has(taskId)),
        ended: [...ended].filter(
          (taskId) =>
            !atWork.has(taskId) &&
            !parked.has(taskId) &&
            (workerIds.get(taskId)?.every((id) => dead.has(id)) ?? true),
        ),
        ...(workerIds.size > 0 ? { workerIds } : {}),
        ...(models.size > 0 ? { models } : {}),
      };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => nothing));
  },
);

/**
 * `invoke_subagent` children and swarm workers of the session still alive, keyed by their launching
 * tool call id. Children outlive T3's process and the run that launched them; agy resumes them after
 * a restart and wakes them on `send_message` or a board post, so a later run adopts them from these
 * records. `parked` marks a launch whose workers all wait on `swarm_wait`.
 */
export const readAntigravityDetachedChildrenAtWork = Effect.fn(
  "readAntigravityDetachedChildrenAtWork",
)(function* (input: { readonly profileDirectory: string; readonly rootSessionId: string }) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  const read = async () => {
    const children: Array<{
      readonly nativeTaskId: string;
      readonly childSessionId: string;
      readonly title: string;
      readonly prompt: string;
      parked: boolean;
    }> = [];
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return children;
    const childIds = await listDetachedChildIds(profileRoot, input.rootSessionId);
    if (childIds === undefined || childIds.length === 0) return children;
    const swarmMembers = await readDiskSwarmMembersByConversationId(
      profileRoot,
      input.rootSessionId,
    );
    const launchIds = new Map<string, (typeof children)[number]>();
    const getParent = parentInboxReader(profileRoot, input.rootSessionId);
    for (const childId of childIds) {
      const record = await readDetachedSubagent(profileRoot, input.rootSessionId, childId);
      if (record === undefined || record.state === "SUBAGENT_STATE_KILLED") continue;
      const swarmMember = swarmMembers.get(childId);
      if (swarmMember?.killed || swarmMember?.stopped) continue;
      if (swarmMember !== undefined && !swarmMember.parked && !swarmMember.working) continue;
      const childInbox = await readInbox(profileRoot, childId).catch(() => undefined);
      if (childInbox === undefined) continue;
      // Board posts are not completion notices. The roster decides for swarm workers.
      if (swarmMember === undefined) {
        const parent = await getParent();
        if (parent === null) continue;
        if (
          !instructedSinceReport(parent.reported, childId, childInbox, [input.rootSessionId]) &&
          !(await hasDescendantAtWork(profileRoot, [input.rootSessionId, childId]).catch(
            () => false,
          ))
        )
          continue;
        if (await stoppedByNotice(profileRoot, childId, childInbox, parent.stoppedAt)) continue;
      } else if (
        swarmMember.working &&
        (await stoppedSwarmWorker(profileRoot, childId, getParent, childInbox))
      ) {
        continue;
      }
      const launchName = swarmMember === undefined ? "invoke_subagent" : "swarm";
      const launchMessage = childInbox.find(
        (message) => detachedLaunchCall(message, input.rootSessionId)?.name === launchName,
      );
      const call = launchMessage?.sourceMetadata?.tool?.toolCall;
      if (launchMessage === undefined || call === undefined) continue;
      const parked = swarmMember?.parked === true;
      // One `swarm add` can launch several workers that share a task; it is parked only if all are.
      const sibling = launchIds.get(call.id);
      if (sibling !== undefined) {
        sibling.parked &&= parked;
        continue;
      }
      const args =
        call.argumentsJson === undefined
          ? undefined
          : Option.getOrUndefined(decodeArgument(call.argumentsJson));
      const launches = antigravitySubagentLaunches(args) ?? [
        {
          role: record.subagentDescriptor?.role ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
          prompt: launchMessage.content ?? "",
        },
      ];
      const child = {
        nativeTaskId: call.id,
        childSessionId: childId,
        ...describeAntigravitySubagentLaunches(launches),
        parked,
      };
      launchIds.set(call.id, child);
      children.push(child);
    }
    return children;
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => []));
});

interface WorkerTranscriptProgress {
  readonly bytes: number;
  readonly lastStepIndex: number;
  readonly hasOpenToolCall: boolean;
  /** A command the worker started is still running, also while the worker is parked. */
  readonly hasRunningCommand: boolean;
  /** A running command with no timestamp, which counts as progress but holds nothing. */
  readonly hasUntimedRunningCommand: boolean;
}

async function readWorkerTranscriptProgress(
  profileRoot: string,
  conversationId: string,
  agentStartedAt: number,
): Promise<WorkerTranscriptProgress | undefined> {
  const empty = {
    lastStepIndex: -1,
    hasOpenToolCall: false,
    hasRunningCommand: false,
    hasUntimedRunningCommand: false,
  };
  const transcript = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  // A missing or unverifiable transcript gives a constant token, which never extends the deadline.
  if (transcript === undefined) return { bytes: 0, ...empty };
  const handle = await NodeFSP.open(
    transcript.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    if (stat.size === 0) return { bytes: 0, ...empty };
    const tailStart = Math.max(0, stat.size - TRANSCRIPT_BYTE_CAP);
    const readStart = Math.max(0, tailStart - 1);
    const buffer = Buffer.alloc(stat.size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const bytes = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) {
        return { bytes: stat.size, ...empty };
      }
      lineStart = newline + 1;
    }
    const steps = bytes
      .toString("utf8", lineStart)
      .split("\n")
      .flatMap((line) => {
        const decoded = decodeTranscriptLine(line);
        return Option.isSome(decoded) ? [decoded.value] : [];
      });
    const lastStepIndex = steps.at(-1)?.step_index ?? -1;
    const resultSteps: Array<TranscriptStep> = [];
    let planner: TranscriptStep | undefined;
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index]!;
      if (step.type === "CHECKPOINT") continue;
      if (!NON_TOOL_RESULT_STEP_TYPES.has(step.type)) {
        resultSteps.unshift(step);
        continue;
      }
      if (step.type === "PLANNER_RESPONSE") planner = step;
      break;
    }
    // Results pair 1-to-1 with the planner's calls in order. `swarm_wait` waits on peers and
    // holds nothing. Without its planner in the tail a result's call is unknown. A call planned
    // before the current agent process started died with it; an untimed one only counts as progress.
    const calls = planner?.tool_calls ?? [];
    const current = planner !== undefined && recordedSince(planner, agentStartedAt);
    const hasOpenToolCall =
      current &&
      calls.some((call, callIndex) => {
        if (call.name === "swarm_wait") return false;
        const result = resultSteps[callIndex];
        return result === undefined || isRunningStep(result);
      });
    const runsCommand = calls.some((call, callIndex) => {
      const result = resultSteps[callIndex];
      return call.name === "run_command" && result !== undefined && isRunningStep(result);
    });
    return {
      bytes: stat.size,
      lastStepIndex,
      hasOpenToolCall,
      hasRunningCommand: (current && runsCommand) || hasLiveBackgroundTask(steps, agentStartedAt),
      hasUntimedRunningCommand: runsCommand && planner?.created_at === undefined,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Native swarm work the watchdog cannot see over ACP. A worker the roster marks working counts by
 * its transcript progress and open tool call; any live worker counts while a command it started
 * runs. A parked roster entry alone reports nothing. Fails closed to `undefined`.
 */
export const readAntigravityPromptBackgroundActivity = Effect.fn(
  "readAntigravityPromptBackgroundActivity",
)(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  /** Clock millis when the current agent process started. */
  readonly agentStartedAt: number;
}): Effect.fn.Return<AcpPromptBackgroundActivity | undefined> {
  if (!NATIVE_ID.test(input.rootSessionId)) return undefined;
  const read = async (): Promise<AcpPromptBackgroundActivity | undefined> => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return undefined;
    const swarmMembers = await readDiskSwarmMembersByConversationId(
      profileRoot,
      input.rootSessionId,
    );
    const memberIds = [...swarmMembers.entries()]
      .flatMap(([conversationId, member]) =>
        member.killed || member.stopped ? [] : [conversationId],
      )
      .sort();
    if (memberIds.length === 0 || memberIds.length > MAX_DETACHED_CHILDREN) return undefined;
    const transcripts: Array<[string, WorkerTranscriptProgress]> = [];
    for (const conversationId of memberIds) {
      const subagent = await readDetachedSubagent(profileRoot, input.rootSessionId, conversationId);
      if (subagent?.state === "SUBAGENT_STATE_KILLED") continue;
      const transcript = await readWorkerTranscriptProgress(
        profileRoot,
        conversationId,
        input.agentStartedAt,
      ).catch(() => undefined);
      if (transcript !== undefined) transcripts.push([conversationId, transcript]);
    }
    // A worker woken during the reads counts; one parked in both samples stays inert.
    const latestMembers = await readDiskSwarmMembersByConversationId(
      profileRoot,
      input.rootSessionId,
    );
    let holdsDeadline = false;
    let atWork = false;
    const progressTokens: Array<string> = [];
    for (const [conversationId, transcript] of transcripts) {
      const working =
        swarmMembers.get(conversationId)?.working === true ||
        latestMembers.get(conversationId)?.working === true;
      const tracked = working || transcript.hasUntimedRunningCommand;
      if (!tracked && !transcript.hasRunningCommand) continue;
      atWork = true;
      holdsDeadline ||= transcript.hasRunningCommand || (working && transcript.hasOpenToolCall);
      if (tracked) {
        progressTokens.push(`${conversationId}:${transcript.bytes}:${transcript.lastStepIndex}`);
      }
    }
    if (!atWork) return undefined;
    return { holdsDeadline, progressTokens };
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => undefined));
});
