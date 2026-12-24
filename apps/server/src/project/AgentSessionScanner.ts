import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import {
  AgentSessionImportSource,
  AgentSessionScanError,
  type AgentSessionProjectCandidate,
  type AgentSessionProjectGit,
  type AgentSessionScanResult,
} from "@t3tools/contracts/agentSessions";
import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Pull from "effect/Pull";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { isBareGitConfig, parseOriginUrlFromGitConfig } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isAbsolutePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { CLAUDE_COMPACTION_TITLE } from "../orchestration-v2/Adapters/claudePreparedCompaction.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { piHome, resolvePiSessionsDir } from "@t3tools/provider-pi/server/usage";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { parseGitfileTarget } from "./worktreeContainer.ts";
import {
  createTranscriptJsonReader,
  createTranscriptJsonSelector,
  TranscriptJsonLimitError,
} from "./AgentSessionJson.ts";

const TRANSCRIPT_PREFIX_BYTES = 32 * 1024;

const isTranscriptJsonLimitError = Schema.is(TranscriptJsonLimitError);

class TranscriptParseError extends Schema.TaggedError<TranscriptParseError>()(
  "TranscriptParseError",
  { filePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not parse the transcript at ${this.filePath}.`;
  }
}

class CodexStateReadError extends Schema.TaggedError<CodexStateReadError>()("CodexStateReadError", {
  databasePath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not read Codex projects from ${this.databasePath}.`;
  }
}
const METADATA_READ_BYTES = 8 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 1024 * 1024;
const MAX_CODEX_SESSION_INDEX_BYTES = 1024 * 1024;
const MAX_CODEX_PROJECT_ROOT_ROWS = 100_000;

const MAX_TRANSCRIPTS_PER_SOURCE = 5000;
const SOURCE_CONCURRENCY = 3;

const MAX_DISCOVERY_OPERATIONS_PER_SOURCE = MAX_TRANSCRIPTS_PER_SOURCE * 4;
const MAX_METADATA_BYTES_PER_SOURCE = 64 * 1024 * 1024;
const MAX_METADATA_OPERATIONS_PER_SOURCE = MAX_TRANSCRIPTS_PER_SOURCE * 4;
const MAX_METADATA_RECORDS_PER_SOURCE = 100_000;
const MAX_METADATA_RECORDS_PER_TRANSCRIPT = 1_000;
const RECENT_THREAD_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// Screenshot-heavy transcripts can reach GiB; select fields while streaming to avoid allocating payloads.
const MAX_IMPORTED_TRANSCRIPT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_IMPORTED_MESSAGES = 200;
const MAX_IMPORT_HISTORY_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_IMPORT_TRANSCRIPTS = 100;
const MAX_IMPORT_RECORDS = 100_000;

/**
 * open() of a file under macOS privacy protection waits on a consent prompt
 * that a headless server never gets, and a FIFO waits for a writer. Either
 * pins a libuv pool thread that interruption cannot free, so git files of
 * arbitrary transcript cwds are read by a `cat` child we can kill instead.
 */
const GIT_FILE_READ_DEADLINE = "2 seconds";
const MAX_GIT_FILE_BYTES = 1024 * 1024;
// Reads run concurrently, so each phase waits one deadline per batch of this
// many blocked files rather than one per blocked file.
const GIT_FILE_READ_CONCURRENCY = 16;
// A blocked path is skipped for a while, then read again in case it was fixed.
const BLOCKED_GIT_FILE_RETRY_MS = 5 * 60 * 1000;
const MAX_BLOCKED_GIT_FILE_PATHS = 1024;

const TranscriptContentBlock = Schema.Struct({
  type: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
});

const TranscriptMessage = Schema.Struct({
  role: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Union([Schema.String, Schema.Array(TranscriptContentBlock)])),
  model: Schema.optional(Schema.String),
});

const CodexTurnMetadata = Schema.Struct({
  turn_id: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
});

const TranscriptRecord = Schema.Struct({
  type: Schema.optional(Schema.String),
  // Pi entries form a tree through id/parentId; session_info entries carry its name.
  id: Schema.optional(Schema.String),
  parentId: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  aiTitle: Schema.optional(Schema.String),
  customTitle: Schema.optional(Schema.String),
  isSidechain: Schema.optional(Schema.Boolean),
  isMeta: Schema.optional(Schema.Boolean),
  isCompactSummary: Schema.optional(Schema.Boolean),
  // Antigravity transcript records carry content/created_at/model directly.
  created_at: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Unknown),
  model: Schema.optional(Schema.String),
  message: Schema.optional(TranscriptMessage),
  attachment: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      prompt: TranscriptMessage.fields.content,
      commandMode: Schema.optional(Schema.String),
      isMeta: Schema.optional(Schema.Boolean),
    }),
  ),
  payload: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      session_id: Schema.optional(Schema.String),
      type: Schema.optional(Schema.String),
      role: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
      cwd: Schema.optional(Schema.String),
      history_base: Schema.optional(Schema.Unknown),
      content: Schema.optional(Schema.Array(TranscriptContentBlock)),
      internal_chat_message_metadata_passthrough: Schema.optional(Schema.Unknown),
    }),
  ),
});

const CodexSessionIndexEntry = Schema.Struct({
  id: Schema.String,
  thread_name: Schema.String,
});

const AntigravitySummaryRow = Schema.Struct({
  conversation_id: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  workspace_uris: Schema.optional(Schema.NullOr(Schema.String)),
  parent_conversation_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const AntigravityWorkspaceUris = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const AntigravityCliHistoryEntry = Schema.Struct({
  conversationId: Schema.optional(Schema.String),
  workspace: Schema.optional(Schema.String),
  display: Schema.optional(Schema.String),
});
const decodeAntigravitySummaryRow = Schema.decodeUnknownOption(AntigravitySummaryRow);
const decodeAntigravityCliHistoryEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(AntigravityCliHistoryEntry),
);
const decodeAntigravityWorkspaceUrisJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(AntigravityWorkspaceUris),
);

class AntigravitySummaryReadError extends Schema.TaggedError<AntigravitySummaryReadError>()(
  "AntigravitySummaryReadError",
  { databasePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read Antigravity conversation summaries from ${this.databasePath}.`;
  }
}

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const decodeTranscriptRecord = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptRecord));
const decodeTranscriptValue = Schema.decodeUnknownOption(TranscriptRecord);
const decodePiEntryLinks = Schema.decodeUnknownOption(
  Schema.Struct({
    type: TranscriptRecord.fields.type,
    id: TranscriptRecord.fields.id,
    parentId: TranscriptRecord.fields.parentId,
  }),
);
const selectTranscriptPath = createTranscriptJsonSelector(TranscriptRecord);
// Only the fields extractCwd reads, so a cwd record carrying a large image stays small in memory.
const selectCwdPath = createTranscriptJsonSelector(
  Schema.Struct({
    cwd: Schema.String,
    type: Schema.String,
    payload: Schema.Struct({
      cwd: Schema.String,
      source: Schema.Struct({ subagent: Schema.Null, subAgent: Schema.Null }),
    }),
  }),
);
const decodeCodexTurnMetadata = Schema.decodeUnknownOption(CodexTurnMetadata);
export const decodeImportedTranscriptPayload = Schema.decodeUnknownOption(
  Schema.Struct({
    cwd: Schema.optional(Schema.String),
    importedTranscripts: Schema.optional(Schema.Array(AgentSessionImportSource)),
  }),
);
const decodeCodexHistoryBase = Schema.decodeUnknownOption(
  Schema.Struct({ thread_id: Schema.String, end_byte_offset: Schema.Number }),
);
// Original rollouts end in their thread ID, rewound ones in `<thread ID>_<rollout ID>`.
const CODEX_ROLLOUT_ID_PATTERN =
  /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?\.jsonl(?:\.zst)?$/i;
const codexThreadId = (filePath: string) => CODEX_ROLLOUT_ID_PATTERN.exec(filePath)?.[1];
// Newest first. On an mtime tie the later path wins: Codex rollout paths sort by their
// start time, and a rewound rollout's `_<rollout ID>` sorts after its original's `.jsonl`.
const compareTranscriptsNewestFirst = (
  left: { readonly mtimeMs: number; readonly filePath: string },
  right: { readonly mtimeMs: number; readonly filePath: string },
) =>
  right.mtimeMs - left.mtimeMs ||
  (left.filePath < right.filePath ? 1 : left.filePath > right.filePath ? -1 : 0);
// Codex zstd-compresses older rollouts; their byte limits and offsets count decompressed bytes.
const COMPRESSED_TRANSCRIPT_SUFFIX = ".jsonl.zst";
const isCompressedTranscript = (filePath: string) =>
  filePath.endsWith(COMPRESSED_TRANSCRIPT_SUFFIX);
// Codex records a chat's project only here; moving a chat leaves its rollout cwd unchanged.
const CODEX_STATE_DATABASE = "state_5.sqlite";
const decodeCodexSessionIndexEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(CodexSessionIndexEntry),
);

type DecodedTranscriptRecord = typeof TranscriptRecord.Type;

interface AgentSessionTranscriptMetadata {
  readonly source: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
  readonly fallbackSessionId: string;
  readonly lastActiveAtMs: number;
  readonly initialTitle?: string | undefined;
  readonly nativeSessionId?: string | undefined;
  readonly nativeStateSourceFilePaths?: ReadonlyArray<string> | undefined;
}

export interface AgentSessionThreadMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface AgentSessionThread {
  readonly source: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: string;
  readonly nativeSessionId?: string | undefined;
  readonly nativeStateSourceFilePaths?: ReadonlyArray<string> | undefined;
  readonly title: string;
  readonly model: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<AgentSessionThreadMessage>;
  readonly omittedMessageCount: number;
}

export type AgentSessionRecentThread =
  | {
      readonly _tag: "Importable";
      readonly thread: AgentSessionThread;
      readonly source: AgentSessionImportSource;
      /** The root's linked worktree the session ran in, or null when it ran in the root. */
      readonly worktree: { readonly path: string; readonly branch: string | null } | null;
    }
  | { readonly _tag: "AlreadyImported"; readonly source: AgentSessionImportSource }
  | { readonly _tag: "Duplicate"; readonly source: AgentSessionImportSource }
  | { readonly _tag: "Skipped"; readonly reason: AgentSessionSkipReason };

/** Why a transcript counted as skipped. Empty conversations and duplicates are not counted at all. */
export type AgentSessionSkipReason =
  | "limit"
  | "unreadable"
  | "outside-project"
  | "nothing-to-import";

export class AgentSessionScanner extends Context.Service<
  AgentSessionScanner,
  {
    readonly scan: Effect.Effect<AgentSessionScanResult, AgentSessionScanError>;
    readonly recentThreads: (
      workspaceRoot: string,
      completedSources?: ReadonlyArray<AgentSessionImportSource>,
    ) => Stream.Stream<AgentSessionRecentThread, AgentSessionScanError>;
  }
>()("t3/project/AgentSessionScanner") {}

type AgentSessionSource = AgentSessionProjectCandidate["sources"][number];

interface RawCandidate {
  readonly cwd: string;
  readonly source: AgentSessionSource;
  readonly providerInstanceId: ProviderInstanceId;
  readonly homePath: string;
  readonly threadCount: number;
  readonly lastActiveAtMs: number | null;
  readonly transcripts: ReadonlyArray<{
    readonly filePath: string;
    readonly mtimeMs: number | null;
    readonly projectRoots?: ReadonlyArray<string> | undefined;
    readonly cwd?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly nativeSessionId?: string | undefined;
    readonly nativeStateSourceFilePaths?: ReadonlyArray<string> | undefined;
    readonly title?: string | undefined;
  }>;
}

interface TranscriptCandidate {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly providerInstanceId: ProviderInstanceId;
  readonly homePath: string;
  readonly identity: TranscriptIdentity;
  readonly projectRoots?: ReadonlyArray<string> | undefined;
  readonly cwd?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly nativeSessionId?: string | undefined;
  readonly nativeStateSourceFilePaths?: ReadonlyArray<string> | undefined;
  readonly title?: string | undefined;
}

interface MetadataReadBudget {
  bytesRemaining: number;
  operationsRemaining: number;
  recordsRemaining: number;
  truncated: boolean;
}

function splitOperationBudget(budget: number, count: number): Array<number> {
  return Array.from(
    { length: count },
    (_, index) => Math.floor(budget / count) + (index < budget % count ? 1 : 0),
  );
}

function selectMetadataTranscripts(transcripts: ReadonlyArray<TranscriptCandidate>) {
  const selected: Array<TranscriptCandidate> = [];
  let pending = Array.from(
    Map.groupBy(transcripts, (transcript) => transcript.providerInstanceId).values(),
    (entries) => entries.values(),
  );
  while (pending.length > 0 && selected.length < MAX_TRANSCRIPTS_PER_SOURCE) {
    const nextRound: typeof pending = [];
    for (const iterator of pending) {
      if (selected.length === MAX_TRANSCRIPTS_PER_SOURCE) break;
      const next = iterator.next();
      if (next.done) continue;
      selected.push(next.value);
      nextRound.push(iterator);
    }
    pending = nextRound;
  }
  return selected;
}

function splitTranscriptRecords(contents: string, limit: number): string[] {
  const records = contents.endsWith("\n") ? contents.slice(0, -1) : contents;
  return records.split("\n", limit);
}

function isTextContentBlock(block: typeof TranscriptContentBlock.Type): boolean {
  return block.type === "text" || block.type === "input_text" || block.type === "output_text";
}

const trimBlankLines = (text: string) => text.replace(/^\s*\n/, "").trimEnd();

function extractText(
  content: string | ReadonlyArray<typeof TranscriptContentBlock.Type> | undefined,
): string {
  if (typeof content === "string") return trimBlankLines(content);
  if (content === undefined) return "";
  return content
    .filter(isTextContentBlock)
    .map((block) => trimBlankLines(block.text ?? ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function normalizeTimestamp(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : fallback;
}

function codexTurnId(metadata: unknown): string | null {
  const decoded = decodeCodexTurnMetadata(metadata);
  if (
    Option.isNone(decoded) ||
    typeof decoded.value.turn_id !== "string" ||
    decoded.value.turn_id.trim().length === 0
  ) {
    return null;
  }
  return decoded.value.turn_id;
}

function isHiddenClaudeRecord(record: DecodedTranscriptRecord): boolean {
  return (
    record.isSidechain === true ||
    record.isMeta === true ||
    record.isCompactSummary === true ||
    // Claude flags a message another agent sent mid-turn on the attachment, not the record.
    record.attachment?.isMeta === true
  );
}

// Claude repeats session fields on records that need not be retained.
interface ClaudeFields {
  readonly sessionId: string | undefined;
  readonly title: string | undefined;
  readonly customTitle: string | null;
  readonly model: string | undefined;
}

const emptyClaudeFields: ClaudeFields = {
  sessionId: undefined,
  title: undefined,
  customTitle: null,
  model: undefined,
};

// Claude Code's model name for its own local errors, such as "Invalid API key".
const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";

function foldClaudeFields(fields: ClaudeFields, record: DecodedTranscriptRecord): ClaudeFields {
  if (isHiddenClaudeRecord(record)) return fields;
  const model = record.message?.model?.trim();
  return {
    sessionId: record.sessionId?.trim() || fields.sessionId,
    title: claudeTitle(record.aiTitle) ?? fields.title,
    // Claude flushes the AI title after the user's rename; an empty rename clears it.
    customTitle:
      record.customTitle === undefined
        ? fields.customTitle
        : (claudeTitle(record.customTitle) ?? null),
    // Not a model ID that can be selected when the imported session resumes.
    model: model && model !== CLAUDE_SYNTHETIC_MODEL ? model : fields.model,
  };
}

// Codex records setup context, attached image tags (or the error for an image it
// could not read) and the outcome of `/review` as user text ahead of the real
// request. Skip these leading blocks when deriving a title; imported messages keep them.
const CODEX_TITLE_PREAMBLE =
  /^(?:\s*(?:<(recommended_plugins|environment_context|user_instructions|INSTRUCTIONS|in-app-browser-context|external_codex_apps_open_page|image|user_action)(?:\s[^>]*)?>[\s\S]*?<\/\1>|# AGENTS\.md instructions\b[^\n]*|## My request for Codex:|Codex could not read the local image at `[^`\n]*`:[^\n]*))+/;

// Codex appends an entry per rename; like Codex, the newest nonempty name wins.
function parseCodexThreadNames(contents: string): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const line of contents.split("\n")) {
    const entry = Option.getOrUndefined(decodeCodexSessionIndexEntry(line));
    const name = entry?.thread_name.trim();
    if (entry !== undefined && name) names.set(entry.id, name);
  }
  return names;
}

// A rewound paginated Codex thread continues in a new rollout that inherits a
// byte prefix of the rollout it replaced.
function codexHistoryBase(records: ReadonlyArray<DecodedTranscriptRecord>) {
  const base = Option.getOrUndefined(
    decodeCodexHistoryBase(
      records.find((record) => record.type === "session_meta")?.payload?.history_base,
    ),
  );
  return base !== undefined &&
    Number.isSafeInteger(base.end_byte_offset) &&
    base.end_byte_offset >= 0
    ? base
    : undefined;
}

// Where the run of sticky `block` matches at the start of `text` ends.
function leadingBlocksEnd(text: string, block: RegExp): number {
  let end = 0;
  while (block.test(text)) {
    end = block.lastIndex;
  }
  return end;
}

// Claude Code records its own UI as user turns: slash commands, `!` shell runs and
// their output, task notifications. Keep what the user typed, as they typed it.
function claudeUiOutputEnd(text: string): number {
  return leadingBlocksEnd(
    text,
    /<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>\s*/y,
  );
}

// Shell payloads can print closing tags verbatim, so a complete envelope is
// judged by its outer tags; prose after a quoted block stays visible.
function isClaudeShellOutput(text: string): boolean {
  if (text.startsWith("<bash-stderr>")) return text.endsWith("</bash-stderr>");
  if (!text.startsWith("<bash-stdout>")) return false;
  return (
    text.endsWith("</bash-stdout>") ||
    (text.endsWith("</bash-stderr>") && /<\/bash-stdout>\s*<bash-stderr>/.test(text))
  );
}

const CLAUDE_COMMAND_BLOCK = /<command-(name|message|args)>[\s\S]*?<\/command-\1>\s*/y;

/**
 * A slash command as typed. Its arguments may name the thread; a bare command
 * leaves that to a later prompt. Null for any other text.
 */
function claudeCommand(text: string): { readonly text: string; readonly titleText: string } | null {
  if (!/^<command-(?:name|message)>/.test(text)) return null;
  if (leadingBlocksEnd(text, CLAUDE_COMMAND_BLOCK) !== text.length) return null;
  const name =
    /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim() ||
    `/${/<command-message>([^<]*)<\/command-message>/.exec(text)?.[1]?.trim() ?? ""}`;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? "";
  return { text: args.length === 0 ? name : `${name} ${args}`, titleText: args };
}

// Claude Desktop injects this reminder into sessions without a chosen folder.
const CLAUDE_DESKTOP_SCRATCH_REMINDER =
  /^<system-reminder>\s*The user started this session without choosing a project folder, so your working directory is a scratch workspace the app created for it:[\s\S]*?<\/system-reminder>(?:\r?\n)?/;

/** What a Claude user turn shows the user typed, and the part of it that may name the thread. */
function claudeUserText(text: string): { readonly text: string; readonly titleText: string } {
  const reminder = CLAUDE_DESKTOP_SCRATCH_REMINDER.exec(text);
  if (reminder !== null) {
    const request = text.slice(reminder[0].length);
    return { text: request, titleText: request };
  }
  const outputEnd = claudeUiOutputEnd(text);
  if (
    outputEnd === text.length ||
    // Only Claude writes task notifications, sometimes with trailing markup of its own.
    text.startsWith("<task-notification>") ||
    isClaudeShellOutput(text) ||
    /^\[Request interrupted by user(?: for tool use)?\]$/.test(text)
  ) {
    return { text: "", titleText: "" };
  }
  const shellInput = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(text)?.[1];
  if (shellInput !== undefined) return { text: `!${shellInput}`, titleText: "" };
  return (
    claudeCommand(text) ?? {
      text,
      titleText: text.slice(outputEnd || leadingBlocksEnd(text, CLAUDE_COMMAND_BLOCK)),
    }
  );
}

// Claude Code saves a prompt the user sent during a turn as a queued command, not a user turn.
function claudeRole(record: DecodedTranscriptRecord): "user" | "assistant" | undefined {
  if (record.type === "user" || record.type === "assistant") return record.type;
  return record.type === "attachment" &&
    record.attachment?.type === "queued_command" &&
    record.attachment.commandMode === "prompt"
    ? "user"
    : undefined;
}

function claudeVisibleText(record: DecodedTranscriptRecord) {
  const text = extractText(
    record.type === "attachment" ? record.attachment?.prompt : record.message?.content,
  );
  return claudeRole(record) === "user" ? claudeUserText(text) : { text, titleText: text };
}

/** Saved titles can be the raw markup of a user turn, such as the command that opened the session. */
function claudeTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim();
  if (!trimmed) return undefined;
  return claudeUserText(trimmed).text === trimmed ? trimmed : undefined;
}

// Agent-started sessions wrap the prompt in a `<wake reason=… current-time=…>`
// envelope; title them after the prompt inside it.
const WAKE_ENVELOPE = /^\s*<wake(?:\s[^>]*)?>([\s\S]*?)(?:<\/wake>|$)/;

// Claude records injected reminders, IDE context (the open file or selection)
// and Claude Desktop project context as user text ahead of the real request.
// Skip these leading blocks when deriving a title; imported messages keep them,
// since a user can quote a reminder too.
const CLAUDE_TITLE_PREAMBLE =
  /^(?:\s*(?:<(system-reminder|ide_opened_file|ide_selection)>[\s\S]*?<\/\1>|<project id="chan_[^"\s]+" type="project">(?:[\s\S]*?<\/project>|$)))+/;

// Pi stores `/skill:name request` as the skill file in a `<skill>` block, then the request.
// Same pattern as Pi's own parseSkillBlock.
const PI_SKILL_BLOCK =
  /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

// Pi expands `@file` arguments ahead of the request: text as `<file name="/abs">\n…\n</file>\n`,
// images with an empty body or `[Image …]` hints. Contents are unescaped, so a text file
// ends at its first line that is exactly `</file>`.
const PI_FILE_BLOCK = /<file name="([^"\n]+)">(?:\n[\s\S]*?\n|\[Image[^<]*)?<\/file>(?:\n|$)/y;

function piFilesEnd(text: string): number {
  let end = 0;
  while (true) {
    PI_FILE_BLOCK.lastIndex = end;
    const path = PI_FILE_BLOCK.exec(text)?.[1];
    if (!path || !isAbsolutePath(path)) return end;
    end = PI_FILE_BLOCK.lastIndex;
  }
}

function piRequestText(text: string): string {
  const request = text.slice(piFilesEnd(text));
  const skill = PI_SKILL_BLOCK.exec(request);
  return skill ? skill[2]?.trim() || `/skill:${skill[1]}` : request;
}

// Codex records each `!` shell run as a whole user message in this envelope, and
// recognizes it by the opening tag alone: the output may contain the closing one.
const CODEX_SHELL_COMMAND = /^\s*<user_shell_command>/;

function deriveTitle(source: AgentSessionSource, text: string): string | undefined {
  if (source === "codex" && CODEX_SHELL_COMMAND.test(text)) return undefined;
  const request = (
    source === "codex"
      ? text.replace(CODEX_TITLE_PREAMBLE, "")
      : source === "claudeAgent"
        ? text.replace(CLAUDE_TITLE_PREAMBLE, "")
        : source === "pi"
          ? piRequestText(text)
          : text
  ).replace(WAKE_ENVELOPE, "$1");
  const line = request.trim().split("\n", 1)[0] ?? "";
  return graphemePrefix(line, 100).trim() || undefined;
}

// Antigravity wraps the user's prompt in `<USER_REQUEST>...</USER_REQUEST>` along with metadata.
const ANTIGRAVITY_USER_REQUEST_OPEN = /<USER_REQUEST(?:\s[^>]*)?>/;

function antigravityVisibleText(record: DecodedTranscriptRecord): {
  readonly role: "user" | "assistant";
  readonly text: string;
} | null {
  if (typeof record.content !== "string") return null;
  if (record.type === "USER_INPUT") {
    const open = ANTIGRAVITY_USER_REQUEST_OPEN.exec(record.content);
    const close = open === null ? -1 : record.content.lastIndexOf("</USER_REQUEST>");
    const inner =
      open !== null && close > open.index
        ? record.content.slice(open.index + open[0].length, close)
        : record.content;
    const text = trimBlankLines(inner).trim();
    return text.length > 0 ? { role: "user", text } : null;
  }
  if (record.type === "PLANNER_RESPONSE") {
    const text = trimBlankLines(record.content).trim();
    return text.length > 0 ? { role: "assistant", text } : null;
  }
  return null;
}

// Pi keeps abandoned branches in the file; its active branch runs from the last entry to the root.
function activePiBranch(
  records: ReadonlyArray<DecodedTranscriptRecord>,
): ReadonlyArray<DecodedTranscriptRecord> {
  const entries = records.filter((record) => record.type !== "session");
  const leaf = entries.at(-1);
  // Version 1 sessions predate the tree and are linear.
  if (leaf?.id === undefined) return entries;
  const byId = new Map(
    entries.flatMap((entry) => (entry.id === undefined ? [] : [[entry.id, entry] as const])),
  );
  const branch: Array<DecodedTranscriptRecord> = [];
  for (
    let entry: DecodedTranscriptRecord | undefined = leaf;
    entry !== undefined && branch.length < entries.length;
    entry = entry.parentId ? byId.get(entry.parentId) : undefined
  ) {
    branch.push(entry);
  }
  return branch.toReversed();
}

function isPiConversationRecord(
  record: DecodedTranscriptRecord,
): record is DecodedTranscriptRecord & {
  readonly message: typeof TranscriptMessage.Type & { readonly role: "user" | "assistant" };
} {
  return (
    record.type === "message" &&
    (record.message?.role === "user" || record.message?.role === "assistant")
  );
}

export function parseAgentSessionTranscript(
  input: AgentSessionTranscriptMetadata & {
    readonly contents: string;
  },
  lines = splitTranscriptRecords(input.contents, MAX_IMPORT_RECORDS + 1),
): AgentSessionThread | null {
  if (lines.length > MAX_IMPORT_RECORDS) return null;
  const records = lines.flatMap((line) => Option.toArray(decodeTranscriptRecord(line)));
  const claudeFields =
    input.source === "claudeAgent"
      ? records.reduce(foldClaudeFields, emptyClaudeFields)
      : emptyClaudeFields;
  const thread = parseAgentSessionRecords(input, records, claudeFields, 0);
  return thread === "empty" ? null : thread;
}

function parseAgentSessionRecords(
  input: AgentSessionTranscriptMetadata,
  records: ReadonlyArray<DecodedTranscriptRecord>,
  claudeFields: ClaudeFields,
  droppedMessageCount: number,
): AgentSessionThread | "empty" | null {
  if (input.source === "claudeAgent" && claudeFields.customTitle === CLAUDE_COMPACTION_TITLE)
    return "empty";
  const fallbackTimestamp = DateTime.formatIso(DateTime.makeUnsafe(input.lastActiveAtMs));
  // Claude filenames are session IDs. Codex rollout filenames include extra
  // timestamp text, so only transcript metadata can provide a resumable ID.
  let providerSessionId =
    input.source === "codex"
      ? ""
      : input.source === "pi"
        ? records.find((record) => record.type === "session")?.id?.trim() || input.fallbackSessionId
        : input.source === "antigravity"
          ? input.fallbackSessionId.toLowerCase()
          : (claudeFields.sessionId ?? input.fallbackSessionId);
  // Pi titles a session by its latest session_info on any branch; an empty name clears it.
  const title =
    input.source === "pi"
      ? records.findLast((record) => record.type === "session_info")?.name?.trim() || null
      : input.source === "antigravity"
        ? input.initialTitle?.trim() || null
        : (claudeFields.title ?? null);
  let model = claudeFields.model ?? null;
  let derivedTitle: string | undefined;
  // Names a session whose only request was a bare command, such as `/review`.
  let bareCommandTitle: string | undefined;
  let hasAssistantMessage = false;
  let hasClaudeSyntheticReply = false;
  let hasClaudeModelReply = false;
  let hasCodexSessionId = false;
  const messages: Array<AgentSessionThreadMessage & { readonly codexResponseUser: boolean }> = [];
  let firstUserMessage:
    | (AgentSessionThreadMessage & { readonly codexResponseUser: boolean })
    | undefined;
  const canonicalCodexResponseUserIndices = new Set<number>();
  let canonicalUserTextsInTurn = new Set<string>();
  let responseUsersInTurn: Array<{
    readonly index: number;
    readonly turnId: string;
    readonly text: string;
  }> = [];
  const finishCodexTurn = () => {
    const canonicalTurnIds = new Set(
      responseUsersInTurn.flatMap((responseUser) =>
        canonicalUserTextsInTurn.has(responseUser.text) ? [responseUser.turnId] : [],
      ),
    );
    for (const responseUser of responseUsersInTurn) {
      if (canonicalTurnIds.has(responseUser.turnId)) {
        canonicalCodexResponseUserIndices.add(responseUser.index);
      }
    }
    canonicalUserTextsInTurn = new Set();
    responseUsersInTurn = [];
  };
  if (input.source === "codex") {
    let recordIndex = -1;
    for (const record of records) {
      recordIndex += 1;
      if (
        record.type === "response_item" &&
        record.payload?.type === "message" &&
        record.payload.role === "assistant"
      ) {
        finishCodexTurn();
        continue;
      }
      if (record.type === "event_msg" && record.payload?.type === "user_message") {
        const text = record.payload.message?.trim() ?? "";
        if (text.length > 0) canonicalUserTextsInTurn.add(text);
        continue;
      }
      if (
        record.type === "response_item" &&
        record.payload?.type === "message" &&
        record.payload.role === "user"
      ) {
        const turnId = codexTurnId(record.payload.internal_chat_message_metadata_passthrough);
        const text = extractText(record.payload.content);
        if (turnId !== null && text.length > 0) {
          responseUsersInTurn.push({ index: recordIndex, turnId, text: text.trim() });
        }
      }
    }
    finishCodexTurn();
  }

  let conversationMessageCount = 0;
  const retainMessage = (
    message: AgentSessionThreadMessage & { readonly codexResponseUser: boolean },
    titleText = message.text,
  ) => {
    if (firstUserMessage === undefined && message.role === "user") {
      firstUserMessage = message;
    }
    if (derivedTitle === undefined && message.role === "user") {
      derivedTitle = deriveTitle(input.source, titleText);
      bareCommandTitle ??= deriveTitle(input.source, message.text);
    }
    hasAssistantMessage ||= message.role === "assistant";
    conversationMessageCount += 1;
    messages.push(message);
    if (messages.length > MAX_IMPORTED_MESSAGES) messages.shift();
  };

  const hasMatchingCodexEventInTurn = (text: string) => {
    const comparisonText = text.trim();
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role === "assistant") return false;
      if (
        message?.role === "user" &&
        !message.codexResponseUser &&
        message.text.trim() === comparisonText
      ) {
        return true;
      }
    }
    return false;
  };

  let recordIndex = -1;
  for (const record of input.source === "pi" ? activePiBranch(records) : records) {
    recordIndex += 1;
    if (input.source === "antigravity") {
      if (record.model?.trim()) model = record.model.trim();
      const visible = antigravityVisibleText(record);
      if (visible === null) continue;
      retainMessage({
        role: visible.role,
        text: visible.text,
        createdAt: normalizeTimestamp(record.created_at, fallbackTimestamp),
        codexResponseUser: false,
      });
      continue;
    }
    if (input.source === "pi") {
      if (!isPiConversationRecord(record)) continue;
      const text = extractText(record.message.content);
      if (text.length === 0) continue;
      retainMessage({
        role: record.message.role,
        text,
        createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
        codexResponseUser: false,
      });
      continue;
    }
    if (input.source === "claudeAgent") {
      const role = claudeRole(record);
      if (isHiddenClaudeRecord(record) || role === undefined) continue;
      const { text, titleText } = claudeVisibleText(record);
      if (text.length === 0) continue;
      if (role === "assistant") {
        if (record.message?.model?.trim() === CLAUDE_SYNTHETIC_MODEL)
          hasClaudeSyntheticReply = true;
        else hasClaudeModelReply = true;
      }
      retainMessage(
        {
          role,
          text,
          createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
          codexResponseUser: false,
        },
        titleText,
      );
      continue;
    }

    if (record.type === "session_meta") {
      const sessionId = record.payload?.id?.trim() || record.payload?.session_id?.trim();
      if (!hasCodexSessionId && sessionId) {
        providerSessionId = sessionId;
        hasCodexSessionId = true;
      }
      continue;
    }
    if (record.type === "turn_context" && record.payload?.model?.trim()) {
      model = record.payload.model.trim();
      continue;
    }
    if (record.type === "event_msg" && record.payload?.type === "user_message") {
      const text = record.payload.message ?? "";
      if (text.trim().length === 0) continue;
      // Codex can duplicate prompts across formats; remove only matching response copies.
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message?.role === "assistant") break;
        if (message?.codexResponseUser === true && message.text.trim() === text.trim()) {
          if (firstUserMessage === message) firstUserMessage = undefined;
          messages.splice(index, 1);
          conversationMessageCount -= 1;
          break;
        }
      }
      retainMessage({
        role: "user",
        text,
        createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
        codexResponseUser: false,
      });
      continue;
    }
    if (
      record.type !== "response_item" ||
      record.payload?.type !== "message" ||
      (record.payload.role !== "user" && record.payload.role !== "assistant")
    ) {
      continue;
    }

    const extractedText = extractText(record.payload.content);
    if (extractedText.length === 0) continue;
    if (record.payload.role === "user" && canonicalCodexResponseUserIndices.has(recordIndex)) {
      continue;
    }
    if (record.payload.role === "user" && hasMatchingCodexEventInTurn(extractedText)) {
      continue;
    }
    retainMessage({
      role: record.payload.role,
      text: extractedText,
      createdAt: normalizeTimestamp(record.timestamp, fallbackTimestamp),
      codexResponseUser: record.payload.role === "user",
    });
  }

  if (messages.length === 0 && droppedMessageCount === 0) return "empty";
  const visibleMessages = messages.map(
    ({ codexResponseUser: _codexResponseUser, ...message }) => message,
  );
  if (
    providerSessionId.trim().length === 0 ||
    firstUserMessage === undefined ||
    // A Claude session of bare commands such as `/clear` that no reply followed did nothing.
    (input.source === "claudeAgent" && derivedTitle === undefined && !hasAssistantMessage) ||
    // Nor did one whose only replies are Claude Code's own errors.
    (input.source === "claudeAgent" &&
      droppedMessageCount === 0 &&
      hasClaudeSyntheticReply &&
      !hasClaudeModelReply)
  ) {
    return null;
  }
  const firstUserMessageRetained = messages.includes(firstUserMessage);
  const { codexResponseUser: _codexResponseUser, ...visibleFirstUserMessage } = firstUserMessage;
  const retainedMessages = firstUserMessageRetained
    ? visibleMessages
    : [visibleFirstUserMessage, ...visibleMessages.slice(-(MAX_IMPORTED_MESSAGES - 1))];

  return {
    source: input.source,
    providerInstanceId: input.providerInstanceId,
    providerSessionId,
    ...(input.source === "antigravity" && input.nativeSessionId !== undefined
      ? { nativeSessionId: input.nativeSessionId }
      : {}),
    ...(input.source === "antigravity" && input.nativeStateSourceFilePaths !== undefined
      ? { nativeStateSourceFilePaths: input.nativeStateSourceFilePaths }
      : {}),
    title:
      claudeFields.customTitle ?? title ?? derivedTitle ?? bareCommandTitle ?? "Imported thread",
    model,
    createdAt: retainedMessages[0]?.createdAt ?? fallbackTimestamp,
    updatedAt: fallbackTimestamp,
    messages: retainedMessages,
    omittedMessageCount: conversationMessageCount + droppedMessageCount - retainedMessages.length,
  };
}

const nonBlankCwd = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

function extractDecodedCwd(record: DecodedTranscriptRecord): string | null {
  // A recorded working directory is a literal path, not a pasted form value.
  return nonBlankCwd(record.cwd) ?? nonBlankCwd(record.payload?.cwd);
}

function shouldRetainDecodedRecord(
  source: AgentSessionSource,
  record: DecodedTranscriptRecord,
): boolean {
  // Any Pi entry can be a link on the active branch.
  if (source === "pi") return true;
  if (source === "antigravity") {
    return (
      antigravityVisibleText(record) !== null ||
      (record.type === "PLANNER_RESPONSE" && (record.model?.trim().length ?? 0) > 0)
    );
  }
  if (source === "claudeAgent") {
    if (isHiddenClaudeRecord(record) || claudeRole(record) === undefined) {
      return false;
    }
    // Same rule as the parser, so Claude Code's own output never takes a history window slot.
    return claudeVisibleText(record).text.length > 0;
  }
  if (extractDecodedCwd(record) !== null) return true;
  return (
    record.type === "session_meta" ||
    record.type === "turn_context" ||
    (record.type === "event_msg" && record.payload?.type === "user_message") ||
    (record.type === "response_item" &&
      record.payload?.type === "message" &&
      (record.payload.role === "user" || record.payload.role === "assistant"))
  );
}

// The import shows only the first user message and the latest messages, so a
// long Claude session holds just those and counts the rest as dropped.
function createClaudeHistoryWindow() {
  const recent: Array<{ readonly record: DecodedTranscriptRecord; readonly bytes: number }> = [];
  let firstUser: DecodedTranscriptRecord | undefined;
  let droppedMessageCount = 0;
  return {
    // Takes a record shouldRetainDecodedRecord kept; returns the bytes it released.
    push: (record: DecodedTranscriptRecord, bytes: number): number => {
      if (firstUser === undefined && claudeRole(record) === "user") firstUser = record;
      recent.push({ record, bytes });
      if (recent.length <= MAX_IMPORTED_MESSAGES) return 0;
      const evicted = recent.shift();
      if (evicted === undefined || evicted.record === firstUser) return 0;
      droppedMessageCount += 1;
      return evicted.bytes;
    },
    records: () => {
      const held = recent.map((entry) => entry.record);
      return firstUser === undefined || held.includes(firstUser) ? held : [firstUser, ...held];
    },
    droppedMessageCount: () => droppedMessageCount,
  };
}

function normalizeForWorktreeMatch(value: string, caseFold: boolean): string {
  const normalized = `${value.replaceAll("\\", "/")}/`;
  return caseFold ? normalized.toLowerCase() : normalized;
}

function isT3ManagedWorktree(
  candidatePath: string,
  worktreesDir: string,
  caseFold: boolean,
): boolean {
  const normalized = normalizeForWorktreeMatch(candidatePath, caseFold);
  return (
    normalized.startsWith(normalizeForWorktreeMatch(worktreesDir, caseFold)) ||
    normalized.includes("/.t3/worktrees/")
  );
}

const MAX_NATIVE_METADATA_RECORD_BYTES = 4 * 1024;
// Below the streaming reader's depth limit, so a record it rejects never reaches JSON.parse.
const MAX_NATIVE_METADATA_RECORD_CONTAINERS = 128;
const metadataRecordDecoder = new TextDecoder();

/**
 * Parses a short complete metadata record natively when the streaming reader would see the
 * same value, or returns undefined to defer to it. Escapes, a repeated cwd key and
 * `__proto__` are the cases where the two can disagree.
 */
function parseShortMetadataRecord(bytes: Uint8Array): { readonly value: unknown } | undefined {
  if (bytes.byteLength > MAX_NATIVE_METADATA_RECORD_BYTES) return undefined;
  let containers = 0;
  for (const byte of bytes) {
    if ((byte === 0x7b || byte === 0x5b) && ++containers > MAX_NATIVE_METADATA_RECORD_CONTAINERS) {
      return undefined;
    }
  }
  const text = metadataRecordDecoder.decode(bytes);
  const cwdKey = text.indexOf('"cwd"');
  if (
    text.includes("\\u") ||
    text.includes('"__proto__"') ||
    (cwdKey !== -1 && text.includes('"cwd"', cwdKey + 1))
  ) {
    return undefined;
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

// false stops metadata scanning for an excluded rollout, even if later records contain a cwd.
function extractCwd(parsed: unknown, source: AgentSessionSource): string | null | false {
  if (typeof parsed !== "object" || parsed === null) return null;

  const record = parsed as Record<string, unknown>;
  if (source === "pi") {
    return record.type === "session" ? nonBlankCwd(record.cwd) : null;
  }
  if (typeof record.cwd === "string" && record.cwd.trim().length > 0) {
    return record.cwd;
  }
  const payload = record.payload;
  if (typeof payload === "object" && payload !== null) {
    if (source === "codex" && record.type === "session_meta") {
      const sessionSource = (payload as Record<string, unknown>).source;
      if (
        typeof sessionSource === "object" &&
        sessionSource !== null &&
        !Array.isArray(sessionSource) &&
        (Object.hasOwn(sessionSource, "subagent") || Object.hasOwn(sessionSource, "subAgent"))
      ) {
        return false;
      }
    }
    const nested = (payload as Record<string, unknown>).cwd;
    if (typeof nested === "string" && nested.trim().length > 0) {
      return nested;
    }
  }
  return null;
}

function transcriptIdentity(filePath: string, stats: FileSystem.File.Info) {
  return {
    filePath,
    size: Number(stats.size),
    mtimeMs: Option.match(stats.mtime, { onNone: () => null, onSome: (date) => date.getTime() }),
    device: Number(stats.dev),
    inode: Option.match(stats.ino, { onNone: () => null, onSome: String }),
    birthtimeMs: Option.match(stats.birthtime, {
      onNone: () => null,
      onSome: (date) => date.getTime(),
    }),
  };
}

type TranscriptIdentity = Pick<
  AgentSessionImportSource,
  "filePath" | "size" | "mtimeMs" | "device" | "inode" | "birthtimeMs"
>;

const fileIdKey = (inode: TranscriptIdentity["inode"]) => (inode === null ? null : String(inode));

function sameTranscriptIdentity(left: TranscriptIdentity, right: TranscriptIdentity): boolean {
  // Unsafe legacy numbers may already have lost file ID precision.
  if (
    (typeof left.inode === "number" && !Number.isSafeInteger(left.inode)) ||
    (typeof right.inode === "number" && !Number.isSafeInteger(right.inode))
  ) {
    return false;
  }
  return (
    left.filePath === right.filePath &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.device === right.device &&
    fileIdKey(left.inode) === fileIdKey(right.inode) &&
    left.birthtimeMs === right.birthtimeMs
  );
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  // Concurrent client imports must not hold multiple selected-history budgets.
  const importReadLock = yield* Semaphore.make(1);
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const configuredT3Dirs = {
    baseDir: path.resolve(serverConfig.baseDir),
    worktreesDir: path.resolve(serverConfig.worktreesDir),
  };
  // Resolved candidates are compared with T3's folders as resolved too, so a symlinked base still matches.
  const realPathOf = (directory: string) =>
    fileSystem.realPath(directory).pipe(Effect.orElseSucceed(() => directory));
  const realT3Dirs = {
    baseDir: yield* realPathOf(configuredT3Dirs.baseDir),
    worktreesDir: yield* realPathOf(configuredT3Dirs.worktreesDir),
  };
  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";
  const foldWorktreeCase = isWindows;
  const hostEnvironment = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  // `/private/tmp` is what macOS reports for sessions started in `/tmp`.
  const excludedProjectRoots = new Set(
    [homeDir, NodeOS.tmpdir(), "/tmp", "/private/tmp"].map((directory) =>
      normalizeProjectPathForComparison(path.resolve(directory)),
    ),
  );
  const excludedProjectAncestors = [
    path.join(homeDir, "Downloads"),
    path.join(homeDir, "Documents", "Codex"),
  ];

  const isScratchPath = (candidatePath: string) =>
    excludedProjectRoots.has(normalizeProjectPathForComparison(candidatePath)) ||
    excludedProjectAncestors.some((ancestor) =>
      normalizeForWorktreeMatch(candidatePath, foldWorktreeCase).startsWith(
        normalizeForWorktreeMatch(ancestor, foldWorktreeCase),
      ),
    );
  const isT3OwnedPath = (candidatePath: string, t3Dirs = configuredT3Dirs) =>
    normalizeForWorktreeMatch(candidatePath, foldWorktreeCase).startsWith(
      normalizeForWorktreeMatch(t3Dirs.baseDir, foldWorktreeCase),
    ) || isT3ManagedWorktree(candidatePath, t3Dirs.worktreesDir, foldWorktreeCase);
  // Scratch roots are never discovered, but one the user added as a project imports like any other.
  const isExcludedProjectPath = (
    candidatePath: string,
    explicitRoots: ReadonlySet<string>,
    t3Dirs = configuredT3Dirs,
  ) =>
    (isScratchPath(candidatePath) &&
      !explicitRoots.has(normalizeProjectPathForComparison(candidatePath))) ||
    isT3OwnedPath(candidatePath, t3Dirs);

  /** Reads the stored projects once per operation, with the comparison keys of their roots. */
  const listProjects = Effect.fn("AgentSessionScanner.listProjects")(function* () {
    const projects = yield* projectStore
      .listShells()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    const roots = new Set<string>();
    for (const project of projects) {
      const root = path.resolve(expandHomePath(project.workspaceRoot, homeDir));
      roots.add(normalizeProjectPathForComparison(root));
      // The symlink re-checks compare real paths: a project may link to home, and macOS keeps /tmp at /private/tmp.
      roots.add(normalizeProjectPathForComparison(yield* realPathOf(root)));
    }
    return { projects, roots };
  });

  const listDirectory = (directory: string, contents: "folders" | "files" | "pi" = "files") =>
    fileSystem.readDirectoryEntries(directory).pipe(
      Effect.map((entries) => {
        if (contents === "folders") return directoryCandidateNames(entries);
        return entries
          .filter(({ name, type }) =>
            contents === "pi" ? type !== "File" || name.endsWith(".jsonl") : type !== "Directory",
          )
          .map(({ name }) => name);
      }),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );

  const statOption = (target: string) =>
    fileSystem.stat(target).pipe(Effect.asSome, Effect.orElseSucceed(Option.none));
  const isCanonicalPath = (target: string) =>
    fileSystem.realPath(target).pipe(
      Effect.map(
        (realPath) =>
          normalizeProjectPathForComparison(realPath) ===
          normalizeProjectPathForComparison(path.resolve(target)),
      ),
      Effect.orElseSucceed(() => false),
    );

  const transcriptChunkReader = Effect.fn("AgentSessionScanner.transcriptChunkReader")(function* (
    file: FileSystem.File,
    filePath: string,
  ) {
    if (!isCompressedTranscript(filePath)) return (size: number) => file.readAlloc(size);
    const pull = yield* Stream.toPull(
      fileSystem
        .stream(filePath)
        .pipe(NodeStream.pipeThroughSimple(() => NodeZlib.createZstdDecompress())),
    );
    let pending: Array<Uint8Array> = [];
    let done = false;
    // Untraced: called once per chunk inside the caller's traced read.
    return Effect.fnUntraced(function* (size: number) {
      while (pending.length === 0) {
        if (done) return Option.none<Uint8Array>();
        const next = yield* pull.pipe(Pull.catchDone(() => Effect.undefined));
        if (next === undefined) done = true;
        else pending = [...next];
      }
      const chunk = pending.shift();
      if (chunk === undefined) return Option.none<Uint8Array>();
      if (chunk.byteLength > size) pending.unshift(chunk.subarray(size));
      return Option.some(chunk.subarray(0, size));
    });
  });

  const directoryIdentity = Effect.fn("AgentSessionScanner.directoryIdentity")(function* (
    target: string,
    knownStats?: FileSystem.File.Info,
  ) {
    const resolved = path.resolve(target);
    const stats = knownStats === undefined ? yield* statOption(resolved) : Option.some(knownStats);
    if (Option.isSome(stats) && Option.isSome(stats.value.ino) && stats.value.ino.value > 0n) {
      return `inode:${stats.value.dev}:${stats.value.ino.value}`;
    }
    const realPath = yield* fileSystem
      .realPath(resolved)
      .pipe(Effect.orElseSucceed(() => resolved));
    return `path:${normalizeProjectPathForComparison(realPath)}`;
  });

  /** Stats a directory that may be offered as a project, or none when it is missing or excluded. */
  const projectDirectoryStats = Effect.fn("AgentSessionScanner.projectDirectoryStats")(function* (
    directory: string,
    explicitRoots: ReadonlySet<string>,
  ) {
    if (isExcludedProjectPath(directory, explicitRoots)) {
      return Option.none<FileSystem.File.Info>();
    }
    const stats = yield* statOption(directory);
    if (Option.isNone(stats) || stats.value.type !== "Directory") return Option.none();
    const realPath = yield* fileSystem
      .realPath(directory)
      .pipe(Effect.orElseSucceed(() => directory));
    // Symlinks can disguise excluded worktree paths; re-check their targets.
    return isExcludedProjectPath(realPath, explicitRoots, realT3Dirs) ? Option.none() : stats;
  });

  // Paths whose own read outlived the deadline, mapped to when they may be read
  // again. Without this every later scan would wait out the deadline again for
  // each phase that touches them.
  const blockedGitFilePaths = new Map<string, number>();

  /** Reads small files without the libuv pool; "" when missing, unreadable or blocked. */
  const readGitFiles = Effect.fn("AgentSessionScanner.readGitFiles")(function* (
    filePaths: ReadonlyArray<string>,
  ) {
    const unique = Array.from(new Set(filePaths));
    const now = yield* Clock.currentTimeMillis;
    const contents = yield* Effect.forEach(
      unique,
      (filePath) => {
        // No privacy prompts or FIFOs to block open() here.
        if (isWindows) {
          return fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
        }
        if ((blockedGitFilePaths.get(filePath) ?? 0) > now) return Effect.succeed("");
        blockedGitFilePaths.delete(filePath);
        return processRunner
          .run({
            command: "cat",
            args: ["--", filePath],
            timeout: GIT_FILE_READ_DEADLINE,
            timeoutBehavior: "timedOutResult",
            maxOutputBytes: MAX_GIT_FILE_BYTES,
            outputMode: "truncate",
          })
          .pipe(
            Effect.map((result) => {
              if (result.timedOut) {
                if (blockedGitFilePaths.size >= MAX_BLOCKED_GIT_FILE_PATHS) {
                  blockedGitFilePaths.delete(blockedGitFilePaths.keys().next().value!);
                }
                blockedGitFilePaths.set(filePath, now + BLOCKED_GIT_FILE_RETRY_MS);
              }
              return result.code === 0 ? result.stdout : "";
            }),
            Effect.orElseSucceed(() => ""),
          );
      },
      { concurrency: isWindows ? 1 : GIT_FILE_READ_CONCURRENCY },
    );
    return new Map(unique.map((filePath, index) => [filePath, contents[index]!]));
  });

  /** Reads every directory's git identity in three phases of concurrent reads. */
  const readGitIdentities = Effect.fn("AgentSessionScanner.readGitIdentities")(function* (
    directories: ReadonlyArray<string>,
  ) {
    type GitIdentity =
      | { readonly _tag: "Repository"; readonly git: AgentSessionProjectGit | null }
      | {
          readonly _tag: "Worktree";
          readonly gitDir: string;
          readonly mainCheckout: string | null;
          readonly git: AgentSessionProjectGit | null;
        }
      | { readonly _tag: "NotGit" };
    const identities = new Map<string, GitIdentity>();
    const repositories: Array<{
      directory: string;
      gitDir: string;
      worktreeGitDir: string | null;
    }> = [];
    const pointers: Array<{ directory: string; gitPath: string }> = [];
    for (const directory of directories) {
      const gitPath = path.join(directory, ".git");
      const gitStats = yield* statOption(gitPath);
      if (Option.isNone(gitStats)) identities.set(directory, { _tag: "NotGit" });
      else if (gitStats.value.type === "Directory") {
        repositories.push({ directory, gitDir: gitPath, worktreeGitDir: null });
      } else pointers.push({ directory, gitPath });
    }

    const pointerTexts = yield* readGitFiles(pointers.map(({ gitPath }) => gitPath));
    const linkedWorktrees: Array<{ directory: string; gitDir: string }> = [];
    for (const { directory, gitPath } of pointers) {
      const target = parseGitfileTarget(pointerTexts.get(gitPath) ?? "");
      if (target === undefined) {
        identities.set(directory, { _tag: "NotGit" });
        continue;
      }
      const gitDir = path.resolve(directory, target);
      if (/[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(gitDir)) {
        linkedWorktrees.push({ directory, gitDir });
      } else repositories.push({ directory, gitDir, worktreeGitDir: null });
    }

    const commonDirTexts = yield* readGitFiles(
      linkedWorktrees.map(({ gitDir }) => path.join(gitDir, "commondir")),
    );
    for (const { directory, gitDir } of linkedWorktrees) {
      const commonDir = (commonDirTexts.get(path.join(gitDir, "commondir")) ?? "").trim();
      if (commonDir.length === 0) {
        identities.set(directory, { _tag: "Worktree", gitDir, mainCheckout: null, git: null });
      } else
        repositories.push({
          directory,
          gitDir: path.resolve(gitDir, commonDir),
          worktreeGitDir: gitDir,
        });
    }

    const configTexts = yield* readGitFiles(
      repositories.map(({ gitDir }) => path.join(gitDir, "config")),
    );
    for (const { directory, gitDir, worktreeGitDir } of repositories) {
      const configText = configTexts.get(path.join(gitDir, "config")) ?? "";
      const originUrl = parseOriginUrlFromGitConfig(configText);
      const git: AgentSessionProjectGit = {
        remoteKey:
          originUrl === null ? null : sourceControlDefinitions.repositoryKeyFromRemote(originUrl),
        repository: repositoryPathFromRemoteUrl(originUrl),
      };
      // Bare repositories have no main checkout, so offer their linked worktrees independently.
      if (worktreeGitDir !== null && !isBareGitConfig(configText)) {
        identities.set(directory, {
          _tag: "Worktree",
          gitDir: worktreeGitDir,
          // Only a common dir named .git sits inside its main checkout, and an
          // unreadable config can't rule out a bare repository.
          mainCheckout:
            configText.length > 0 && path.basename(gitDir) === ".git" ? path.dirname(gitDir) : null,
          git,
        });
        continue;
      }
      identities.set(directory, { _tag: "Repository", git });
    }
    return identities;
  });

  /** Maps each directory to the project it counts toward: a linked worktree counts toward its main checkout. */
  const resolveDirectoryProjects = Effect.fn("AgentSessionScanner.resolveDirectoryProjects")(
    function* (resolvedDirectories: ReadonlyArray<string>, explicitRoots: ReadonlySet<string>) {
      // Stat every directory first so one batch reads all git identities.
      const directories = new Map<string, Option.Option<FileSystem.File.Info>>();
      for (const resolved of resolvedDirectories) {
        if (directories.has(resolved)) continue;
        directories.set(resolved, yield* projectDirectoryStats(resolved, explicitRoots));
      }
      const directoryGitIdentities = yield* readGitIdentities(
        Array.from(directories).flatMap(([directory, stats]) =>
          Option.isSome(stats) ? [directory] : [],
        ),
      );
      const projects = new Map<
        string,
        {
          readonly key: string;
          readonly path: string;
          readonly git: AgentSessionProjectGit | null;
          readonly worktreeGitDir: string | null;
        } | null
      >();
      for (const [resolved, stats] of directories) {
        const gitIdentity = directoryGitIdentities.get(resolved);
        if (Option.isNone(stats) || gitIdentity === undefined) {
          projects.set(resolved, null);
        } else if (gitIdentity._tag === "Worktree") {
          const { mainCheckout } = gitIdentity;
          const mainStats =
            mainCheckout === null
              ? Option.none()
              : yield* projectDirectoryStats(mainCheckout, explicitRoots);
          projects.set(
            resolved,
            mainCheckout !== null && Option.isSome(mainStats)
              ? {
                  key: yield* directoryIdentity(mainCheckout, mainStats.value),
                  path: mainCheckout,
                  git: gitIdentity.git,
                  worktreeGitDir: gitIdentity.gitDir,
                }
              : null,
          );
        } else {
          projects.set(resolved, {
            key: yield* directoryIdentity(resolved, stats.value),
            path: resolved,
            git: gitIdentity._tag === "Repository" ? gitIdentity.git : null,
            worktreeGitDir: null,
          });
        }
      }
      return projects;
    },
  );

  const readCwd = Effect.fn("AgentSessionScanner.readCwd")(function* (
    source: AgentSessionSource,
    transcript: TranscriptCandidate,
    budget: MetadataReadBudget,
  ) {
    if (transcript.identity.size === 0) return null;
    if (
      budget.bytesRemaining === 0 ||
      budget.operationsRemaining < 2 ||
      budget.recordsRemaining === 0
    ) {
      budget.truncated = true;
      return null;
    }
    budget.operationsRemaining -= 1;
    return yield* Effect.scoped(
      fileSystem.open(transcript.filePath, { flag: "r" }).pipe(
        Effect.flatMap((file) =>
          Effect.gen(function* () {
            const readChunk = yield* transcriptChunkReader(file, transcript.filePath);
            const size = isCompressedTranscript(transcript.filePath)
              ? Number.POSITIVE_INFINITY
              : transcript.identity.size;
            let bytesRead = 0;
            let recordsRead = 0;
            let selectedBytes = 0;
            const reserveSelected = (bytes: number) => {
              selectedBytes += bytes;
              if (selectedBytes > MAX_TRANSCRIPT_SCAN_BYTES) {
                throw new TranscriptJsonLimitError({
                  message: "Transcript cwd fields exceed the scan limit",
                });
              }
            };
            // Claude writes cwd before message, so a record with a large image need not be read to its end.
            // Pi uses a small header, which must be complete before its cwd is trusted.
            let topLevelCwd: string | null = null;
            const createReader = () =>
              createTranscriptJsonReader(reserveSelected, selectCwdPath, {
                onTopLevelString: (key, value) => {
                  if (source !== "pi" && key === "cwd" && value.trim().length > 0) {
                    topLevelCwd ??= value;
                  }
                },
              });
            const createRecordReader = () => ({
              reader: createReader(),
              decoder: new TextDecoder(),
            });
            // Built on demand: short complete records parse natively and never need one.
            let record: ReturnType<typeof createRecordReader> | undefined;
            let recordStarted = false;
            const reserveRecord = () => {
              if (
                recordsRead === MAX_METADATA_RECORDS_PER_TRANSCRIPT ||
                budget.recordsRemaining === 0
              ) {
                budget.truncated = true;
                return false;
              }
              recordsRead += 1;
              budget.recordsRemaining -= 1;
              return true;
            };
            const finishRecord = () => {
              let value: unknown;
              if (record !== undefined) {
                record.reader.write(record.decoder.decode());
                value = record.reader.finish();
              }
              record = undefined;
              recordStarted = false;
              selectedBytes = 0;
              return extractCwd(value, source);
            };
            const scanChunk = (chunk: Uint8Array): string | false | null | undefined => {
              let start = 0;
              while (start < chunk.byteLength) {
                const newline = chunk.indexOf(10, start);
                const end = newline === -1 ? chunk.byteLength : newline;
                if (!recordStarted && newline !== -1 && end > start) {
                  const parsed = parseShortMetadataRecord(chunk.subarray(start, end));
                  if (parsed !== undefined) {
                    if (!reserveRecord()) return null;
                    const cwd = extractCwd(parsed.value, source);
                    if (cwd !== null) return cwd;
                    start = newline + 1;
                    continue;
                  }
                }
                if (end > start) {
                  recordStarted = true;
                  record ??= createRecordReader();
                  record.reader.write(
                    record.decoder.decode(chunk.subarray(start, end), { stream: true }),
                  );
                  if (topLevelCwd !== null) return reserveRecord() ? topLevelCwd : null;
                }
                if (newline === -1) return undefined;
                if (!reserveRecord()) return null;
                const cwd = finishRecord();
                if (cwd !== null) return cwd;
                start = newline + 1;
              }
              return undefined;
            };
            const parse = <A>(f: () => A) =>
              Effect.try({
                try: f,
                catch: (cause) =>
                  new TranscriptParseError({ filePath: transcript.filePath, cause }),
              });
            const readLastRecord = () =>
              !recordStarted || !reserveRecord() ? null : finishRecord();

            const maxBytes = Math.min(MAX_TRANSCRIPT_SCAN_BYTES, size);
            while (bytesRead < maxBytes) {
              if (budget.bytesRemaining === 0 || budget.operationsRemaining === 0) {
                budget.truncated = true;
                return null;
              }
              const readSize = Math.min(
                METADATA_READ_BYTES,
                maxBytes - bytesRead,
                budget.bytesRemaining,
              );
              budget.operationsRemaining -= 1;
              budget.bytesRemaining -= readSize;
              const next = yield* readChunk(readSize);
              if (Option.isNone(next)) {
                return yield* parse(readLastRecord);
              }

              bytesRead += next.value.byteLength;
              const result = yield* parse(() => scanChunk(next.value));
              if (result !== undefined) return result;
            }

            if (bytesRead < size) {
              budget.truncated = true;
              return null;
            }
            return yield* parse(readLastRecord);
          }),
        ),
      ),
    ).pipe(Effect.orElseSucceed(() => null));
  });

  const readTranscript = Effect.fn("AgentSessionScanner.readTranscript")(function* (
    filePath: string,
    expected: ReturnType<typeof transcriptIdentity>,
    source: AgentSessionSource,
    decompressionBudget: { bytesRemaining: number },
    prefix?: { readonly endByteOffset: number; readonly historyBytes: number },
  ) {
    const compressed = isCompressedTranscript(filePath);
    const readToEnd = compressed && prefix === undefined;
    const readBytes =
      prefix?.endByteOffset ??
      (compressed
        ? Math.min(MAX_IMPORTED_TRANSCRIPT_BYTES, decompressionBudget.bytesRemaining)
        : expected.size);
    if ((!compressed && readBytes > expected.size) || readBytes > MAX_IMPORTED_TRANSCRIPT_BYTES) {
      return null;
    }

    return yield* Effect.scoped(
      fileSystem.open(filePath, { flag: "r" }).pipe(
        Effect.flatMap((file) =>
          Effect.gen(function* () {
            if (source === "antigravity" && !(yield* isCanonicalPath(filePath))) return null;
            if (!sameTranscriptIdentity(expected, transcriptIdentity(filePath, yield* file.stat))) {
              return null;
            }
            const readChunk = yield* transcriptChunkReader(file, filePath);
            const records: Array<DecodedTranscriptRecord> = [];
            const claudeHistory = createClaudeHistoryWindow();
            let cwd = Option.none<string>();
            let claudeFields = emptyClaudeFields;
            let antigravityRecordType: string | undefined;
            let historyBytes = prefix?.historyBytes ?? 0;
            let recordBytes = 0;
            let bytesRead = 0;
            const reserve = (bytes: number) => {
              recordBytes += bytes;
              const deferAntigravityHistoryBudget =
                source === "antigravity" &&
                (antigravityRecordType === undefined ||
                  (antigravityRecordType !== "USER_INPUT" &&
                    antigravityRecordType !== "PLANNER_RESPONSE"));
              const limit = deferAntigravityHistoryBudget
                ? MAX_IMPORT_HISTORY_BYTES * 2
                : MAX_IMPORT_HISTORY_BYTES;
              const used = deferAntigravityHistoryBudget ? recordBytes : historyBytes + recordBytes;
              if (used > limit) {
                throw new TranscriptJsonLimitError({
                  message: "Transcript selected history exceeds the 32 MiB memory budget",
                });
              }
            };
            const createReader = () =>
              createTranscriptJsonReader(
                reserve,
                (jsonPath, kind) =>
                  selectTranscriptPath(jsonPath) &&
                  // content/created_at/model are Antigravity record fields;
                  // other providers' records must not assemble (or charge
                  // the history budget for) a same-named top-level value.
                  (source === "antigravity"
                    ? jsonPath[0] !== "content" ||
                      (kind === "string" &&
                        (antigravityRecordType === undefined ||
                          antigravityRecordType === "USER_INPUT" ||
                          antigravityRecordType === "PLANNER_RESPONSE"))
                    : jsonPath[0] !== "content" &&
                      jsonPath[0] !== "created_at" &&
                      jsonPath[0] !== "model"),
                {
                  onTopLevelString: (key, value) => {
                    if (source === "antigravity" && key === "type") {
                      antigravityRecordType = value;
                    }
                  },
                },
              );
            let reader = createReader();
            let decoder = new TextDecoder();
            let recordStarted = false;

            const finishRecord = () => {
              reader.write(decoder.decode());
              const value = reader.finish();
              if (source === "pi" && Option.isNone(cwd)) {
                cwd = Option.fromNullOr(extractCwd(value, source) || null);
              }
              const decoded = decodeTranscriptValue(value);
              if (Option.isNone(decoded) && source === "pi") {
                // Pi accepts messages this schema rejects, such as null content; keep their tree links.
                records.push(...Option.toArray(decodePiEntryLinks(value)));
              } else if (Option.isSome(decoded)) {
                if (source !== "pi" && Option.isNone(cwd)) {
                  cwd = Option.fromNullOr(extractDecodedCwd(decoded.value));
                }
                if (source === "claudeAgent") {
                  claudeFields = foldClaudeFields(claudeFields, decoded.value);
                }
                if (shouldRetainDecodedRecord(source, decoded.value)) {
                  if (source === "claudeAgent") {
                    historyBytes += recordBytes - claudeHistory.push(decoded.value, recordBytes);
                  } else if (
                    source === "pi" &&
                    decoded.value.type === "message" &&
                    !isPiConversationRecord(decoded.value)
                  ) {
                    // Tool output can dwarf the conversation; keep only the tree links.
                    const { message: _message, ...links } = decoded.value;
                    records.push(links);
                  } else {
                    if (
                      source === "antigravity" &&
                      historyBytes + recordBytes > MAX_IMPORT_HISTORY_BYTES
                    ) {
                      throw new TranscriptJsonLimitError({
                        message: "Transcript selected history exceeds the 32 MiB memory budget",
                      });
                    }
                    records.push(decoded.value);
                    historyBytes += recordBytes;
                  }
                }
              }
              recordBytes = 0;
              antigravityRecordType = undefined;
              reader = createReader();
              decoder = new TextDecoder();
              recordStarted = false;
              return records.length <= MAX_IMPORT_RECORDS;
            };

            while (bytesRead < readBytes) {
              const next = yield* readChunk(
                Math.min(TRANSCRIPT_PREFIX_BYTES, readBytes - bytesRead),
              );
              if (Option.isNone(next)) {
                // A compressed rollout's decompressed length is only known at its end.
                if (readToEnd) break;
                return null;
              }

              bytesRead += next.value.byteLength;
              if (compressed) decompressionBudget.bytesRemaining -= next.value.byteLength;
              const withinBudget = yield* Effect.try({
                try: () => {
                  let start = 0;
                  while (start < next.value.byteLength) {
                    const newline = next.value.indexOf(10, start);
                    const end = newline === -1 ? next.value.byteLength : newline;
                    recordStarted = true;
                    reader.write(decoder.decode(next.value.subarray(start, end), { stream: true }));
                    if (newline === -1) break;
                    if (!finishRecord()) return false;
                    start = newline + 1;
                  }
                  return true;
                },
                catch: (cause) => new TranscriptParseError({ filePath, cause }),
              });
              if (!withinBudget) return "limit";
            }

            // A full rollout that fills the budget is only usable if it ends here.
            if (readToEnd && bytesRead === readBytes && Option.isSome(yield* readChunk(1))) {
              return "limit";
            }

            if (
              recordStarted &&
              !(yield* Effect.try({
                try: finishRecord,
                catch: (cause) => new TranscriptParseError({ filePath, cause }),
              }))
            )
              return "limit";
            return sameTranscriptIdentity(expected, transcriptIdentity(filePath, yield* file.stat))
              ? {
                  records: source === "claudeAgent" ? claudeHistory.records() : records,
                  droppedMessageCount: claudeHistory.droppedMessageCount(),
                  cwd,
                  claudeFields,
                  historyBytes,
                }
              : null;
          }),
        ),
      ),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read imported transcript", { filePath, cause }).pipe(
          Effect.as(
            cause._tag === "TranscriptParseError" && isTranscriptJsonLimitError(cause.cause)
              ? ("limit" as const)
              : null,
          ),
        ),
      ),
    );
  });

  const readCodexThreadNames = Effect.fn("AgentSessionScanner.readCodexThreadNames")(function* (
    homePath: string,
  ) {
    const indexPath = path.join(homePath, "session_index.jsonl");
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(indexPath, { flag: "r" });
        const size = Number((yield* file.stat).size);
        const start = Math.max(0, size - MAX_CODEX_SESSION_INDEX_BYTES - 1);
        yield* file.seek(BigInt(start), "start");
        const bytes = yield* file.readAlloc(size - start);
        const contents = Option.match(bytes, {
          onNone: () => "",
          onSome: (value) => new TextDecoder().decode(value),
        });
        // A tail read starts one byte early so a preceding newline keeps the first complete record.
        return parseCodexThreadNames(
          start > 0 ? contents.slice(contents.indexOf("\n") + 1) : contents,
        );
      }),
    ).pipe(Effect.orElseSucceed((): ReadonlyMap<string, string> => new Map()));
  });

  const resolveClaudeConfigDir = (homePath: string, environmentHome?: string): string => {
    const configured = homePath.trim();
    if (configured.length > 0) {
      return path.resolve(expandHomePath(configured, homeDir));
    }
    const fromEnvironment = environmentHome?.trim() ?? "";
    if (fromEnvironment.length > 0) {
      return path.resolve(expandHomePath(fromEnvironment, homeDir));
    }
    return path.join(homeDir, ".claude");
  };

  const discoverClaudeTranscripts = Effect.fn("AgentSessionScanner.discoverClaudeTranscripts")(
    function* (homePath: string, providerInstanceId: ProviderInstanceId, operationBudget: number) {
      const projectsDir = path.join(homePath, "projects");
      let operationsRemaining = operationBudget;
      let truncated = false;
      const readDirectory = (directory: string, contents: "files" | "folders" = "files") => {
        if (operationsRemaining <= 0) {
          truncated = true;
          return Effect.succeed<ReadonlyArray<string>>([]);
        }
        operationsRemaining -= 1;
        return listDirectory(directory, contents);
      };
      // Folder names carry no date, so read the newest folders first: a budget that runs out
      // then drops the oldest sessions. Dating has its own allowance, apart from the reads.
      let datesRemaining = operationBudget;
      const dated: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
      const undated: Array<string> = [];
      for (const name of yield* readDirectory(projectsDir, "folders")) {
        if (datesRemaining <= 0) {
          undated.push(name);
          continue;
        }
        datesRemaining -= 1;
        const stats = yield* statOption(path.join(projectsDir, name));
        if (Option.isNone(stats) || stats.value.type !== "Directory") continue;
        dated.push({
          name,
          mtimeMs: Option.match(stats.value.mtime, {
            onNone: () => 0,
            onSome: (mtime) => mtime.getTime(),
          }),
        });
      }
      const projectDirectories = [
        ...dated
          .toSorted(
            (left, right) => right.mtimeMs - left.mtimeMs || left.name.localeCompare(right.name),
          )
          .map((entry) => entry.name),
        ...undated,
      ];
      const transcripts: Array<TranscriptCandidate> = [];

      for (const projectDirectory of projectDirectories) {
        if (operationsRemaining <= 0) {
          truncated = true;
          break;
        }
        const directory = path.join(projectsDir, projectDirectory);
        const directoryTranscripts = (yield* readDirectory(directory))
          .filter((entry) => entry.endsWith(".jsonl"))
          .map((entry) => path.join(directory, entry));

        for (const filePath of directoryTranscripts) {
          if (operationsRemaining <= 0) {
            truncated = true;
            break;
          }
          operationsRemaining -= 1;
          const stats = yield* statOption(filePath);
          if (
            Option.isNone(stats) ||
            stats.value.type !== "File" ||
            Option.isNone(stats.value.mtime)
          ) {
            continue;
          }
          transcripts.push({
            filePath,
            mtimeMs: stats.value.mtime.value.getTime(),
            providerInstanceId,
            homePath,
            identity: transcriptIdentity(filePath, stats.value),
          });
        }
      }
      return { transcripts, truncated, operationsUsed: operationBudget - operationsRemaining };
    },
  );

  const readCodexProjectRoots = Effect.fn("AgentSessionScanner.readCodexProjectRoots")(function* (
    homePath: string,
  ) {
    const rootsByThread = new Map<string, Array<string>>();
    const databasePath = path.join(homePath, CODEX_STATE_DATABASE);
    return yield* Effect.try({
      try: () => {
        const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
        try {
          database.exec("PRAGMA busy_timeout = 100");
          const rows = database
            .prepare(
              `SELECT threads.id AS id, project_roots.path AS path
               FROM threads JOIN project_roots ON project_roots.project_id = threads.project_id
               ORDER BY threads.rowid DESC, project_roots.position LIMIT ?`,
            )
            .all(MAX_CODEX_PROJECT_ROOT_ROWS);
          for (const { id, path: root } of rows) {
            if (typeof id !== "string" || typeof root !== "string" || root.trim().length === 0) {
              continue;
            }
            const roots = rootsByThread.get(id);
            if (roots === undefined) rootsByThread.set(id, [root]);
            else roots.push(root);
          }
          return rootsByThread;
        } finally {
          database.close();
        }
      },
      catch: (cause) => new CodexStateReadError({ databasePath, cause }),
    }).pipe(Effect.orElseSucceed((): ReadonlyMap<string, ReadonlyArray<string>> => new Map()));
  });

  // Only chats left in a scratch folder, such as Codex's, take their project's root; T3's own stay excluded.
  const projectCwd = Effect.fnUntraced(function* (
    cwd: string,
    projectRoots: ReadonlyArray<string> | undefined,
  ) {
    if (projectRoots === undefined) return cwd;
    const resolved = path.resolve(expandHomePath(cwd, homeDir));
    if (!isScratchPath(resolved) || isT3OwnedPath(resolved)) return cwd;
    const realCwd = yield* realPathOf(resolved);
    return isT3OwnedPath(realCwd, realT3Dirs) ? cwd : projectRoots[0]!;
  });

  const discoverCodexTranscripts = Effect.fn("AgentSessionScanner.discoverCodexTranscripts")(
    function* (homePath: string, providerInstanceId: ProviderInstanceId, operationBudget: number) {
      const sessionsDir = path.join(homePath, "sessions");

      const transcripts: Array<TranscriptCandidate> = [];
      let operationsRemaining = operationBudget;
      let truncated = false;
      const readDirectory = (directory: string, contents: "files" | "folders" = "files") => {
        if (operationsRemaining <= 0) {
          truncated = true;
          return Effect.succeed<ReadonlyArray<string>>([]);
        }
        operationsRemaining -= 1;
        return listDirectory(directory, contents);
      };
      for (const year of (yield* readDirectory(sessionsDir, "folders")).toSorted().toReversed()) {
        if (operationsRemaining <= 0) {
          truncated = true;
          break;
        }
        for (const month of (yield* readDirectory(path.join(sessionsDir, year), "folders"))
          .toSorted()
          .toReversed()) {
          if (operationsRemaining <= 0) {
            truncated = true;
            break;
          }
          for (const day of (yield* readDirectory(path.join(sessionsDir, year, month), "folders"))
            .toSorted()
            .toReversed()) {
            if (operationsRemaining <= 0) {
              truncated = true;
              break;
            }
            const directory = path.join(sessionsDir, year, month, day);
            for (const entry of (yield* readDirectory(directory)).toSorted().toReversed()) {
              if (
                !entry.startsWith("rollout-") ||
                !(entry.endsWith(".jsonl") || isCompressedTranscript(entry))
              ) {
                continue;
              }
              if (operationsRemaining <= 0) {
                truncated = true;
                break;
              }
              const filePath = path.join(directory, entry);
              operationsRemaining -= 1;
              const stats = yield* statOption(filePath);
              if (
                Option.isSome(stats) &&
                stats.value.type === "File" &&
                Option.isSome(stats.value.mtime)
              ) {
                transcripts.push({
                  filePath,
                  mtimeMs: stats.value.mtime.value.getTime(),
                  providerInstanceId,
                  homePath,
                  identity: transcriptIdentity(filePath, stats.value),
                });
              }
            }
          }
        }
      }
      const projectRoots = yield* readCodexProjectRoots(homePath);
      return {
        transcripts: transcripts.map((transcript) => {
          const threadId = codexThreadId(transcript.filePath);
          const roots = threadId === undefined ? undefined : projectRoots.get(threadId);
          return roots === undefined ? transcript : { ...transcript, projectRoots: roots };
        }),
        truncated,
        operationsUsed: operationBudget - operationsRemaining,
      };
    },
  );

  // Pi nests sessions in one directory per cwd, but a custom session directory holds them flat.
  const discoverPiTranscripts = Effect.fn("AgentSessionScanner.discoverPiTranscripts")(function* (
    sessionsDir: string,
    providerInstanceId: ProviderInstanceId,
    operationBudget: number,
  ) {
    let operationsRemaining = operationBudget;
    let truncated = false;
    const readDirectory = (directory: string) => {
      if (operationsRemaining <= 0) {
        truncated = true;
        return Effect.succeed<ReadonlyArray<string>>([]);
      }
      operationsRemaining -= 1;
      return listDirectory(directory, directory === sessionsDir ? "pi" : "files");
    };
    const transcripts: Array<TranscriptCandidate> = [];
    for (const entry of yield* readDirectory(sessionsDir)) {
      if (operationsRemaining <= 0) {
        truncated = true;
        break;
      }
      const entryPath = path.join(sessionsDir, entry);
      const filePaths = entry.endsWith(".jsonl")
        ? [entryPath]
        : (yield* readDirectory(entryPath))
            .filter((nested) => nested.endsWith(".jsonl"))
            .map((nested) => path.join(entryPath, nested));

      for (const filePath of filePaths) {
        if (operationsRemaining <= 0) {
          truncated = true;
          break;
        }
        operationsRemaining -= 1;
        const stats = yield* statOption(filePath);
        if (
          Option.isSome(stats) &&
          stats.value.type === "File" &&
          Option.isSome(stats.value.mtime)
        ) {
          transcripts.push({
            filePath,
            mtimeMs: stats.value.mtime.value.getTime(),
            providerInstanceId,
            homePath: sessionsDir,
            identity: transcriptIdentity(filePath, stats.value),
          });
        }
      }
    }
    return { transcripts, truncated, operationsUsed: operationBudget - operationsRemaining };
  });

  const resolveAntigravityTranscriptPath = Effect.fnUntraced(function* (
    storeDir: string,
    conversationId: string,
  ) {
    const logsDir = path.join(storeDir, "brain", conversationId, ".system_generated", "logs");
    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    const fullStats = yield* statOption(fullPath);
    if (
      Option.isSome(fullStats) &&
      fullStats.value.type === "File" &&
      Number(fullStats.value.size) > 0 &&
      Option.isSome(fullStats.value.mtime) &&
      (yield* isCanonicalPath(fullPath))
    ) {
      return { filePath: fullPath, stats: fullStats.value };
    }
    const compactPath = path.join(logsDir, "transcript.jsonl");
    const compactStats = yield* statOption(compactPath);
    if (
      Option.isSome(compactStats) &&
      compactStats.value.type === "File" &&
      Number(compactStats.value.size) > 0 &&
      Option.isSome(compactStats.value.mtime) &&
      (yield* isCanonicalPath(compactPath))
    ) {
      return { filePath: compactPath, stats: compactStats.value };
    }
    return null;
  });

  // A workspace recorded in a summary database or history file is
  // untrusted input: a UNC path (\\server\share, \\?\, \\.\) would make
  // the existence checks below reach out to a network share on Windows.
  const isUncPath = (value: string): boolean => value.startsWith("\\") || value.startsWith("//");

  const parseFileUriPath = (uri: string): string | null => {
    const normalized = uri.trim();
    if (!normalized.toLowerCase().startsWith("file://")) return null;
    try {
      const url = new NodeURL.URL(normalized);
      if (url.hostname !== "" && url.hostname.toLowerCase() !== "localhost") return null;
      const parsed = NodeURL.fileURLToPath(normalized);
      return isUncPath(parsed) ? null : parsed;
    } catch {
      return null;
    }
  };

  const discoverAntigravityTranscripts = Effect.fn(
    "AgentSessionScanner.discoverAntigravityTranscripts",
  )(function* (
    geminiHome: string,
    providerInstanceId: ProviderInstanceId,
    operationBudget: number,
  ) {
    let operationsRemaining = operationBudget;
    let truncated = false;
    const transcripts: Array<TranscriptCandidate> = [];
    const seenPaths = new Map<string, number>();
    const canonicalHome = yield* fileSystem.realPath(geminiHome).pipe(Effect.option);
    if (Option.isNone(canonicalHome)) {
      return { transcripts, truncated, operationsUsed: 0 };
    }

    const addTranscript = Effect.fnUntraced(function* (
      storeDir: string,
      conversationId: string,
      cwd: string,
      title: string | undefined,
    ) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) {
        return;
      }
      if (isUncPath(cwd) || cwd.length > 8192) return;
      // Reserve for both transcript stats and their canonical-path checks.
      if (operationsRemaining < 4) {
        truncated = true;
        return;
      }
      operationsRemaining -= 4;
      const found = yield* resolveAntigravityTranscriptPath(storeDir, conversationId);
      if (found === null) return;
      const seenIndex = seenPaths.get(found.filePath);
      if (seenIndex !== undefined) {
        // The same transcript can be listed twice (for example by the CLI
        // summary database and history.jsonl). Keep the first title, fill a
        // missing one, and only let a later workspace replace the first when
        // the first is gone from this host and the later one exists.
        const existing = transcripts[seenIndex]!;
        let merged = existing;
        if (merged.title === undefined && title !== undefined) {
          merged = { ...merged, title };
        }
        if (cwd !== existing.cwd && operationsRemaining >= 2) {
          operationsRemaining -= 2;
          const existingStats = yield* statOption(existing.cwd ?? "");
          const cwdStats = yield* statOption(cwd);
          const existingIsDirectory =
            Option.isSome(existingStats) && existingStats.value.type === "Directory";
          const cwdIsDirectory = Option.isSome(cwdStats) && cwdStats.value.type === "Directory";
          if (!existingIsDirectory && cwdIsDirectory) {
            merged = { ...merged, cwd };
          }
        }
        transcripts[seenIndex] = merged;
        return;
      }
      seenPaths.set(found.filePath, transcripts.length);
      transcripts.push({
        filePath: found.filePath,
        mtimeMs: Option.match(found.stats.mtime, {
          onNone: () => 0,
          onSome: (mtime) => mtime.getTime(),
        }),
        providerInstanceId,
        homePath: canonicalHome.value,
        identity: transcriptIdentity(found.filePath, found.stats),
        cwd,
        sessionId: conversationId.toLowerCase(),
        nativeSessionId: conversationId,
        nativeStateSourceFilePaths: [found.filePath],
        ...(title ? { title } : {}),
      });
    });

    for (const storeName of [
      "antigravity",
      "antigravity-ide",
      "antigravity-acp",
      // The CLI store also keeps conversation_summaries.db, whose title
      // reflects /rename; history.jsonl below only knows the first prompt.
      "antigravity-cli",
    ] as const) {
      const storeDir = path.join(canonicalHome.value, storeName);
      const dbPath = path.join(storeDir, "conversation_summaries.db");
      const dbStats = yield* statOption(dbPath);
      if (
        Option.isNone(dbStats) ||
        dbStats.value.type !== "File" ||
        !(yield* isCanonicalPath(dbPath))
      )
        continue;
      const rowLimit = Math.max(operationsRemaining, 0);
      // Cap every column in SQL and iterate under a byte budget: the
      // summary database is another program's file, and one row must not
      // be able to allocate unbounded title/workspace strings.
      const summaryRead = yield* Effect.try({
        try: () => {
          const database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
          try {
            database.exec("PRAGMA busy_timeout = 100");
            const rows: Array<unknown> = [];
            let bytesRemaining = 8 * 1024 * 1024;
            let overflow = false;
            const statement = database.prepare(
              "SELECT substr(conversation_id, 1, 64) AS conversation_id, " +
                "substr(title, 1, 1024) AS title, " +
                "substr(workspace_uris, 1, 8192) AS workspace_uris, " +
                "substr(parent_conversation_id, 1, 64) AS parent_conversation_id " +
                "FROM conversation_summaries ORDER BY rowid DESC LIMIT ?",
            );
            for (const row of statement.iterate(rowLimit + 1)) {
              if (rows.length > rowLimit) {
                overflow = true;
                break;
              }
              if (row !== null && typeof row === "object") {
                for (const value of Object.values(row)) {
                  if (typeof value === "string") bytesRemaining -= value.length * 2;
                }
              }
              if (bytesRemaining < 0) {
                overflow = true;
                break;
              }
              rows.push(row);
            }
            return { rows, overflow };
          } finally {
            database.close();
          }
        },
        catch: (cause) => new AntigravitySummaryReadError({ databasePath: dbPath, cause }),
      }).pipe(
        Effect.catch((cause) => {
          truncated = true;
          return Effect.logWarning("Could not read Antigravity conversation summaries", {
            databasePath: dbPath,
            cause,
          }).pipe(Effect.as({ rows: [] as Array<unknown>, overflow: false }));
        }),
      );
      const rows = summaryRead.rows;
      if (summaryRead.overflow || rows.length > rowLimit) truncated = true;
      for (const rawRow of rows) {
        if (operationsRemaining <= 0) {
          truncated = true;
          break;
        }
        const decodedRow = decodeAntigravitySummaryRow(rawRow);
        if (Option.isNone(decodedRow)) continue;
        const row = decodedRow.value;
        if (row.parent_conversation_id?.trim()) {
          continue;
        }
        const conversationId = row.conversation_id?.trim() ?? "";
        if (conversationId.length === 0) continue;
        let cwd: string | null = null;
        if (row.workspace_uris?.trim()) {
          const uris = decodeAntigravityWorkspaceUrisJson(row.workspace_uris);
          if (Option.isSome(uris)) {
            const values = Array.isArray(uris.value) ? uris.value.slice(0, 16) : [uris.value];
            for (const uri of values) {
              cwd = parseFileUriPath(uri);
              if (cwd !== null) break;
            }
          } else if (!row.workspace_uris.trim().startsWith("[")) {
            // Not a JSON array: a bare file URI recorded directly.
            cwd = parseFileUriPath(row.workspace_uris.trim());
          }
        }
        if (cwd === null) continue;
        const title =
          typeof row.title === "string" && row.title.trim().length > 0
            ? graphemePrefix(row.title.trim().split("\n", 1)[0] ?? "", 100).trim() || undefined
            : undefined;
        yield* addTranscript(storeDir, conversationId, cwd, title);
      }
    }

    const cliDir = path.join(canonicalHome.value, "antigravity-cli");
    const historyPath = path.join(cliDir, "history.jsonl");
    const historyStats = yield* statOption(historyPath);
    if (
      Option.isSome(historyStats) &&
      historyStats.value.type === "File" &&
      (yield* isCanonicalPath(historyPath))
    ) {
      if (operationsRemaining <= 0) {
        if (Number(historyStats.value.size) > 0) truncated = true;
      } else {
        const contents = yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fileSystem.open(historyPath, { flag: "r" });
            const size = Number((yield* file.stat).size);
            const start = Math.max(0, size - MAX_CODEX_SESSION_INDEX_BYTES - 1);
            if (start > 0) truncated = true;
            yield* file.seek(BigInt(start), "start");
            const bytes = yield* file.readAlloc(size - start);
            const text = Option.match(bytes, {
              onNone: () => "",
              onSome: (value) => new TextDecoder().decode(value),
            });
            if (start === 0) return text;
            const newline = text.indexOf("\n");
            return newline === -1 ? "" : text.slice(newline + 1);
          }),
        ).pipe(Effect.orElseSucceed(() => ""));
        const cliConversations = new Map<
          string,
          { conversationId: string; cwd: string; title: string | undefined }
        >();
        for (const line of contents.split("\n")) {
          if (line.trim().length === 0) continue;
          {
            const entry = decodeAntigravityCliHistoryEntry(line);
            if (Option.isNone(entry)) continue;
            const conversationId = entry.value.conversationId?.trim() ?? "";
            const workspace = entry.value.workspace?.trim() ?? "";
            const cwd =
              parseFileUriPath(workspace) ??
              (workspace.toLowerCase().startsWith("file://") || isUncPath(workspace)
                ? ""
                : workspace);
            if (conversationId.length === 0 || cwd.length === 0 || cwd.length > 8192) continue;
            const title = entry.value.display?.trim()
              ? graphemePrefix(entry.value.display.trim().split("\n", 1)[0] ?? "", 100)
              : undefined;
            const key = conversationId.toLowerCase();
            const existing = cliConversations.get(key);
            if (existing === undefined) {
              cliConversations.set(key, { conversationId, cwd, title });
            } else {
              // Refresh insertion order so newest-first iteration visits recently resumed entries first.
              // A later entry only moves the workspace when it exists on this
              // host, so a stale path cannot hide a conversation that an
              // earlier entry placed in a real workspace.
              let nextCwd = existing.cwd;
              if (cwd !== existing.cwd && operationsRemaining > 0) {
                operationsRemaining -= 1;
                const cwdStats = yield* statOption(cwd);
                if (Option.isSome(cwdStats) && cwdStats.value.type === "Directory") {
                  nextCwd = cwd;
                }
              }
              cliConversations.delete(key);
              cliConversations.set(key, {
                conversationId,
                cwd: nextCwd,
                title: existing.title ?? title,
              });
            }
          }
        }
        for (const meta of Array.from(cliConversations.values()).reverse()) {
          yield* addTranscript(cliDir, meta.conversationId, meta.cwd, meta.title);
        }
      }
    }

    const byConversationId = new Map<string, TranscriptCandidate>();
    for (const transcript of transcripts) {
      const key = transcript.sessionId?.toLowerCase() ?? transcript.filePath;
      const existing = byConversationId.get(key);
      if (existing === undefined) {
        byConversationId.set(key, transcript);
        continue;
      }
      const transcriptWins =
        (existing.identity.size === 0 && transcript.identity.size > 0) ||
        (existing.identity.size > 0 &&
          transcript.identity.size > 0 &&
          transcript.mtimeMs > existing.mtimeMs);
      const winner = transcriptWins ? transcript : existing;
      const loser = transcriptWins ? existing : transcript;
      const title = winner.title ?? existing.title ?? transcript.title;
      const nativeStateSourceFilePaths = Array.from(
        new Set([
          ...(winner.nativeStateSourceFilePaths ?? []),
          ...(loser.nativeStateSourceFilePaths ?? []),
        ]),
      );
      // Copies in different stores can name different workspaces. Keep the
      // newest transcript, but select the workspace independently: a winner
      // naming a workspace that is gone from this host must not hide the
      // conversation when another copy names one that exists.
      let cwd = winner.cwd;
      if (
        winner.cwd !== undefined &&
        loser.cwd !== undefined &&
        winner.cwd !== loser.cwd &&
        operationsRemaining >= 2
      ) {
        operationsRemaining -= 2;
        const winnerStats = yield* statOption(winner.cwd);
        const loserStats = yield* statOption(loser.cwd);
        const winnerIsDirectory =
          Option.isSome(winnerStats) && winnerStats.value.type === "Directory";
        const loserIsDirectory = Option.isSome(loserStats) && loserStats.value.type === "Directory";
        if (!winnerIsDirectory && loserIsDirectory) {
          cwd = loser.cwd;
        }
      } else if (cwd === undefined) {
        cwd = loser.cwd;
      }
      byConversationId.set(key, {
        ...winner,
        ...(cwd === undefined ? {} : { cwd }),
        title,
        nativeStateSourceFilePaths,
      });
    }
    return {
      transcripts: Array.from(byConversationId.values()),
      truncated,
      operationsUsed: operationBudget - operationsRemaining,
    };
  });

  const groupTranscriptsByCwd = Effect.fn("AgentSessionScanner.groupTranscriptsByCwd")(function* (
    source: AgentSessionSource,
    transcripts: ReadonlyArray<TranscriptCandidate>,
    budget: MetadataReadBudget,
    importedByFile: ReadonlyMap<
      string,
      ReadonlyArray<{ readonly cwd: string; readonly source: AgentSessionImportSource }>
    >,
  ) {
    const byOwnerAndCwd = new Map<
      string,
      {
        cwd: string;
        providerInstanceId: ProviderInstanceId;
        homePath: string;
        lastActiveAtMs: number;
        transcripts: Array<TranscriptCandidate>;
      }
    >();

    for (const transcript of transcripts) {
      // Unchanged imported transcripts keep their import cwd, so they never spend the read budget.
      // Codex is excluded: its first record carries the cwd and the subagent marker, and
      // rollouts imported before subagents were skipped must still be excluded by it.
      const rolloutCwd =
        transcript.cwd ??
        (source === "codex"
          ? undefined
          : importedByFile.get(`${transcript.providerInstanceId}\0${transcript.filePath}`)
        )?.find(
          (imported) =>
            imported.source.provider === source &&
            sameTranscriptIdentity(imported.source, transcript.identity),
        )?.cwd ??
        (yield* readCwd(source, transcript, budget));
      if (rolloutCwd === null || rolloutCwd === false) continue;
      const cwd = yield* projectCwd(rolloutCwd, transcript.projectRoots);
      const key = `${transcript.providerInstanceId}\0${cwd}`;
      const existing = byOwnerAndCwd.get(key);
      if (existing) {
        existing.lastActiveAtMs = Math.max(existing.lastActiveAtMs, transcript.mtimeMs);
        existing.transcripts.push(transcript);
      } else {
        byOwnerAndCwd.set(key, {
          cwd,
          providerInstanceId: transcript.providerInstanceId,
          homePath: transcript.homePath,
          lastActiveAtMs: transcript.mtimeMs,
          transcripts: [transcript],
        });
      }
    }

    return Array.from(byOwnerAndCwd.values(), (group): RawCandidate => ({
      cwd: group.cwd,
      source,
      providerInstanceId: group.providerInstanceId,
      homePath: group.homePath,
      threadCount:
        source === "codex"
          ? new Set(group.transcripts.map(({ filePath }) => codexThreadId(filePath) ?? filePath))
              .size
          : group.transcripts.length,
      lastActiveAtMs: group.lastActiveAtMs,
      transcripts: group.transcripts,
    }));
  });

  const resolveHomes = Effect.fn("AgentSessionScanner.resolveHomes")(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-settings", cause })),
    );

    const bySource = new Map<
      AgentSessionSource,
      Array<{ homePath: string; providerInstanceId: ProviderInstanceId }>
    >();
    for (const source of ["claudeAgent", "codex", "pi", "antigravity"] as const) {
      const instances: Array<{
        readonly instanceId: ProviderInstanceId;
        readonly config: ProviderInstanceConfig;
      }> = Object.entries(settings.providerInstances)
        .filter(
          ([, instance]) => instance.driver === source && resolveProviderInstanceEnabled(instance),
        )
        .map(([instanceId, config]) => ({
          instanceId: ProviderInstanceId.make(instanceId),
          config,
        }));
      if (!Object.hasOwn(settings.providerInstances, source)) {
        const defaultInstance = {
          instanceId: ProviderInstanceId.make(source),
          config: { driver: ProviderDriverKind.make(source) },
        };
        if (resolveProviderInstanceEnabled(defaultInstance.config)) {
          instances.push(defaultInstance);
        }
      }

      instances.sort((left, right) => {
        const leftDefault = left.instanceId === source ? 0 : 1;
        const rightDefault = right.instanceId === source ? 0 : 1;
        return leftDefault - rightDefault;
      });
      const homes: Array<{ homePath: string; providerInstanceId: ProviderInstanceId }> = [];
      const seenHomes = new Set<string>();
      for (const { instanceId, config: instance } of instances) {
        const environmentHome = (name: "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "GEMINI_HOME") => {
          const configured = instance.environment?.findLast(
            (variable) => (isWindows ? variable.name.toUpperCase() : variable.name) === name,
          )?.value;
          return typeof configured === "string" ? configured : hostEnvironment[name];
        };

        let homePath: string;
        if (source === "antigravity") {
          const geminiHome = environmentHome("GEMINI_HOME")?.trim();
          const resolvedHome = geminiHome
            ? path.resolve(expandHomePath(geminiHome, homeDir))
            : path.join(homeDir, ".gemini");
          homePath = yield* realPathOf(resolvedHome);
        } else if (source === "pi") {
          const environment = yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));
          homePath = yield* resolvePiSessionsDir(
            environment,
            piHome(environment, homeDir, platform),
          ).pipe(
            Effect.provideService(Path.Path, path),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
        } else if (source === "claudeAgent") {
          const config = decodeClaudeSettings(instance.config ?? {});
          if (Option.isNone(config)) continue;
          homePath = resolveClaudeConfigDir(
            config.value.homePath,
            environmentHome("CLAUDE_CONFIG_DIR"),
          );
        } else {
          const config = decodeCodexSettings(instance.config ?? {});
          if (Option.isNone(config)) continue;
          const codexHome = environmentHome("CODEX_HOME");
          const codexSettings =
            config.value.homePath.trim().length === 0 &&
            config.value.shadowHomePath.trim().length === 0 &&
            codexHome?.trim()
              ? { ...config.value, homePath: codexHome }
              : config.value;
          const layout = yield* resolveCodexHomeLayout(codexSettings).pipe(
            Effect.provideService(Path.Path, path),
          );
          homePath = layout.sharedHomePath;
        }

        const homeKey = `${source}\0${yield* directoryIdentity(homePath)}`;
        if (seenHomes.has(homeKey)) continue;
        seenHomes.add(homeKey);
        homes.push({ homePath, providerInstanceId: instanceId });
      }

      bySource.set(source, homes);
    }
    return bySource;
  });

  const collectCandidates = Effect.fn("AgentSessionScanner.collectCandidates")(function* () {
    const homesBySource = yield* resolveHomes();
    const runtimeRows = yield* runtimes
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    const importedByFile = Map.groupBy(
      runtimeRows.flatMap((runtime) => {
        const payload = decodeImportedTranscriptPayload(runtime.runtimePayload);
        if (Option.isNone(payload) || payload.value.cwd === undefined) return [];
        const cwd = payload.value.cwd;
        return (payload.value.importedTranscripts ?? []).map((source) => ({ cwd, source }));
      }),
      ({ source }) => `${source.providerInstanceId}\0${source.filePath}`,
    );
    // Sources share no budget or state, so their file I/O overlaps; results keep source order.
    const collectSource = Effect.fnUntraced(function* (
      source: AgentSessionSource,
      homes: ReadonlyArray<{ homePath: string; providerInstanceId: ProviderInstanceId }>,
    ) {
      let truncated = false;
      const transcriptCandidates: Array<TranscriptCandidate> = [];
      const discover =
        source === "claudeAgent"
          ? discoverClaudeTranscripts
          : source === "codex"
            ? discoverCodexTranscripts
            : source === "antigravity"
              ? discoverAntigravityTranscripts
              : discoverPiTranscripts;
      const shares = splitOperationBudget(MAX_DISCOVERY_OPERATIONS_PER_SOURCE, homes.length);
      const discovered: Array<{
        readonly transcripts: ReadonlyArray<TranscriptCandidate>;
        readonly truncated: boolean;
        readonly operationsUsed: number;
      }> = [];
      for (const [index, home] of homes.entries()) {
        const operationBudget = shares[index] ?? 0;
        discovered.push(
          operationBudget === 0
            ? { transcripts: [], truncated: true, operationsUsed: 0 }
            : yield* discover(home.homePath, home.providerInstanceId, operationBudget),
        );
      }
      // Budget that small homes left unused goes to the homes that ran out, which rescan with it.
      // Each takes an even split of what is still unused; a pass in which no home finishes spends
      // it all, so every repeat has fewer starved homes.
      let unused =
        MAX_DISCOVERY_OPERATIONS_PER_SOURCE -
        discovered.reduce((total, result) => total + result.operationsUsed, 0);
      let starved = discovered.flatMap((result, index) => (result.truncated ? [index] : []));
      while (unused > 0 && starved.length > 0) {
        const progressed = new Set<number>();
        for (const [position, index] of starved.entries()) {
          if (unused <= 0) break;
          const home = homes[index]!;
          const before = discovered[index]!.operationsUsed;
          const extra = Math.ceil(unused / (starved.length - position));
          const result = yield* discover(home.homePath, home.providerInstanceId, before + extra);
          discovered[index] = result;
          unused -= result.operationsUsed - before;
          if (result.operationsUsed > before) progressed.add(index);
        }
        // Truncation that extra budget cannot lift (e.g. a tail-read history
        // index) makes no progress; rescanning it would loop forever.
        starved = starved.filter((index) => discovered[index]!.truncated && progressed.has(index));
      }
      for (const result of discovered) {
        truncated ||= result.truncated;
        transcriptCandidates.push(...result.transcripts);
      }

      transcriptCandidates.sort(compareTranscriptsNewestFirst);
      if (transcriptCandidates.length > MAX_TRANSCRIPTS_PER_SOURCE) {
        truncated = true;
      }
      const selectedTranscripts = selectMetadataTranscripts(transcriptCandidates);
      const metadataBudget: MetadataReadBudget = {
        bytesRemaining: MAX_METADATA_BYTES_PER_SOURCE,
        operationsRemaining: MAX_METADATA_OPERATIONS_PER_SOURCE,
        recordsRemaining: MAX_METADATA_RECORDS_PER_SOURCE,
        truncated: false,
      };
      const candidates = yield* groupTranscriptsByCwd(
        source,
        selectedTranscripts,
        metadataBudget,
        importedByFile,
      );
      return { candidates, truncated, metadataTruncated: metadataBudget.truncated };
    });
    const results = yield* Effect.forEach(
      homesBySource,
      ([source, homes]) => collectSource(source, homes),
      { concurrency: SOURCE_CONCURRENCY },
    );
    const raw = results.flatMap((result) => result.candidates);
    const truncated = results.some((result) => result.truncated);
    const metadataTruncated = results.some((result) => result.metadataTruncated);

    return { candidates: raw, truncated: truncated || metadataTruncated, metadataTruncated };
  });

  let cachedCandidates: Effect.Success<ReturnType<typeof collectCandidates>> | null = null;

  const scan: AgentSessionScanner["Service"]["scan"] = Effect.gen(function* () {
    const { projects: importedProjects, roots: explicitRoots } = yield* listProjects();
    cachedCandidates = yield* collectCandidates();
    const { candidates: raw, truncated } = cachedCandidates;

    const merged = new Map<
      string,
      {
        path: string;
        sources: Array<AgentSessionSource>;
        threadCount: number;
        lastActiveAtMs: number | null;
        git: AgentSessionProjectGit | null;
      }
    >();
    const directoryProjects = yield* resolveDirectoryProjects(
      raw.flatMap((candidate) => {
        const expanded = expandHomePath(candidate.cwd, homeDir);
        return path.isAbsolute(expanded) ? [path.resolve(expanded)] : [];
      }),
      explicitRoots,
    );

    for (const candidate of raw) {
      const expanded = expandHomePath(candidate.cwd, homeDir);
      if (!path.isAbsolute(expanded)) continue;
      const project = directoryProjects.get(path.resolve(expanded));
      if (project === undefined || project === null) continue;

      const existing = merged.get(project.key);
      if (!existing) {
        merged.set(project.key, {
          path: project.path,
          sources: [candidate.source],
          threadCount: candidate.threadCount,
          lastActiveAtMs: candidate.lastActiveAtMs,
          git: project.git,
        });
        continue;
      }
      if (existing.path !== existing.path.trim()) existing.path = project.path;
      if (!existing.sources.includes(candidate.source)) {
        existing.sources.push(candidate.source);
      }
      existing.threadCount += candidate.threadCount;
      existing.lastActiveAtMs =
        existing.lastActiveAtMs === null || candidate.lastActiveAtMs === null
          ? (existing.lastActiveAtMs ?? candidate.lastActiveAtMs)
          : Math.max(existing.lastActiveAtMs, candidate.lastActiveAtMs);
    }

    // Resolve persisted roots too; transcripts may use different symlinks to the same directory.
    const importedProjectsByRoot = new Map<string, (typeof importedProjects)[number]>();
    for (const project of importedProjects) {
      const projectRoot = path.resolve(expandHomePath(project.workspaceRoot, homeDir));
      importedProjectsByRoot.set(normalizeProjectPathForComparison(projectRoot), project);
      importedProjectsByRoot.set(yield* directoryIdentity(projectRoot), project);
    }

    const candidates: Array<AgentSessionProjectCandidate> = [];
    for (const [key, entry] of merged.entries()) {
      // Project roots trim edge whitespace on the wire, so only an identity match can
      // associate an otherwise unrepresentable path with an existing project.
      const storedPath = entry.path === entry.path.trim();
      const importedProject =
        (storedPath
          ? importedProjectsByRoot.get(normalizeProjectPathForComparison(entry.path))
          : undefined) ?? importedProjectsByRoot.get(key);
      if (!storedPath && importedProject === undefined) continue;
      const candidatePath = importedProject?.workspaceRoot ?? entry.path;
      candidates.push({
        path: candidatePath,
        title: path.basename(candidatePath) || candidatePath,
        ...(importedProject === undefined ? {} : { projectId: importedProject.id }),
        sources: entry.sources,
        threadCount: entry.threadCount,
        lastActiveAt:
          entry.lastActiveAtMs === null
            ? null
            : DateTime.formatIso(DateTime.makeUnsafe(entry.lastActiveAtMs)),
        alreadyImported: importedProject !== undefined,
        git: entry.git,
      });
    }

    candidates.sort((left, right) => {
      if (left.lastActiveAt === right.lastActiveAt) return left.path.localeCompare(right.path);
      if (left.lastActiveAt === null) return 1;
      if (right.lastActiveAt === null) return -1;
      return right.lastActiveAt.localeCompare(left.lastActiveAt);
    });

    return {
      candidates,
      scannedAt: DateTime.formatIso(yield* DateTime.now),
      ...(truncated ? { truncated: true } : {}),
    };
  });

  const prepareRecentThreads = Effect.fn("AgentSessionScanner.prepareRecentThreads")(function* (
    workspaceRoot: string,
    completedSources: ReadonlyArray<AgentSessionImportSource>,
  ) {
    const { roots: explicitRoots } = yield* listProjects();
    const root = path.resolve(expandHomePath(workspaceRoot, homeDir));
    const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    if (
      isExcludedProjectPath(root, explicitRoots) ||
      isExcludedProjectPath(realRoot, explicitRoots, realT3Dirs)
    ) {
      return Stream.empty;
    }
    const rootIdentity = yield* directoryIdentity(root);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const cutoffMs = nowMs - RECENT_THREAD_WINDOW_MS;

    // Imports recorded since a budget-truncated collection can free budget for transcripts it cut off.
    const cached = cachedCandidates;
    let candidates: RawCandidate[];
    if (cached === null || cached.metadataTruncated) {
      cachedCandidates = yield* collectCandidates();
      candidates = cachedCandidates.candidates;
    } else {
      const homes = yield* resolveHomes();
      candidates = cached.candidates.filter((candidate) =>
        homes
          .get(candidate.source)
          ?.some(
            (home) =>
              home.providerInstanceId === candidate.providerInstanceId &&
              home.homePath === candidate.homePath,
          ),
      );
    }

    // The scan counts a linked worktree's sessions toward its main checkout, so import them with it.
    const candidateDirectories = candidates.flatMap((candidate) => {
      const expanded = expandHomePath(candidate.cwd, homeDir);
      return path.isAbsolute(expanded) ? [path.resolve(expanded)] : [];
    });
    const directoryProjects = yield* resolveDirectoryProjects(candidateDirectories, explicitRoots);
    const belongsToRoot = Effect.fn("AgentSessionScanner.belongsToRoot")(function* (
      resolved: string,
    ) {
      if ((yield* directoryIdentity(resolved)) === rootIdentity) return true;
      if (!directoryProjects.has(resolved)) {
        const project =
          (yield* resolveDirectoryProjects([resolved], explicitRoots)).get(resolved) ?? null;
        directoryProjects.set(resolved, project);
      }
      return directoryProjects.get(resolved)?.key === rootIdentity;
    });
    const worktreesByDirectory = new Map<string, { path: string; branch: string | null } | null>();
    const rootWorktree = Effect.fn("AgentSessionScanner.rootWorktree")(function* (
      resolved: string,
    ) {
      const known = worktreesByDirectory.get(resolved);
      if (known !== undefined) return known;
      const gitDir =
        (yield* directoryIdentity(resolved)) === rootIdentity
          ? null
          : (directoryProjects.get(resolved)?.worktreeGitDir ?? null);
      let worktree: { path: string; branch: string | null } | null = null;
      if (gitDir !== null) {
        const headPath = path.join(gitDir, "HEAD");
        const head = (yield* readGitFiles([headPath])).get(headPath) ?? "";
        let branch = /^ref: refs\/heads\/(.+)$/.exec(trimAsciiWhitespace(head))?.[1] ?? null;
        // Reftable repositories keep this placeholder in HEAD, so only Git knows the branch.
        if (branch === ".invalid") {
          const result = yield* processRunner
            .run({
              command: "git",
              args: ["-C", resolved, "symbolic-ref", "--quiet", "HEAD"],
              timeout: GIT_FILE_READ_DEADLINE,
              timeoutBehavior: "timedOutResult",
              maxOutputBytes: MAX_GIT_FILE_BYTES,
              outputMode: "truncate",
            })
            .pipe(Effect.option);
          branch =
            Option.isSome(result) && result.value.code === 0
              ? (/^refs\/heads\/(.+)$/.exec(trimAsciiWhitespace(result.value.stdout))?.[1] ?? null)
              : null;
        }
        worktree = { path: resolved, branch };
      }
      worktreesByDirectory.set(resolved, worktree);
      return worktree;
    });

    const eligibleTranscripts: Array<{
      readonly candidate: RawCandidate;
      readonly transcript: RawCandidate["transcripts"][number] & { readonly mtimeMs: number };
    }> = [];
    for (const candidate of candidates) {
      const expanded = expandHomePath(candidate.cwd, homeDir);
      if (!path.isAbsolute(expanded)) continue;
      const resolved = path.resolve(expanded);
      if (!(yield* belongsToRoot(resolved))) continue;

      for (const transcript of candidate.transcripts) {
        if (
          transcript.mtimeMs === null ||
          transcript.mtimeMs < cutoffMs ||
          transcript.mtimeMs > nowMs
        ) {
          continue;
        }
        eligibleTranscripts.push({
          candidate,
          transcript: { ...transcript, mtimeMs: transcript.mtimeMs },
        });
      }
    }

    eligibleTranscripts.sort((left, right) =>
      compareTranscriptsNewestFirst(left.transcript, right.transcript),
    );

    const completedByFile = Map.groupBy(
      completedSources,
      (source) => `${source.providerInstanceId}\0${source.filePath}`,
    );
    const importedSessions = new Set<string>();
    const codexThreadNamesByHome = new Map<string, ReadonlyMap<string, string>>();
    let bytesRemaining = MAX_IMPORT_BYTES;
    const decompressionBudget = { bytesRemaining: MAX_IMPORT_BYTES };
    let transcriptsRemaining = MAX_IMPORT_TRANSCRIPTS;
    const codexRolloutPaths = new Map<ProviderInstanceId, ReadonlyMap<string, string>>();
    const codexArchivedRolloutPaths = new Map<string, ReadonlyMap<string, string>>();
    const indexCodexRollouts = (filePaths: ReadonlyArray<string>) =>
      new Map(
        filePaths.flatMap((filePath) => {
          const match = CODEX_ROLLOUT_ID_PATTERN.exec(filePath);
          const id = match?.[2] ?? match?.[1];
          return id === undefined ? [] : [[id, filePath] as const];
        }),
      );
    // A history base may have been archived; archived rollouts are only read as bases, never imported.
    const codexRolloutPath = Effect.fnUntraced(function* (
      providerInstanceId: ProviderInstanceId,
      homePath: string,
      rolloutId: string,
    ) {
      let paths = codexRolloutPaths.get(providerInstanceId);
      if (paths === undefined) {
        paths = indexCodexRollouts(
          candidates.flatMap((candidate) =>
            candidate.source === "codex" && candidate.providerInstanceId === providerInstanceId
              ? candidate.transcripts.map((transcript) => transcript.filePath)
              : [],
          ),
        );
        codexRolloutPaths.set(providerInstanceId, paths);
      }
      const found = paths.get(rolloutId);
      if (found !== undefined) return found;
      let archived = codexArchivedRolloutPaths.get(homePath);
      if (archived === undefined) {
        const archiveDir = path.join(homePath, "archived_sessions");
        archived = indexCodexRollouts(
          (yield* listDirectory(archiveDir))
            .filter((entry) => entry.startsWith("rollout-"))
            .map((entry) => path.join(archiveDir, entry)),
        );
        codexArchivedRolloutPaths.set(homePath, archived);
      }
      return archived.get(rolloutId);
    });
    // Reads the prefixes a rewound rollout inherits, oldest first. Without all of
    // them the rollout is imported on its own, as before.
    const readCodexHistoryBase = Effect.fn("AgentSessionScanner.readCodexHistoryBase")(function* (
      providerInstanceId: ProviderInstanceId,
      homePath: string,
      records: ReadonlyArray<DecodedTranscriptRecord>,
      historyBytes: number,
    ) {
      const prefixes: Array<ReadonlyArray<DecodedTranscriptRecord>> = [];
      const visited = new Set<string>();
      for (let base = codexHistoryBase(records); base !== undefined;) {
        const filePath = visited.has(base.thread_id)
          ? undefined
          : yield* codexRolloutPath(providerInstanceId, homePath, base.thread_id);
        if (filePath === undefined) return null;
        const compressed = isCompressedTranscript(filePath);
        if (
          base.end_byte_offset > (compressed ? decompressionBudget.bytesRemaining : bytesRemaining)
        ) {
          return "limit";
        }
        visited.add(base.thread_id);
        const stats = yield* statOption(filePath);
        if (Option.isNone(stats) || stats.value.type !== "File") return null;
        if (!compressed) bytesRemaining -= base.end_byte_offset;
        const inherited = yield* readTranscript(
          filePath,
          transcriptIdentity(filePath, stats.value),
          "codex",
          decompressionBudget,
          { endByteOffset: base.end_byte_offset, historyBytes },
        );
        if (inherited === null || inherited === "limit") return inherited;
        historyBytes = inherited.historyBytes;
        // The rollout's own session_meta names the thread; inherited ones may name a fork parent.
        prefixes.unshift(inherited.records.filter((record) => record.type !== "session_meta"));
        base = codexHistoryBase(inherited.records);
      }
      return prefixes.flat();
    });
    return Stream.fromIteratorSucceed(eligibleTranscripts.values(), 1).pipe(
      Stream.mapEffect(({ candidate, transcript }) =>
        Effect.gen(function* () {
          // A rewind leaves the older rollouts on disk. Keep them for history_base,
          // but don't spend another import slot on a thread we've already read.
          if (candidate.source === "codex") {
            const id = codexThreadId(transcript.filePath);
            if (id && importedSessions.has(`${candidate.providerInstanceId}\0${id}`)) {
              return Option.none<AgentSessionRecentThread>();
            }
          }
          const completed = completedByFile.get(
            `${candidate.providerInstanceId}\0${transcript.filePath}`,
          );
          if (completed === undefined && (transcriptsRemaining === 0 || bytesRemaining === 0)) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped", reason: "limit" });
          }
          const stats = yield* statOption(transcript.filePath);
          if (Option.isNone(stats) || stats.value.type !== "File") {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped", reason: "unreadable" });
          }
          const identity = transcriptIdentity(transcript.filePath, stats.value);
          const completedSource = completed?.find(
            (source) =>
              source.provider === candidate.source && sameTranscriptIdentity(source, identity),
          );
          if (completedSource !== undefined) {
            const sessionKey = `${completedSource.providerInstanceId}\0${completedSource.providerSessionId}`;
            if (importedSessions.has(sessionKey)) return Option.none<AgentSessionRecentThread>();
            importedSessions.add(sessionKey);
            return Option.some<AgentSessionRecentThread>({
              _tag: "AlreadyImported",
              source: completedSource,
            });
          }
          if (
            transcriptsRemaining === 0 ||
            identity.size > MAX_IMPORTED_TRANSCRIPT_BYTES ||
            identity.size > bytesRemaining ||
            (isCompressedTranscript(transcript.filePath) &&
              decompressionBudget.bytesRemaining === 0)
          ) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped", reason: "limit" });
          }
          bytesRemaining -= identity.size;
          const snapshot = yield* readTranscript(
            transcript.filePath,
            identity,
            candidate.source,
            decompressionBudget,
          );
          if (snapshot === "limit") {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped", reason: "limit" });
          }
          if (snapshot === null) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped", reason: "unreadable" });
          }

          const resolvedCwd =
            candidate.source === "antigravity" && transcript.cwd !== undefined
              ? transcript.cwd
              : Option.isSome(snapshot.cwd)
                ? snapshot.cwd.value
                : transcript.cwd;
          if (resolvedCwd === undefined) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Skipped", reason: "unreadable" });
          }
          const expandedCwd = expandHomePath(
            yield* projectCwd(resolvedCwd, transcript.projectRoots),
            homeDir,
          );
          if (!path.isAbsolute(expandedCwd) || !(yield* belongsToRoot(path.resolve(expandedCwd)))) {
            return Option.some<AgentSessionRecentThread>({
              _tag: "Skipped",
              reason: "outside-project",
            });
          }
          const worktree = yield* rootWorktree(path.resolve(expandedCwd));

          const historyBase =
            candidate.source === "codex"
              ? yield* readCodexHistoryBase(
                  candidate.providerInstanceId,
                  candidate.homePath,
                  snapshot.records,
                  snapshot.historyBytes,
                )
              : null;
          const inheritedRecords = historyBase === "limit" ? null : historyBase;
          const parsedThread = parseAgentSessionRecords(
            {
              source: candidate.source,
              providerInstanceId: candidate.providerInstanceId,
              fallbackSessionId:
                transcript.sessionId ??
                path.basename(
                  transcript.filePath,
                  isCompressedTranscript(transcript.filePath)
                    ? COMPRESSED_TRANSCRIPT_SUFFIX
                    : ".jsonl",
                ),
              lastActiveAtMs: transcript.mtimeMs,
              initialTitle: transcript.title,
              nativeSessionId: transcript.nativeSessionId,
              nativeStateSourceFilePaths: transcript.nativeStateSourceFilePaths,
            },
            inheritedRecords === null
              ? snapshot.records
              : [...inheritedRecords, ...snapshot.records],
            snapshot.claudeFields,
            snapshot.droppedMessageCount,
          );
          if (parsedThread === "empty") {
            // A history base the read could not deliver may hold the conversation.
            if (candidate.source === "codex" && inheritedRecords === null) {
              return Option.some<AgentSessionRecentThread>({
                _tag: "Skipped",
                reason: historyBase === "limit" ? "limit" : "unreadable",
              });
            }
            return Option.none<AgentSessionRecentThread>();
          }
          if (parsedThread === null) {
            return Option.some<AgentSessionRecentThread>({
              _tag: "Skipped",
              reason: "nothing-to-import",
            });
          }
          // Unusable transcripts still cost bytes, but charging a slot would block older
          // sessions on every retry because those files are never recorded as imported.
          transcriptsRemaining -= 1;
          let savedTitle: string | undefined;
          if (candidate.source === "codex") {
            const names =
              codexThreadNamesByHome.get(candidate.homePath) ??
              (yield* readCodexThreadNames(candidate.homePath));
            codexThreadNamesByHome.set(candidate.homePath, names);
            savedTitle = names.get(parsedThread.providerSessionId);
          }

          const source: AgentSessionImportSource = {
            ...identity,
            provider: parsedThread.source,
            providerInstanceId: parsedThread.providerInstanceId,
            providerSessionId: parsedThread.providerSessionId,
          };
          const sessionKey = `${parsedThread.providerInstanceId}\0${parsedThread.providerSessionId}`;
          if (importedSessions.has(sessionKey)) {
            return Option.some<AgentSessionRecentThread>({ _tag: "Duplicate", source });
          }
          importedSessions.add(sessionKey);
          return Option.some<AgentSessionRecentThread>({
            _tag: "Importable",
            thread:
              savedTitle === undefined ? parsedThread : { ...parsedThread, title: savedTitle },
            source,
            worktree,
          });
        }).pipe(importReadLock.withPermits(1)),
      ),
      Stream.map(Option.toArray),
      Stream.flattenIterable,
    );
  });

  const recentThreads: AgentSessionScanner["Service"]["recentThreads"] = (
    workspaceRoot,
    completedSources = [],
  ) => Stream.unwrap(prepareRecentThreads(workspaceRoot, completedSources));

  return AgentSessionScanner.of({ scan, recentThreads });
});

export const layer = Layer.effect(AgentSessionScanner, make).pipe(
  Layer.provide(ProcessRunner.layer),
);
