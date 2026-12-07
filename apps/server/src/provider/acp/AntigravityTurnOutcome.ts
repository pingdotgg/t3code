// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { protoFields } from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_TYPE_USER_INPUT: marks the start of a user prompt, bounding prior wakes.
const USER_INPUT_STEP_TYPE = 14;
// CORTEX_STEP_STATUS_DONE.
const DONE_STEP_STATUS = 3;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true });
const utf8LossyDecoder = new TextDecoder();
const utf8Encoder = new TextEncoder();
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const decodeVerificationError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.Literal("PERMISSION_DENIED"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const decodeVerificationErrorInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ validation_url: Schema.optionalKey(Schema.Unknown) })),
    ),
  }),
);
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly index: number;
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const readSteps = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        // Hold one read snapshot across upper-bound, step, and progress queries.
        database.exec("BEGIN");
        try {
          const hasSteps =
            database
              .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
              .get() !== undefined;
          return hasSteps ? read(database) : undefined;
        } finally {
          if (database.isTransaction) {
            try {
              database.exec("ROLLBACK");
            } catch {
              // Preserve any original read failure if SQLite already ended the transaction.
            }
          }
        }
      } finally {
        database.close();
      }
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

interface StepInspection {
  readonly newest: LastStep;
  readonly selected: LastStep | undefined;
  readonly hasPlannerResponseAfterBound: boolean;
  readonly progressLowerBound: number;
  readonly completionLowerBound: number | undefined;
  readonly ownUserInputIndex: number | undefined;
  readonly provenOwnUserInputIndex: number | undefined;
  readonly errorExclusionIndex: number | undefined;
}

const parseStep = (
  row: Record<string, unknown> | undefined,
  reachedModel: boolean,
): LastStep | undefined => {
  if (typeof row?.idx !== "number" || typeof row?.type !== "number") return undefined;
  return {
    index: row.idx,
    type: row.type,
    status: typeof row.status === "number" ? row.status : null,
    payload: row.payload instanceof Uint8Array ? row.payload : null,
    reachedModel,
  };
};

const isPlainTextBytes = (bytes: Uint8Array): boolean => {
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      return false;
    }
  }
  return true;
};

const isValidStrictUtf8 = (bytes: Uint8Array): boolean => {
  try {
    utf8StrictDecoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
};

// Avoid interpreting printable plain text (such as Markdown bullets `* ...`) as protobuf fields.
const hasStructuralProtoEvidence = (bytes: Uint8Array): boolean =>
  bytes.byteLength > 0 &&
  (bytes[0] === 0x0a || !isPlainTextBytes(bytes) || !isValidStrictUtf8(bytes));

const extractUserInputCandidateStrings = (
  payload: Uint8Array,
  minByteLength: number,
): Array<string> => {
  const candidates: Array<string> = [];
  const pushUtf8 = (bytes: Uint8Array) => {
    if (bytes.byteLength < minByteLength) return;
    try {
      const decoded = utf8StrictDecoder.decode(bytes).trim();
      if (decoded.length > 0) {
        candidates.push(decoded);
      }
    } catch {
      // Ignore non-UTF-8 binary fields such as embedded attachments.
    }
  };
  const visit = (bytes: Uint8Array, depth: number): boolean => {
    if (!hasStructuralProtoEvidence(bytes)) return false;
    let fields: ReadonlyArray<readonly [number, Uint8Array]>;
    try {
      fields = protoFields(bytes);
    } catch {
      return false;
    }
    if (fields.length === 0) return false;
    for (const [, value] of fields) {
      if (value.byteLength === 0) continue;
      if (depth < 4) {
        visit(value, depth + 1);
      }
      pushUtf8(value);
    }
    return true;
  };
  const parsedProto = visit(payload, 0);
  if (
    (!parsedProto || isPlainTextBytes(payload) || candidates.length === 0) &&
    payload.byteLength >= minByteLength
  ) {
    const raw = utf8LossyDecoder.decode(payload).trim();
    if (raw.length > 0) {
      candidates.push(raw);
    }
  }
  return candidates;
};

const EXTERNAL_CONTEXT_PREFIX = /^<external_([a-zA-Z0-9_-]+)(?:[^>]*)>[\s\S]*?<\/external_\1>\s*/;

const stripLeadingAppContextBlocks = (candidate: string): string => {
  let rest = candidate;
  while (true) {
    if (rest.startsWith("<t3_app_context>")) {
      const endIndex = rest.indexOf("</t3_app_context>");
      if (endIndex === -1) break;
      rest = rest.slice(endIndex + "</t3_app_context>".length).trimStart();
      continue;
    }
    const externalMatch = EXTERNAL_CONTEXT_PREFIX.exec(rest);
    if (externalMatch !== null) {
      rest = rest.slice(externalMatch[0].length);
      continue;
    }
    break;
  }
  return rest;
};

const AGENT_FEEDBACK_INSTRUCTION_LINES: ReadonlySet<string> = new Set([
  "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
]);

const isRuntimeInstructionsSuffix = (tail: string): boolean => {
  if (!tail.startsWith("<runtime_info>")) return false;
  const infoEnd = tail.indexOf("</runtime_info>");
  if (infoEnd === -1) return false;
  let rest = tail.slice(infoEnd + "</runtime_info>".length);
  if (rest.startsWith("\n\n<pull_request_linking>")) {
    const prEnd = rest.indexOf("</pull_request_linking>");
    if (prEnd === -1) return false;
    rest = rest.slice(prEnd + "</pull_request_linking>".length);
  }
  if (rest.startsWith("\n") && !rest.startsWith("\n\n")) {
    const nextBlank = rest.indexOf("\n\n", 1);
    const feedbackLine = nextBlank === -1 ? rest.slice(1) : rest.slice(1, nextBlank);
    if (AGENT_FEEDBACK_INSTRUCTION_LINES.has(feedbackLine)) {
      rest = nextBlank === -1 ? "" : rest.slice(nextBlank);
    }
  }
  if (rest.startsWith("\n\n<workspace_folders>")) {
    const wsEnd = rest.indexOf("</workspace_folders>");
    if (wsEnd === -1) return false;
    rest = rest.slice(wsEnd + "</workspace_folders>".length);
  }
  return rest.trim().length === 0;
};

const extractWrappedUserRequest = (candidate: string): string | undefined => {
  const normalized = stripLeadingAppContextBlocks(candidate);
  const headerEndMarker = normalized.startsWith("<t3_code_instructions>")
    ? "</t3_code_instructions>\n\n<user_request>\n"
    : normalized.startsWith("<t3_code_orchestration_instructions>")
      ? "</t3_code_orchestration_instructions>\n\n<user_request>\n"
      : undefined;
  if (headerEndMarker === undefined) return undefined;
  const markerIndex = normalized.indexOf(headerEndMarker);
  if (markerIndex === -1) return undefined;
  const bodyStart = markerIndex + headerEndMarker.length;
  const closingTag = "\n</user_request>";
  const closingIndex = normalized.lastIndexOf(closingTag);
  if (closingIndex >= bodyStart) {
    const afterClosing = normalized.slice(closingIndex + closingTag.length);
    if (
      afterClosing.length === 0 ||
      ((afterClosing.startsWith("<runtime_info>") ||
        afterClosing.startsWith("\n<runtime_info>") ||
        afterClosing.startsWith("\n\n<runtime_info>")) &&
        isRuntimeInstructionsSuffix(afterClosing.trimStart()))
    ) {
      return normalized.slice(bodyStart, closingIndex).trim();
    }
  }
  return undefined;
};

const stripTrailingRuntimeInfo = (text: string): string => {
  const runtimeStart = text.lastIndexOf("<runtime_info>");
  if (runtimeStart > 0 && isRuntimeInstructionsSuffix(text.slice(runtimeStart))) {
    return text.slice(0, runtimeStart).trim();
  }
  return text;
};

const normalizeUnanchoredPromptNeedles = (
  expectedRaw: string | ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const rawList = typeof expectedRaw === "string" ? [expectedRaw] : expectedRaw;
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const item of rawList) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
};

const MAX_UNANCHORED_PROTO_PREFIX_BYTES = 16 * 1024;
const MAX_UNANCHORED_PREFIX_SOURCE_ROW_BYTES = 2 * 1024 * 1024;
const MAX_UNANCHORED_PREFIX_SOURCE_TOTAL_BYTES = 4 * 1024 * 1024;

// Extracts only complete, small protobuf text fields from a bounded leading prefix so
// multi-MiB attachment rows never need to be loaded or decoded in full.
const extractLeadingProtoTextFields = (
  prefix: Uint8Array,
  minByteLength: number,
): Array<string> => {
  if (prefix.byteLength === 0) return [];
  // Require binary/non-UTF-8 evidence on a truncated slice so raw plain text starting with `\n`
  // (`0x0a`) is never misparsed as a protobuf length-delimited field.
  if (isPlainTextBytes(prefix) && isValidStrictUtf8(prefix)) {
    return [];
  }
  const candidates: Array<string> = [];
  const pushUtf8 = (bytes: Uint8Array) => {
    if (bytes.byteLength < minByteLength) return;
    try {
      const decoded = utf8StrictDecoder.decode(bytes).trim();
      if (decoded.length > 0) {
        candidates.push(decoded);
      }
    } catch {
      // Ignore non-UTF-8 binary fields.
    }
  };
  let offset = 0;
  let sawTruncatedField = false;
  const readVarint = (): number | undefined => {
    let value = 0;
    let multiplier = 1;
    for (let i = 0; i < 10; i += 1) {
      if (offset >= prefix.byteLength) return undefined;
      const byte = prefix[offset++]!;
      value += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return value;
      multiplier *= 128;
    }
    return undefined;
  };
  while (offset < prefix.byteLength) {
    const tag = readVarint();
    if (tag === undefined || tag === 0) break;
    const wireType = tag & 7;
    if (wireType === 0) {
      if (readVarint() === undefined) break;
    } else if (wireType === 1) {
      if (offset + 8 > prefix.byteLength) break;
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > prefix.byteLength) break;
      offset += 4;
    } else if (wireType === 2) {
      const length = readVarint();
      if (length === undefined || length < 0) break;
      if (offset + length > prefix.byteLength) {
        sawTruncatedField = true;
        break;
      }
      const slice = prefix.subarray(offset, offset + length);
      offset += length;
      if (slice.byteLength > 0) {
        for (const nested of extractUserInputCandidateStrings(slice, minByteLength)) {
          candidates.push(nested);
        }
        pushUtf8(slice);
      }
    } else {
      return [];
    }
  }
  return sawTruncatedField ? candidates : [];
};

interface PreparedUnanchoredRow {
  readonly idx: number;
  readonly size: number;
  readonly candidates: ReadonlySet<string> | undefined;
}

const loadPreparedUnanchoredRows = (
  database: NodeSqlite.DatabaseSync,
  maxInclusiveIndex: number,
  rowLimit: number,
  minByteLength: number,
): ReadonlyArray<PreparedUnanchoredRow> => {
  const metaRows = database
    .prepare(
      `SELECT idx,
         typeof(step_payload) AS payloadType,
         octet_length(step_payload) AS size
       FROM steps WHERE idx <= ? AND step_type = ? ORDER BY idx DESC LIMIT ?`,
    )
    .all(maxInclusiveIndex, USER_INPUT_STEP_TYPE, rowLimit)
    .reverse();
  if (metaRows.length === 0) return [];
  const selectPayload = database.prepare("SELECT step_payload AS payload FROM steps WHERE idx = ?");
  const selectBlobPrefix = database.prepare(
    "SELECT substr(step_payload, 1, ?) AS prefix FROM steps WHERE idx = ?",
  );
  let decodedBytes = 0;
  let prefixSourceBytes = 0;
  const rows: Array<PreparedUnanchoredRow> = [];
  for (const meta of metaRows) {
    if (typeof meta?.idx !== "number") continue;
    const size = typeof meta.size === "number" ? meta.size : 0;
    if (
      size <= MAX_ALIGNMENT_SINGLE_ROW_BYTES &&
      decodedBytes + size <= MAX_ALIGNMENT_DECODED_BYTES_PER_CHECK
    ) {
      const payloadRow = selectPayload.get(meta.idx);
      const payload = payloadRow?.payload;
      decodedBytes += size;
      const candidates = new Set<string>();
      if (typeof payload === "string") {
        pushCanonicalUserInputCandidates(candidates, payload.trim());
      } else if (payload instanceof Uint8Array) {
        for (const candidate of extractUserInputCandidateStrings(payload, minByteLength)) {
          pushCanonicalUserInputCandidates(candidates, candidate);
        }
      }
      rows.push({ idx: meta.idx, size, candidates });
    } else if (
      meta.payloadType === "blob" &&
      size > MAX_ALIGNMENT_SINGLE_ROW_BYTES &&
      size <= MAX_UNANCHORED_PREFIX_SOURCE_ROW_BYTES &&
      prefixSourceBytes + size <= MAX_UNANCHORED_PREFIX_SOURCE_TOTAL_BYTES &&
      decodedBytes + MAX_UNANCHORED_PROTO_PREFIX_BYTES <= MAX_ALIGNMENT_DECODED_BYTES_PER_CHECK
    ) {
      // SQLite materializes the full BLOB before substr(), so charge the source row size too.
      prefixSourceBytes += size;
      const prefixRow = selectBlobPrefix.get(MAX_UNANCHORED_PROTO_PREFIX_BYTES, meta.idx);
      const prefix = prefixRow?.prefix;
      decodedBytes += MAX_UNANCHORED_PROTO_PREFIX_BYTES;
      if (prefix instanceof Uint8Array) {
        const leadingFields = extractLeadingProtoTextFields(prefix, minByteLength);
        if (leadingFields.length > 0) {
          const candidates = new Set<string>();
          for (const candidate of leadingFields) {
            pushCanonicalUserInputCandidates(candidates, candidate);
          }
          rows.push({ idx: meta.idx, size, candidates });
          continue;
        }
      }
      rows.push({ idx: meta.idx, size, candidates: undefined });
    } else {
      rows.push({ idx: meta.idx, size, candidates: undefined });
    }
  }
  return rows;
};

const MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES = 128;
const MAX_OVERFLOW_ANCHOR_SCAN_ENTRIES = 4096;
const MAX_ALIGNMENT_SINGLE_ROW_BYTES = 512 * 1024;
const MAX_ALIGNMENT_DECODED_BYTES_PER_CHECK = 1024 * 1024;
const CLEAN_PREFIX_COMPACT_THRESHOLD = 16;

const WILDCARD_SEQUENCE_ENTRY: PromptSequenceEntry = {
  needle: [],
  settled: true,
  maybeRejected: false,
  confirmedAbsent: false,
};

interface PreparedSequenceEntry {
  readonly entry: PromptSequenceEntry;
  readonly confirmedAbsent: boolean;
  readonly isWildcard: boolean;
  readonly needles: ReadonlyArray<string>;
}

interface AlignmentRow {
  readonly idx: number;
  readonly size: number;
  readonly candidates: ReadonlySet<string> | undefined;
  readonly overBudget: boolean;
}

const canSkipSequenceEntry = (entry: PromptSequenceEntry): boolean =>
  entry.confirmedAbsent || entry.maybeRejected || !entry.settled;

const pushCanonicalUserInputCandidates = (target: Set<string>, candidate: string): void => {
  if (candidate.length === 0) return;
  target.add(candidate);
  const wrapped = extractWrappedUserRequest(candidate);
  if (wrapped !== undefined && wrapped.length > 0) {
    target.add(wrapped);
  }
  const stripped = stripTrailingRuntimeInfo(stripLeadingAppContextBlocks(candidate));
  if (stripped.length > 0) {
    target.add(stripped);
  }
};

const prepareSequenceEntries = (
  seq: ReadonlyArray<PromptSequenceEntry>,
): {
  readonly prepared: ReadonlyArray<PreparedSequenceEntry>;
  readonly minByteLength: number;
} => {
  let minByteLength = Number.POSITIVE_INFINITY;
  const prepared = seq.map((entry) => {
    if (entry.confirmedAbsent) {
      return { entry, confirmedAbsent: true, isWildcard: false, needles: [] as const };
    }
    const needles = normalizeUnanchoredPromptNeedles(entry.needle);
    if (needles.length === 0) {
      return { entry, confirmedAbsent: false, isWildcard: true, needles };
    }
    for (const expected of needles) {
      const len = utf8Encoder.encode(expected).byteLength;
      if (len < minByteLength) minByteLength = len;
    }
    return { entry, confirmedAbsent: false, isWildcard: false, needles };
  });
  return {
    prepared,
    minByteLength: Number.isFinite(minByteLength) ? minByteLength : 1,
  };
};

const loadAlignmentRows = (
  database: NodeSqlite.DatabaseSync,
  anchorStartIndex: number,
  maxInclusiveIndex: number | undefined,
  rowLimit: number,
  minByteLength: number,
  decodeFromEnd = false,
): ReadonlyArray<AlignmentRow> => {
  const metaRows =
    maxInclusiveIndex === undefined
      ? database
          .prepare(
            "SELECT idx, octet_length(step_payload) AS size FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx ASC LIMIT ?",
          )
          .all(anchorStartIndex, USER_INPUT_STEP_TYPE, rowLimit)
      : database
          .prepare(
            "SELECT idx, octet_length(step_payload) AS size FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? ORDER BY idx ASC LIMIT ?",
          )
          .all(anchorStartIndex, maxInclusiveIndex, USER_INPUT_STEP_TYPE, rowLimit);
  if (metaRows.length === 0) return [];
  const validMeta: Array<{ readonly idx: number; readonly size: number }> = [];
  for (const meta of metaRows) {
    if (typeof meta?.idx !== "number") continue;
    validMeta.push({ idx: meta.idx, size: typeof meta.size === "number" ? meta.size : 0 });
  }
  if (validMeta.length === 0) return [];
  const selectPayload = database.prepare("SELECT step_payload AS payload FROM steps WHERE idx = ?");
  let decodedBytes = 0;
  const rows: Array<AlignmentRow> = validMeta.map(({ idx, size }) => ({
    idx,
    size,
    candidates: undefined,
    overBudget: true,
  }));
  const start = decodeFromEnd ? validMeta.length - 1 : 0;
  const end = decodeFromEnd ? -1 : validMeta.length;
  const step = decodeFromEnd ? -1 : 1;
  for (let i = start; i !== end; i += step) {
    const { idx, size } = validMeta[i]!;
    if (
      size <= MAX_ALIGNMENT_SINGLE_ROW_BYTES &&
      decodedBytes + size <= MAX_ALIGNMENT_DECODED_BYTES_PER_CHECK
    ) {
      const payloadRow = selectPayload.get(idx);
      const payload = payloadRow?.payload;
      decodedBytes += size;
      const candidates = new Set<string>();
      if (typeof payload === "string") {
        pushCanonicalUserInputCandidates(candidates, payload.trim());
      } else if (payload instanceof Uint8Array) {
        for (const candidate of extractUserInputCandidateStrings(payload, minByteLength)) {
          pushCanonicalUserInputCandidates(candidates, candidate);
        }
      }
      rows[i] = { idx, size, candidates, overBudget: false };
    }
  }
  return rows;
};

const canMatchPreparedSequenceEntry = (
  prepared: PreparedSequenceEntry,
  row: AlignmentRow,
): boolean => {
  if (prepared.confirmedAbsent) return false;
  if (prepared.isWildcard || row.overBudget) return true;
  const candidates = row.candidates;
  if (candidates === undefined) return true;
  for (const expected of prepared.needles) {
    if (candidates.has(expected)) return true;
  }
  return false;
};

const buildSequenceForwardDp = (
  seq: ReadonlyArray<PromptSequenceEntry>,
  rowCount: number,
  canMatch: ReadonlyArray<Uint8Array>,
): Array<Uint8Array> => {
  const n = seq.length;
  const fwd: Array<Uint8Array> = Array.from({ length: n + 1 }, () => new Uint8Array(rowCount + 1));
  fwd[0]![0] = 1;
  for (let i = 0; i < n; i += 1) {
    const skippable = canSkipSequenceEntry(seq[i]!);
    const cur = fwd[i]!;
    const next = fwd[i + 1]!;
    const matchRow = canMatch[i]!;
    for (let j = 0; j <= rowCount; j += 1) {
      if (cur[j] === 0) continue;
      if (skippable) next[j] = 1;
      if (j < rowCount && matchRow[j] === 1) next[j + 1] = 1;
    }
  }
  return fwd;
};

const buildSequenceBackwardDp = (
  seq: ReadonlyArray<PromptSequenceEntry>,
  effectiveM: number,
  canMatch: ReadonlyArray<Uint8Array>,
  minPrefixM: number = effectiveM,
): Array<Uint8Array> => {
  const n = seq.length;
  const bwd: Array<Uint8Array> = Array.from(
    { length: n + 1 },
    () => new Uint8Array(effectiveM + 1),
  );
  for (let i = 0; i <= n; i += 1) {
    bwd[i]![effectiveM] = 1;
  }
  for (let j = minPrefixM; j < effectiveM; j += 1) {
    bwd[n]![j] = 1;
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    const skippable = canSkipSequenceEntry(seq[i]!);
    const cur = bwd[i]!;
    const next = bwd[i + 1]!;
    const matchRow = canMatch[i]!;
    for (let j = effectiveM - 1; j >= 0; j -= 1) {
      if ((skippable && next[j] === 1) || (matchRow[j] === 1 && next[j + 1] === 1)) {
        cur[j] = 1;
      }
    }
  }
  return bwd;
};

const buildSequenceTailExhausted = (
  fwd: ReadonlyArray<Uint8Array>,
  effectiveM: number,
): Uint8Array => {
  const tailExhausted = new Uint8Array(fwd.length);
  let seen = 0;
  for (let i = 0; i < fwd.length; i += 1) {
    if (fwd[i]![effectiveM] === 1) seen = 1;
    tailExhausted[i] = seen;
  }
  return tailExhausted;
};

const alignedPredecessorFloorFromDp = (
  effectiveM: number,
  fwd: ReadonlyArray<Uint8Array>,
  bwd: ReadonlyArray<Uint8Array>,
  rows: ReadonlyArray<AlignmentRow>,
  targetIndex: number,
): number | undefined => {
  if (targetIndex <= 0 || effectiveM === 0) return undefined;
  let minRowsBeforeTarget = effectiveM;
  for (let j = 0; j <= effectiveM; j += 1) {
    if (fwd[targetIndex]![j] === 1 && bwd[targetIndex]![j] === 1) {
      minRowsBeforeTarget = j;
      break;
    }
  }
  return minRowsBeforeTarget > 0 ? rows[minRowsBeforeTarget - 1]!.idx : undefined;
};

const compactChainPrefix = (chain: PromptSequenceChain, count: number): void => {
  const removed = chain.entries.splice(0, count);
  if (chain.compactedEntries === undefined) {
    chain.compactedEntries = removed;
  } else {
    chain.compactedEntries.push(...removed);
  }
  chain.baseIndex += count;
};

const compactAlignedSequenceChain = (
  chain: PromptSequenceChain,
  rows: ReadonlyArray<AlignmentRow>,
  effectiveM: number,
  canMatch: ReadonlyArray<Uint8Array>,
  fwd: ReadonlyArray<Uint8Array>,
  bwd: ReadonlyArray<Uint8Array>,
  maxPrefixLength: number = chain.entries.length - 1,
  leadingWildcardCount = 0,
): boolean => {
  const limit = Math.min(maxPrefixLength, chain.entries.length - 1);
  if (limit <= 0 || effectiveM === 0) return false;
  const priorChainAnchor = chain.baseIndex > 0 ? chain.anchorStartIndex : undefined;
  const tailExhausted = buildSequenceTailExhausted(fwd, effectiveM);
  const summaries: Array<{
    readonly resolvedRowIndex?: number;
    readonly confirmedAbsent?: boolean;
    readonly resolvedBounds?: {
      readonly index: number | undefined;
      readonly completionIndex: number | undefined;
      readonly errorExclusionIndex: number | undefined;
    };
  }> = [];
  let compactPrefixLength = 0;
  let compactAnchorRowIndex: number | undefined = undefined;
  for (let i = 0; i < limit; i += 1) {
    const entry = chain.entries[i]!;
    if (!entry.settled && !entry.confirmedAbsent) break;
    const dpIndex = i + leadingWildcardCount;
    let canBeUnmatched = tailExhausted[dpIndex] === 1;
    if (!canBeUnmatched && canSkipSequenceEntry(entry)) {
      for (let j = 0; j < effectiveM; j += 1) {
        if (fwd[dpIndex]![j] === 1 && bwd[dpIndex + 1]![j] === 1) {
          canBeUnmatched = true;
          break;
        }
      }
    }
    let minJ = -1;
    let maxJ = -1;
    for (let j = 0; j < effectiveM; j += 1) {
      if (fwd[dpIndex]![j] === 1 && canMatch[dpIndex]![j] === 1 && bwd[dpIndex + 1]![j + 1] === 1) {
        if (minJ === -1) minJ = j;
        maxJ = j;
      }
    }
    if (!canBeUnmatched && minJ !== -1 && minJ === maxJ) {
      summaries.push({ resolvedRowIndex: rows[minJ]!.idx });
      compactPrefixLength = i + 1;
      compactAnchorRowIndex = rows[minJ]!.idx;
    } else if (minJ === -1 && tailExhausted[dpIndex] === 0) {
      summaries.push({ confirmedAbsent: true });
    } else {
      // Ambiguous settled entries before a later uniquely aligned anchor freeze their exact bounds
      // so the settled group compacts through the anchor without losing earlier watcher context.
      const minIdx = minJ === -1 ? undefined : rows[minJ]!.idx;
      const maxIdx = maxJ === -1 ? undefined : rows[maxJ]!.idx;
      summaries.push({
        resolvedBounds: {
          index: canBeUnmatched ? undefined : minIdx,
          completionIndex: canBeUnmatched ? undefined : maxIdx,
          errorExclusionIndex: minIdx,
        },
      });
    }
  }
  if (compactPrefixLength === 0 || compactAnchorRowIndex === undefined) return false;
  const isSummaryAbsent = (summary: (typeof summaries)[number]): boolean =>
    summary.confirmedAbsent === true ||
    (summary.resolvedBounds !== undefined &&
      summary.resolvedBounds.index === undefined &&
      summary.resolvedBounds.errorExclusionIndex === undefined);
  const suffixMinCandidateIdx: Array<number | undefined> = Array.from(
    { length: compactPrefixLength },
    () => undefined,
  );
  let runningMinCandidateIdx: number | undefined = undefined;
  for (let i = compactPrefixLength - 1; i >= 0; i -= 1) {
    const summary = summaries[i]!;
    const ownCandidateIdx = summary.resolvedRowIndex ?? summary.resolvedBounds?.errorExclusionIndex;
    if (
      ownCandidateIdx !== undefined &&
      (runningMinCandidateIdx === undefined || ownCandidateIdx < runningMinCandidateIdx)
    ) {
      runningMinCandidateIdx = ownCandidateIdx;
    }
    suffixMinCandidateIdx[i] = runningMinCandidateIdx;
  }
  for (let i = 0; i < compactPrefixLength; i += 1) {
    const entry = chain.entries[i]!;
    const summary = summaries[i]!;
    const predFloor = maxDefined(
      priorChainAnchor,
      alignedPredecessorFloorFromDp(effectiveM, fwd, bwd, rows, i + leadingWildcardCount),
    );
    if (predFloor !== undefined) {
      entry.resolvedPredecessorIndex = maxDefined(entry.resolvedPredecessorIndex, predFloor);
    }
    if (summary.resolvedRowIndex !== undefined) {
      entry.resolvedRowIndex = summary.resolvedRowIndex;
      entry.maybeRejected = false;
    } else if (isSummaryAbsent(summary)) {
      entry.confirmedAbsent = true;
      entry.maybeRejected = false;
      for (let k = i + 1; k < compactPrefixLength; k += 1) {
        const nextSummary = summaries[k]!;
        if (isSummaryAbsent(nextSummary)) continue;
        if (nextSummary.resolvedRowIndex !== undefined) {
          entry.resolvedAbsentSuccessor = { _tag: "found", index: nextSummary.resolvedRowIndex };
        } else if (nextSummary.resolvedBounds !== undefined) {
          if (nextSummary.resolvedBounds.index !== undefined) {
            entry.resolvedAbsentSuccessor = {
              _tag: "found",
              index: nextSummary.resolvedBounds.index,
            };
          } else {
            const earliestCandidateIndex =
              suffixMinCandidateIdx[k] ?? nextSummary.resolvedBounds.errorExclusionIndex;
            if (earliestCandidateIndex !== undefined) {
              entry.resolvedAbsentSuccessor = {
                _tag: "ambiguous",
                earliestCandidateIndex,
              };
            }
          }
        }
        break;
      }
    } else if (summary.resolvedBounds !== undefined) {
      entry.resolvedBounds = {
        ...summary.resolvedBounds,
        upperBoundCandidateIndex:
          suffixMinCandidateIdx[i] ?? summary.resolvedBounds.errorExclusionIndex,
      };
    }
  }
  chain.anchorStartIndex = compactAnchorRowIndex;
  compactChainPrefix(chain, compactPrefixLength);
  return true;
};

const buildEntryMinRowIndexes = (
  seq: ReadonlyArray<PromptSequenceEntry>,
  targetIndex?: number,
  minTargetRowIndex?: number,
): Array<number> => {
  const result = new Array<number>(seq.length);
  let runningMin = -1;
  for (let i = 0; i < seq.length; i += 1) {
    const entryMin = seq[i]!.minRowIndex;
    if (entryMin !== undefined && entryMin > runningMin) {
      runningMin = entryMin;
    }
    if (
      targetIndex !== undefined &&
      minTargetRowIndex !== undefined &&
      i >= targetIndex &&
      minTargetRowIndex > runningMin
    ) {
      runningMin = minTargetRowIndex;
    }
    result[i] = runningMin;
  }
  return result;
};

const compactOverflowUniqueAnchor = (
  database: NodeSqlite.DatabaseSync,
  chain: PromptSequenceChain,
  anchorStartIndex: number,
  effectiveExtraCompletion: number,
  maxInclusiveIndex?: number,
  hasChainAnchor = chain.anchorStartIndex !== undefined,
): boolean => {
  const n = chain.entries.length;
  if (
    chain.frozenAtReanchor === true ||
    n + effectiveExtraCompletion <= MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES ||
    n > MAX_OVERFLOW_ANCHOR_SCAN_ENTRIES
  ) {
    return false;
  }
  const { prepared, minByteLength } = prepareSequenceEntries(chain.entries);
  const needleOwner = new Map<string, number>();
  const firstEntryForNeedle = new Map<string, number>();
  const lastEntryForNeedle = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const prep = prepared[i]!;
    if (prep.confirmedAbsent) continue;
    if (prep.isWildcard) return false;
    for (const needle of prep.needles) {
      const prevOwner = needleOwner.get(needle);
      if (prevOwner === undefined) {
        needleOwner.set(needle, i);
        firstEntryForNeedle.set(needle, i);
      } else if (prevOwner !== i) {
        needleOwner.set(needle, -2);
      }
      lastEntryForNeedle.set(needle, i);
    }
  }
  const rowLimit = Math.max(n + effectiveExtraCompletion + 16, 64);
  const rows = loadAlignmentRows(
    database,
    anchorStartIndex,
    maxInclusiveIndex,
    rowLimit,
    minByteLength,
    true,
  );
  const m = rows.length;
  if (m === 0 || m >= rowLimit) return false;
  const candidateRowPos = new Map<string, number>();
  for (let j = 0; j < m; j += 1) {
    const row = rows[j]!;
    if (row.overBudget || row.candidates === undefined) continue;
    for (const candidate of row.candidates) {
      const prevPos = candidateRowPos.get(candidate);
      if (prevPos === undefined) {
        candidateRowPos.set(candidate, j);
      } else if (prevPos !== j) {
        candidateRowPos.set(candidate, -2);
      }
    }
  }
  const requiredBefore = new Int32Array(n + 1);
  const activeBefore = new Int32Array(n + 1);
  const entryMinRowIndexes = buildEntryMinRowIndexes(chain.entries);
  const firstActiveMinRowBefore = new Int32Array(n + 1);
  let runningFirstActiveMin = Number.POSITIVE_INFINITY;
  for (let i = 0; i < n; i += 1) {
    const entry = chain.entries[i]!;
    firstActiveMinRowBefore[i] = Number.isFinite(runningFirstActiveMin)
      ? runningFirstActiveMin
      : -1;
    if (!entry.confirmedAbsent && !Number.isFinite(runningFirstActiveMin)) {
      runningFirstActiveMin = entryMinRowIndexes[i]!;
    }
    requiredBefore[i + 1] =
      requiredBefore[i]! + (!entry.confirmedAbsent && !canSkipSequenceEntry(entry) ? 1 : 0);
    activeBefore[i + 1] = activeBefore[i]! + (entry.confirmedAbsent ? 0 : 1);
  }
  firstActiveMinRowBefore[n] = Number.isFinite(runningFirstActiveMin) ? runningFirstActiveMin : -1;
  const totalActive = activeBefore[n]!;
  // Compact at the earliest unique anchor that brings the remaining tail within the DP budget.
  const minK = Math.max(1, n - MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES);
  let anchorK = -1;
  let anchorMatchPos = -1;
  for (let k = minK; k < n; k += 1) {
    const prep = prepared[k]!;
    if (prep.confirmedAbsent || prep.isWildcard) continue;
    let matchPos: number | undefined = undefined;
    let uniqueRow = true;
    for (const needle of prep.needles) {
      const pos = candidateRowPos.get(needle);
      if (pos === undefined) continue;
      if (pos === -2 || (matchPos !== undefined && matchPos !== pos)) {
        uniqueRow = false;
        break;
      }
      matchPos = pos;
    }
    if (!uniqueRow || matchPos === undefined || matchPos < effectiveExtraCompletion) continue;
    const matchRow = rows[matchPos]!;
    if (matchRow.idx <= entryMinRowIndexes[k]!) continue;
    let uniqueEntry = true;
    for (const candidate of matchRow.candidates!) {
      const owner = needleOwner.get(candidate);
      if (owner !== undefined && owner !== k) {
        uniqueEntry = false;
        break;
      }
    }
    if (!uniqueEntry) continue;
    const minPrefixRequired = requiredBefore[k]!;
    const maxPrefixActive = activeBefore[k]!;
    if (matchPos < minPrefixRequired || matchPos > maxPrefixActive + effectiveExtraCompletion) {
      continue;
    }
    const maxSuffixActive = totalActive - activeBefore[k + 1]!;
    const suffixRowCount = m - 1 - matchPos;
    if (suffixRowCount > maxSuffixActive) continue;
    let rowsFeasible = true;
    for (let j = effectiveExtraCompletion; j < matchPos; j += 1) {
      const row = rows[j]!;
      if (row.overBudget || row.candidates === undefined) {
        if (maxPrefixActive === 0 || row.idx <= firstActiveMinRowBefore[k]!) {
          rowsFeasible = false;
          break;
        }
        continue;
      }
      let rowMatched = false;
      for (const candidate of row.candidates) {
        const firstIdx = firstEntryForNeedle.get(candidate);
        if (firstIdx !== undefined && firstIdx < k && row.idx > entryMinRowIndexes[firstIdx]!) {
          rowMatched = true;
          break;
        }
      }
      if (!rowMatched) {
        rowsFeasible = false;
        break;
      }
    }
    if (!rowsFeasible) continue;
    for (let j = matchPos + 1; j < m; j += 1) {
      const row = rows[j]!;
      if (row.overBudget || row.candidates === undefined) {
        continue;
      }
      let rowMatched = false;
      for (const candidate of row.candidates) {
        const lastIdx = lastEntryForNeedle.get(candidate);
        if (lastIdx !== undefined && lastIdx > k) {
          rowMatched = true;
          break;
        }
      }
      if (!rowMatched) {
        rowsFeasible = false;
        break;
      }
    }
    if (!rowsFeasible) continue;
    anchorK = k;
    anchorMatchPos = matchPos;
    break;
  }
  if (anchorK === -1 || anchorMatchPos === -1) return false;
  const prefixCandidateRows = new Map<string, Array<number>>();
  const overBudgetPrefixPositions: Array<number> = [];
  for (let j = 0; j < anchorMatchPos; j += 1) {
    const row = rows[j]!;
    if (row.overBudget || row.candidates === undefined) {
      overBudgetPrefixPositions.push(j);
      continue;
    }
    for (const candidate of row.candidates) {
      let list = prefixCandidateRows.get(candidate);
      if (list === undefined) {
        list = [];
        prefixCandidateRows.set(candidate, list);
      }
      list.push(j);
    }
  }
  const lowerBound = (sorted: ReadonlyArray<number>, target: number): number => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid]! < target) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  };
  const prefixTotalRequired = requiredBefore[anchorK]!;
  const prefixRowIndexes = rows.slice(0, anchorMatchPos).map((row) => row.idx);
  const earliestMatchingRowIdx: Array<number | undefined> = Array.from(
    { length: anchorK },
    () => undefined,
  );
  for (let i = 0; i < anchorK; i += 1) {
    const entry = chain.entries[i]!;
    if (entry.confirmedAbsent) continue;
    const reqBefore = requiredBefore[i]!;
    const reqAfter = prefixTotalRequired - requiredBefore[i + 1]!;
    const minRowIdx = entryMinRowIndexes[i]!;
    const minJByRowIdx = minRowIdx >= 0 ? lowerBound(prefixRowIndexes, minRowIdx + 1) : 0;
    const minJ = Math.max(reqBefore, minJByRowIdx);
    const maxJ = anchorMatchPos - 1 - reqAfter;
    let bestJ: number | undefined = undefined;
    if (minJ <= maxJ) {
      for (const needle of prepared[i]!.needles) {
        const list = prefixCandidateRows.get(needle);
        if (list === undefined) continue;
        const idx = lowerBound(list, minJ);
        const pos = idx < list.length ? list[idx] : undefined;
        if (pos !== undefined && pos <= maxJ && (bestJ === undefined || pos < bestJ)) {
          bestJ = pos;
        }
      }
      if (overBudgetPrefixPositions.length > 0) {
        const overIdx = lowerBound(overBudgetPrefixPositions, minJ);
        const overPos =
          overIdx < overBudgetPrefixPositions.length
            ? overBudgetPrefixPositions[overIdx]
            : undefined;
        if (overPos !== undefined && overPos <= maxJ && (bestJ === undefined || overPos < bestJ)) {
          bestJ = overPos;
        }
      }
    }
    if (bestJ !== undefined) {
      earliestMatchingRowIdx[i] = rows[bestJ]!.idx;
    } else if (!canSkipSequenceEntry(entry)) {
      return false;
    }
  }
  const anchorRowIdx = rows[anchorMatchPos]!.idx;
  const willBeAbsent: Array<boolean> = Array.from({ length: anchorK }, (_, i) => {
    const entry = chain.entries[i]!;
    return entry.confirmedAbsent || (entry.settled && earliestMatchingRowIdx[i] === undefined);
  });
  const suffixMinCandidateIdx: Array<number> = Array.from({ length: anchorK }, () => anchorRowIdx);
  let runningMin = anchorRowIdx;
  for (let i = anchorK - 1; i >= 0; i -= 1) {
    const candidateIdx = earliestMatchingRowIdx[i];
    if (candidateIdx !== undefined && candidateIdx < runningMin) {
      runningMin = candidateIdx;
    }
    suffixMinCandidateIdx[i] = runningMin;
  }
  const priorChainAnchor = chain.baseIndex > 0 ? chain.anchorStartIndex : undefined;
  const provenPrefixRowIdx: Array<number | undefined> = Array.from(
    { length: anchorK },
    () => undefined,
  );
  if (effectiveExtraCompletion === 0 && hasChainAnchor) {
    let activePos = 0;
    for (let i = 0; i < anchorK; i += 1) {
      const entry = chain.entries[i]!;
      if (entry.confirmedAbsent) continue;
      if (entry.maybeRejected || !entry.settled) break;
      if (activePos >= anchorMatchPos) break;
      const row = rows[activePos]!;
      if (
        row.idx <= entryMinRowIndexes[i]! ||
        (!row.overBudget &&
          row.candidates !== undefined &&
          !prepared[i]!.needles.some((needle) => row.candidates!.has(needle)))
      ) {
        break;
      }
      provenPrefixRowIdx[i] = row.idx;
      activePos += 1;
    }
  }
  for (let i = 0; i < anchorK; i += 1) {
    const entry = chain.entries[i]!;
    const reqBefore = requiredBefore[i]!;
    const predFloor = maxDefined(
      priorChainAnchor,
      reqBefore > 0 ? rows[reqBefore - 1]!.idx : undefined,
    );
    if (predFloor !== undefined) {
      entry.resolvedPredecessorIndex = maxDefined(entry.resolvedPredecessorIndex, predFloor);
    }
    if (willBeAbsent[i]) {
      entry.confirmedAbsent = true;
      entry.maybeRejected = false;
      let nextNonAbsent = -1;
      for (let j = i + 1; j < anchorK; j += 1) {
        if (!willBeAbsent[j]) {
          nextNonAbsent = j;
          break;
        }
      }
      entry.resolvedAbsentSuccessor =
        nextNonAbsent === -1
          ? { _tag: "found", index: anchorRowIdx }
          : provenPrefixRowIdx[nextNonAbsent] !== undefined
            ? { _tag: "found", index: provenPrefixRowIdx[nextNonAbsent]! }
            : { _tag: "ambiguous", earliestCandidateIndex: suffixMinCandidateIdx[nextNonAbsent]! };
    } else if (provenPrefixRowIdx[i] !== undefined) {
      entry.resolvedRowIndex = provenPrefixRowIdx[i]!;
      entry.resolvedBounds = undefined;
    } else {
      entry.resolvedBounds = {
        index: undefined,
        completionIndex: undefined,
        errorExclusionIndex: earliestMatchingRowIdx[i],
        upperBoundCandidateIndex: suffixMinCandidateIdx[i]!,
      };
    }
  }
  chain.anchorStartIndex = anchorMatchPos > 0 ? rows[anchorMatchPos - 1]!.idx : anchorStartIndex;
  compactChainPrefix(chain, anchorK);
  if (effectiveExtraCompletion > 0) {
    chain.extraCompletionResolved = true;
  }
  return true;
};

const compactCleanSettledPrefix = (
  database: NodeSqlite.DatabaseSync,
  chain: PromptSequenceChain,
  anchorStartIndex: number,
  maxInclusiveIndex?: number,
  maxPrefixLength: number = chain.entries.length - 1,
): void => {
  if (chain.entries.length < CLEAN_PREFIX_COMPACT_THRESHOLD) return;
  const limit = Math.min(maxPrefixLength, chain.entries.length - 1);
  if (limit <= 0) return;
  let prefixLength = 0;
  let activeCount = 0;
  while (prefixLength < limit) {
    const entry = chain.entries[prefixLength]!;
    if (!entry.settled || entry.maybeRejected) break;
    if (!entry.confirmedAbsent) activeCount += 1;
    prefixLength += 1;
  }
  if (prefixLength === 0 || activeCount === 0) return;
  const rows =
    maxInclusiveIndex === undefined
      ? database
          .prepare("SELECT idx FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx ASC LIMIT ?")
          .all(anchorStartIndex, USER_INPUT_STEP_TYPE, activeCount)
      : database
          .prepare(
            "SELECT idx FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? ORDER BY idx ASC LIMIT ?",
          )
          .all(anchorStartIndex, maxInclusiveIndex, USER_INPUT_STEP_TYPE, activeCount);
  if (rows.length === 0) return;
  const entryMinRowIndexes = buildEntryMinRowIndexes(chain.entries);
  let matchedRows = 0;
  let compactCount = 0;
  let lastMatchedIdx: number | undefined = undefined;
  for (let i = 0; i < prefixLength; i += 1) {
    const entry = chain.entries[i]!;
    if (entry.confirmedAbsent) {
      continue;
    }
    if (matchedRows >= rows.length) break;
    const rowIdx = rows[matchedRows]?.idx;
    if (typeof rowIdx !== "number" || rowIdx <= entryMinRowIndexes[i]!) break;
    entry.resolvedRowIndex = rowIdx;
    lastMatchedIdx = rowIdx;
    matchedRows += 1;
    compactCount = i + 1;
  }
  if (compactCount === 0 || lastMatchedIdx === undefined) return;
  let prevMatchedIdx = chain.baseIndex > 0 ? chain.anchorStartIndex : undefined;
  for (let i = 0; i < compactCount; i += 1) {
    const entry = chain.entries[i]!;
    if (prevMatchedIdx !== undefined) {
      entry.resolvedPredecessorIndex = maxDefined(entry.resolvedPredecessorIndex, prevMatchedIdx);
    }
    if (!entry.confirmedAbsent && entry.resolvedRowIndex !== undefined) {
      prevMatchedIdx = entry.resolvedRowIndex;
    }
  }
  let nextResolvedRowIndex: number | undefined = undefined;
  for (let i = compactCount - 1; i >= 0; i -= 1) {
    const entry = chain.entries[i]!;
    if (entry.confirmedAbsent) {
      if (nextResolvedRowIndex !== undefined) {
        entry.resolvedAbsentSuccessor = { _tag: "found", index: nextResolvedRowIndex };
      }
    } else if (entry.resolvedRowIndex !== undefined) {
      nextResolvedRowIndex = entry.resolvedRowIndex;
    }
  }
  chain.anchorStartIndex = lastMatchedIdx;
  compactChainPrefix(chain, compactCount);
};

const alignPromptSequenceTarget = (
  seq: ReadonlyArray<PromptSequenceEntry>,
  prepared: ReadonlyArray<PreparedSequenceEntry>,
  rows: ReadonlyArray<AlignmentRow>,
  targetIndex: number,
  minTargetRowIndex: number,
  allowTrailingExtraRows: boolean,
  pinnedEntry?: { readonly index: number; readonly rowIdx: number },
  maxTrailingExtraRows?: number,
  maxTargetRowIndex?: number,
  frozenAtStepIndex?: number,
):
  | {
      readonly matched: true;
      readonly minIndex: number | undefined;
      readonly maxIndex: number | undefined;
      readonly errorExclusionIndex: number | undefined;
      readonly effectiveM: number;
      readonly minTrailingPrefixM: number;
      readonly canMatch: ReadonlyArray<Uint8Array>;
      readonly fwd: ReadonlyArray<Uint8Array>;
      readonly bwd: ReadonlyArray<Uint8Array>;
      readonly tailExhausted: Uint8Array;
    }
  | { readonly matched: false } => {
  const n = seq.length;
  const m = rows.length;
  const entryMinRowIndexes = buildEntryMinRowIndexes(seq, targetIndex, minTargetRowIndex);
  const canMatch: Array<Uint8Array> = Array.from({ length: n }, (_, i) => {
    const matchRow = new Uint8Array(m);
    const prep = prepared[i]!;
    const entryMinRowIdx = entryMinRowIndexes[i]!;
    for (let j = 0; j < m; j += 1) {
      const row = rows[j]!;
      if (row.idx <= entryMinRowIdx) continue;
      if (i <= targetIndex && maxTargetRowIndex !== undefined && row.idx >= maxTargetRowIndex) {
        continue;
      }
      if (pinnedEntry !== undefined) {
        if (i === pinnedEntry.index && row.idx !== pinnedEntry.rowIdx) continue;
        if (i > pinnedEntry.index && row.idx <= pinnedEntry.rowIdx) continue;
        if (i < pinnedEntry.index && row.idx >= pinnedEntry.rowIdx) continue;
      }
      if (canMatchPreparedSequenceEntry(prep, row)) {
        matchRow[j] = 1;
      }
    }
    return matchRow;
  });
  const fwd = buildSequenceForwardDp(seq, m, canMatch);
  let nonTrailingRowCount = 0;
  if (frozenAtStepIndex !== undefined) {
    while (nonTrailingRowCount < m && rows[nonTrailingRowCount]!.idx <= frozenAtStepIndex) {
      nonTrailingRowCount += 1;
    }
  }
  const minTrailingPrefixM = !allowTrailingExtraRows
    ? m
    : Math.max(
        nonTrailingRowCount,
        maxTrailingExtraRows !== undefined ? Math.max(0, m - maxTrailingExtraRows) : 0,
      );
  const effectiveM = m;
  const bwd = buildSequenceBackwardDp(seq, effectiveM, canMatch, minTrailingPrefixM);
  if (bwd[0]![0] === 0) {
    return { matched: false };
  }
  const tailExhausted = buildSequenceTailExhausted(fwd, effectiveM);
  const canBeTailUnmatched = tailExhausted[targetIndex] === 1;
  let canBeMidSkipped = false;
  if (canSkipSequenceEntry(seq[targetIndex]!)) {
    for (let j = 0; j < effectiveM; j += 1) {
      if (fwd[targetIndex]![j] === 1 && bwd[targetIndex + 1]![j] === 1) {
        canBeMidSkipped = true;
        break;
      }
    }
  }
  const canBeUnmatched = canBeTailUnmatched || canBeMidSkipped;
  let minIndex: number | undefined = undefined;
  let maxIndex: number | undefined = undefined;
  for (let j = 0; j < effectiveM; j += 1) {
    if (
      fwd[targetIndex]![j] === 1 &&
      canMatch[targetIndex]![j] === 1 &&
      bwd[targetIndex + 1]![j + 1] === 1
    ) {
      const rowIdx = rows[j]!.idx;
      if (minIndex === undefined) minIndex = rowIdx;
      maxIndex = rowIdx;
    }
  }
  return {
    matched: true,
    minIndex: canBeUnmatched ? undefined : minIndex,
    maxIndex: canBeUnmatched ? undefined : maxIndex,
    errorExclusionIndex: minIndex,
    effectiveM,
    minTrailingPrefixM,
    canMatch,
    fwd,
    bwd,
    tailExhausted,
  };
};

const maxDefined = (...values: ReadonlyArray<number | undefined>): number | undefined => {
  let result: number | undefined = undefined;
  for (const value of values) {
    if (value !== undefined && (result === undefined || value > result)) {
      result = value;
    }
  }
  return result;
};

const selectLastWithinLimit = (
  database: NodeSqlite.DatabaseSync,
  afterIndex: number,
  limit: number,
  exclusiveUpperIndex?: number,
): number | undefined => {
  if (limit <= 0) return undefined;
  const rows =
    exclusiveUpperIndex === undefined
      ? database
          .prepare("SELECT idx FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx ASC LIMIT ?")
          .all(afterIndex, USER_INPUT_STEP_TYPE, limit)
      : database
          .prepare(
            "SELECT idx FROM steps WHERE idx > ? AND idx < ? AND step_type = ? ORDER BY idx ASC LIMIT ?",
          )
          .all(afterIndex, exclusiveUpperIndex, USER_INPUT_STEP_TYPE, limit);
  const last = rows.at(-1)?.idx;
  return typeof last === "number" ? last : undefined;
};

const alignedPredecessorFloor = (
  aligned: Extract<ReturnType<typeof alignPromptSequenceTarget>, { readonly matched: true }>,
  rows: ReadonlyArray<AlignmentRow>,
  targetIndex: number,
): number | undefined =>
  alignedPredecessorFloorFromDp(aligned.effectiveM, aligned.fwd, aligned.bwd, rows, targetIndex);

const countTrailingActiveChainEntries = (
  chain: PromptSequenceChain,
  localIndex: number,
): number => {
  let count = 0;
  for (let i = localIndex + 1; i < chain.entries.length; i += 1) {
    if (!chain.entries[i]!.confirmedAbsent) {
      count += 1;
    }
  }
  return count;
};

const buildLeadingWildcardSequence = (
  baseSeq: ReadonlyArray<PromptSequenceEntry>,
  basePrepared: ReadonlyArray<PreparedSequenceEntry>,
  leadingWildcardCount: number,
): {
  readonly seq: ReadonlyArray<PromptSequenceEntry>;
  readonly prepared: ReadonlyArray<PreparedSequenceEntry>;
} => {
  if (leadingWildcardCount === 0) {
    return { seq: baseSeq, prepared: basePrepared };
  }
  const leadingWildcards = Array.from(
    { length: leadingWildcardCount },
    () => WILDCARD_SEQUENCE_ENTRY,
  );
  return {
    seq: [...leadingWildcards, ...baseSeq],
    prepared: [
      ...leadingWildcards.map((entry) => ({
        entry,
        confirmedAbsent: false,
        isWildcard: true,
        needles: [] as const,
      })),
      ...basePrepared,
    ],
  };
};

const isEntryProvenAbsentInAlignment = (
  evalSeq: ReadonlyArray<PromptSequenceEntry>,
  evalAligned: Extract<ReturnType<typeof alignPromptSequenceTarget>, { readonly matched: true }>,
  evalIndex: number,
): boolean => {
  const entry = evalSeq[evalIndex];
  if (
    entry === undefined ||
    entry.confirmedAbsent ||
    !entry.settled ||
    !canSkipSequenceEntry(entry)
  ) {
    return false;
  }
  if (evalAligned.tailExhausted[evalIndex] === 1) {
    return false;
  }
  for (let j = evalAligned.minTrailingPrefixM; j < evalAligned.effectiveM; j += 1) {
    if (evalAligned.fwd[evalIndex]![j] === 1) {
      return false;
    }
  }
  for (let j = 0; j < evalAligned.effectiveM; j += 1) {
    if (
      evalAligned.fwd[evalIndex]![j] === 1 &&
      evalAligned.canMatch[evalIndex]![j] === 1 &&
      evalAligned.bwd[evalIndex + 1]![j + 1] === 1
    ) {
      return false;
    }
  }
  return true;
};

const countProvenAbsentAfterInAllViable = (
  chain: PromptSequenceChain,
  viable: ReadonlyArray<{
    readonly w: number;
    readonly evalSeq: ReadonlyArray<PromptSequenceEntry>;
    readonly aligned: Extract<
      ReturnType<typeof alignPromptSequenceTarget>,
      { readonly matched: true }
    >;
  }>,
  afterLocalIndex: number,
): number => {
  if (viable.length === 0) return 0;
  let count = 0;
  for (let k = afterLocalIndex + 1; k < chain.entries.length; k += 1) {
    const entry = chain.entries[k]!;
    if (entry.confirmedAbsent || !entry.settled || !canSkipSequenceEntry(entry)) {
      continue;
    }
    if (
      viable.every((candidate) =>
        isEntryProvenAbsentInAlignment(candidate.evalSeq, candidate.aligned, k + candidate.w),
      )
    ) {
      count += 1;
    }
  }
  return count;
};

const effectiveSequenceExtraCompletionCount = (sequence: PromptSequenceContext): number =>
  sequence.chain.extraCompletionResolved === true ? 0 : sequence.extraCompletionPromptCount;

const chainNeedsSequenceAlignment = (chain: PromptSequenceChain, localTarget: number): boolean => {
  if (chain.entries.length === 0) {
    return false;
  }
  const unsettledCeiling = Math.max(localTarget, chain.entries.length - 1);
  for (let i = 0; i < chain.entries.length; i += 1) {
    const entry = chain.entries[i]!;
    if (entry.maybeRejected || (!entry.settled && !entry.confirmedAbsent && i < unsettledCeiling)) {
      return true;
    }
  }
  return false;
};

const entryConflictsWithUnattachedBaseline = (
  entry: PromptSequenceEntry | undefined,
  baselineStartIndex: number,
): boolean =>
  entry !== undefined &&
  (entry.bound === true ||
    (entry.minRowIndex !== undefined && baselineStartIndex > entry.minRowIndex));

const isConflictingUnattachedSequence = (
  baseline: PromptBaseline,
  sequence: PromptSequenceContext,
  localIndex?: number,
  explicitTargetEntry?: PromptSequenceEntry,
): boolean => {
  if (sequence.targetEntry !== undefined) return false;
  if (sequence.allowChainCompaction === false) return true;
  const { chain } = sequence;
  const baseSlotIndex = sequence.targetIndex - chain.baseIndex;
  if (baseSlotIndex < 0) return true;
  const baseSlotEntry = chain.entries[baseSlotIndex];
  const baseEntryIsExplicitTarget =
    explicitTargetEntry !== undefined && baseSlotEntry === explicitTargetEntry;
  if (
    (sequence.preAdmission === true && baseSlotEntry !== undefined && !baseEntryIsExplicitTarget) ||
    entryConflictsWithUnattachedBaseline(baseSlotEntry, baseline.startIndex)
  ) {
    return true;
  }
  if (localIndex !== undefined && localIndex >= 0) {
    const targetSlotEntry = chain.entries[localIndex];
    const targetEntryIsExplicitTarget =
      explicitTargetEntry !== undefined && targetSlotEntry === explicitTargetEntry;
    if (
      (sequence.preAdmission === true &&
        targetSlotEntry !== undefined &&
        !targetEntryIsExplicitTarget) ||
      entryConflictsWithUnattachedBaseline(targetSlotEntry, baseline.startIndex)
    ) {
      return true;
    }
  }
  return false;
};

const UNRESOLVED_SEQUENCE_USER_INPUT = {
  index: undefined,
  provenOwnIndex: undefined,
  completionIndex: undefined,
  errorExclusionIndex: undefined,
} as const;

const resolvePromptSequenceUserInputIndex = (
  database: NodeSqlite.DatabaseSync,
  selectAfter: (
    afterIndex: number,
    offset: number,
    exclusiveUpperIndex?: number,
  ) => number | undefined,
  baseline: PromptBaseline,
  sequence: PromptSequenceContext,
  delta: number,
  minSubsequentCount: number,
  exclusiveUpper: number | undefined,
  targetSequenceEntry?: PromptSequenceEntry,
  allowOverflowCompact = true,
):
  | {
      readonly index: number | undefined;
      readonly provenOwnIndex: number | undefined;
      readonly completionIndex: number | undefined;
      readonly errorExclusionIndex: number | undefined;
      readonly upperBoundCandidateIndex?: number | undefined;
    }
  | undefined => {
  const { chain } = sequence;
  if (isConflictingUnattachedSequence(baseline, sequence, undefined, targetSequenceEntry)) {
    return UNRESOLVED_SEQUENCE_USER_INPUT;
  }
  const anchorStartIndex = chain.anchorStartIndex ?? baseline.startIndex;
  const filterUpper = (idx: number | undefined): number | undefined =>
    idx !== undefined && (exclusiveUpper === undefined || idx < exclusiveUpper) ? idx : undefined;
  const currentPinnedSelfRowIdx = (): number | undefined =>
    baseline.resolvedBeforeLaterPrompt ?? sequence.targetEntry?.resolvedRowIndex;
  const currentPinnedSelfFloorIdx = (): number | undefined =>
    currentPinnedSelfRowIdx() ?? sequence.targetEntry?.resolvedBounds?.index;
  const currentCompactedAnchorFloor = (): number | undefined =>
    chain.baseIndex > 0 ? filterUpper(chain.anchorStartIndex) : undefined;
  const pinnedSelfRowIdx = currentPinnedSelfRowIdx();
  const pinnedSelfFloorIdx = currentPinnedSelfFloorIdx();
  const resolveKnownEntry = (entry: PromptSequenceEntry, isFallbackSteerTarget: boolean) => {
    if (entry.confirmedAbsent) {
      // Retained absent entries stay on the clean/aligned path so we compute their
      // proven predecessor boundary before returning (while keeping own/completion undefined).
      if (chain.entries.includes(entry)) {
        return undefined;
      }
      return {
        index: undefined,
        provenOwnIndex: undefined,
        completionIndex: undefined,
        errorExclusionIndex: maxDefined(
          isFallbackSteerTarget ? filterUpper(pinnedSelfFloorIdx) : undefined,
          filterUpper(entry.resolvedPredecessorIndex),
        ),
      };
    }
    if (entry.resolvedRowIndex !== undefined) {
      const pinned = filterUpper(entry.resolvedRowIndex);
      return {
        index: pinned,
        provenOwnIndex: pinned,
        completionIndex: pinned,
        errorExclusionIndex: pinned,
        upperBoundCandidateIndex: pinned,
      };
    }
    if (entry.resolvedBounds !== undefined) {
      const boundsIndex = filterUpper(entry.resolvedBounds.index);
      const boundsCompletionIndex = filterUpper(entry.resolvedBounds.completionIndex);
      const boundsCandidateIdx = filterUpper(
        entry.resolvedBounds.upperBoundCandidateIndex ?? entry.resolvedBounds.errorExclusionIndex,
      );
      return {
        index: boundsIndex,
        provenOwnIndex: boundsCompletionIndex,
        completionIndex: boundsCompletionIndex,
        errorExclusionIndex:
          filterUpper(entry.resolvedBounds.errorExclusionIndex) ??
          maxDefined(
            isFallbackSteerTarget ? filterUpper(pinnedSelfFloorIdx) : undefined,
            filterUpper(entry.resolvedPredecessorIndex),
            chain.entries.includes(entry) ? currentCompactedAnchorFloor() : undefined,
          ),
        upperBoundCandidateIndex: boundsCandidateIdx,
      };
    }
    return undefined;
  };
  const resolveCompactedDeltaTarget = (absoluteTargetIndex: number) => {
    if (delta === 0) {
      const pinned = filterUpper(sequence.targetEntry?.resolvedRowIndex);
      return pinned === undefined
        ? undefined
        : {
            index: pinned,
            provenOwnIndex: pinned,
            completionIndex: pinned,
            errorExclusionIndex: pinned,
          };
    }
    const compactedTarget = chain.compactedEntries?.[absoluteTargetIndex];
    if (compactedTarget !== undefined) {
      const known = resolveKnownEntry(compactedTarget, delta > 0);
      if (known !== undefined) return known;
    }
    return {
      index: undefined,
      provenOwnIndex: undefined,
      completionIndex: undefined,
      errorExclusionIndex: maxDefined(
        filterUpper(pinnedSelfFloorIdx),
        currentCompactedAnchorFloor(),
      ),
    };
  };
  const activeTargetEntry = targetSequenceEntry ?? (delta === 0 ? sequence.targetEntry : undefined);
  if (activeTargetEntry !== undefined) {
    const isFallbackSteerTarget =
      delta > 0 ||
      (sequence.targetEntry !== undefined && activeTargetEntry !== sequence.targetEntry);
    const known = resolveKnownEntry(activeTargetEntry, isFallbackSteerTarget);
    if (known !== undefined) return known;
  }
  let effectiveTarget: number;
  if (activeTargetEntry !== undefined) {
    effectiveTarget = chain.entries.indexOf(activeTargetEntry);
    if (effectiveTarget === -1) {
      const isFallbackSteerTarget =
        delta > 0 ||
        (sequence.targetEntry !== undefined && activeTargetEntry !== sequence.targetEntry);
      const isZeroOffsetDetachedSelf =
        !isFallbackSteerTarget &&
        effectiveSequenceExtraCompletionCount(sequence) === 0 &&
        baseline.ownUserInputOffset === 0 &&
        baseline.completionUserInputOffset === 0;
      const hasUnsafeSequenceState =
        chain.baseIndex > 0 ||
        activeTargetEntry.maybeRejected ||
        chain.entries.some(
          (entry) =>
            entry.confirmedAbsent ||
            entry.maybeRejected ||
            (!entry.settled && !isZeroOffsetDetachedSelf),
        );
      if (hasUnsafeSequenceState) {
        return {
          index: undefined,
          provenOwnIndex: undefined,
          completionIndex: undefined,
          errorExclusionIndex: maxDefined(
            isFallbackSteerTarget ? filterUpper(pinnedSelfFloorIdx) : undefined,
            filterUpper(activeTargetEntry.resolvedPredecessorIndex),
            isFallbackSteerTarget ? currentCompactedAnchorFloor() : undefined,
          ),
        };
      }
      return undefined;
    }
  } else {
    const absoluteTargetIndex = sequence.targetIndex + delta;
    const rawTargetLocal = absoluteTargetIndex - chain.baseIndex;
    if (rawTargetLocal < 0) {
      return resolveCompactedDeltaTarget(absoluteTargetIndex);
    }
    effectiveTarget = rawTargetLocal;
  }
  const effectiveExtraCompletion = effectiveSequenceExtraCompletionCount(sequence);
  if (isConflictingUnattachedSequence(baseline, sequence, effectiveTarget, targetSequenceEntry)) {
    return UNRESOLVED_SEQUENCE_USER_INPUT;
  }
  const resolvedTargetEntry =
    activeTargetEntry ??
    (effectiveTarget < chain.entries.length ? chain.entries[effectiveTarget] : undefined);
  if (activeTargetEntry === undefined && resolvedTargetEntry !== undefined) {
    const known = resolveKnownEntry(resolvedTargetEntry, delta > 0);
    if (known !== undefined) return known;
  }
  const isTargetConfirmedAbsent = resolvedTargetEntry?.confirmedAbsent === true;
  const hasChainAnchor =
    chain.anchorStartIndex !== undefined ||
    (sequence.targetIndex === 0 && baseline.ownUserInputOffset === 0);
  const canCompactChain =
    sequence.allowChainCompaction !== false && chain.frozenAtReanchor !== true;
  const needsAlignment = chainNeedsSequenceAlignment(chain, effectiveTarget);
  if (effectiveExtraCompletion === 0 && !needsAlignment) {
    const preCompactSelfLocal =
      sequence.targetEntry !== undefined
        ? chain.entries.indexOf(sequence.targetEntry)
        : sequence.targetIndex - chain.baseIndex;
    const preCompactIsStrictlyAfterSelf =
      delta > 0 ||
      (preCompactSelfLocal >= 0
        ? effectiveTarget > preCompactSelfLocal
        : sequence.targetIndex < chain.baseIndex);
    if (canCompactChain) {
      compactCleanSettledPrefix(database, chain, anchorStartIndex);
      if (resolvedTargetEntry?.resolvedRowIndex !== undefined) {
        const pinned = filterUpper(resolvedTargetEntry.resolvedRowIndex);
        return {
          index: pinned,
          provenOwnIndex: pinned,
          completionIndex: pinned,
          errorExclusionIndex: pinned,
        };
      }
    }
    const postCompactAnchor = chain.anchorStartIndex ?? anchorStartIndex;
    const cleanSelfLocal =
      sequence.targetEntry !== undefined
        ? chain.entries.indexOf(sequence.targetEntry)
        : sequence.targetIndex - chain.baseIndex;
    if (isTargetConfirmedAbsent) {
      const postCompactAbsentTarget = chain.entries.indexOf(resolvedTargetEntry);
      if (postCompactAbsentTarget < 0) {
        return {
          index: undefined,
          provenOwnIndex: undefined,
          completionIndex: undefined,
          errorExclusionIndex: maxDefined(
            preCompactIsStrictlyAfterSelf ? filterUpper(currentPinnedSelfFloorIdx()) : undefined,
            filterUpper(resolvedTargetEntry.resolvedPredecessorIndex),
          ),
        };
      }
      let activeBeforeAbsent = 0;
      for (let i = 0; i < postCompactAbsentTarget; i += 1) {
        if (!chain.entries[i]!.confirmedAbsent) activeBeforeAbsent += 1;
      }
      const absentPredecessorFloor = maxDefined(
        hasChainAnchor && activeBeforeAbsent > 0
          ? selectLastWithinLimit(database, postCompactAnchor, activeBeforeAbsent, exclusiveUpper)
          : undefined,
        currentCompactedAnchorFloor(),
        preCompactIsStrictlyAfterSelf ? filterUpper(currentPinnedSelfFloorIdx()) : undefined,
        filterUpper(resolvedTargetEntry.resolvedPredecessorIndex),
      );
      return {
        index: undefined,
        provenOwnIndex: undefined,
        completionIndex: undefined,
        errorExclusionIndex: absentPredecessorFloor,
      };
    }
    const hasConfirmedAbsentBeforeTarget =
      hasChainAnchor &&
      chain.entries.slice(0, effectiveTarget).some((entry) => entry.confirmedAbsent);
    if (chain.baseIndex === 0 && !hasConfirmedAbsentBeforeTarget) {
      return undefined;
    }
    let postCompactTarget: number;
    if (resolvedTargetEntry !== undefined) {
      postCompactTarget = chain.entries.indexOf(resolvedTargetEntry);
    } else {
      const absoluteTargetIndex = sequence.targetIndex + delta;
      const postCompactTargetLocal = absoluteTargetIndex - chain.baseIndex;
      if (postCompactTargetLocal < 0) {
        return resolveCompactedDeltaTarget(absoluteTargetIndex);
      }
      postCompactTarget = postCompactTargetLocal;
    }
    if (postCompactTarget < 0) return undefined;
    let activeOffset = 0;
    for (let i = 0; i < postCompactTarget && i < chain.entries.length; i += 1) {
      if (!chain.entries[i]!.confirmedAbsent) activeOffset += 1;
    }
    if (postCompactTarget > chain.entries.length) {
      activeOffset += postCompactTarget - chain.entries.length;
    }
    const baseIdx = selectAfter(postCompactAnchor, activeOffset, exclusiveUpper);
    const cleanIsStrictlyAfterSelf =
      delta > 0 ||
      (cleanSelfLocal >= 0
        ? postCompactTarget > cleanSelfLocal
        : sequence.targetIndex < chain.baseIndex);
    const cleanPredecessorFloor =
      baseIdx === undefined
        ? maxDefined(
            activeOffset > 0
              ? selectLastWithinLimit(database, postCompactAnchor, activeOffset, exclusiveUpper)
              : undefined,
            currentCompactedAnchorFloor(),
            cleanIsStrictlyAfterSelf ? filterUpper(currentPinnedSelfFloorIdx()) : undefined,
            filterUpper(resolvedTargetEntry?.resolvedPredecessorIndex),
          )
        : undefined;
    return {
      index: baseIdx,
      provenOwnIndex: baseIdx,
      completionIndex: baseIdx,
      errorExclusionIndex: baseIdx ?? cleanPredecessorFloor,
      upperBoundCandidateIndex: baseIdx,
    };
  }
  const selfLocal =
    sequence.targetEntry !== undefined
      ? chain.entries.indexOf(sequence.targetEntry)
      : sequence.targetIndex - chain.baseIndex;
  const isStrictlyAfterSelf =
    delta > 0 ||
    (selfLocal >= 0 ? effectiveTarget > selfLocal : sequence.targetIndex < chain.baseIndex);
  const fallbackWhenAlignmentUnavailable = () => {
    const fallbackAnchor = chain.anchorStartIndex ?? anchorStartIndex;
    let provenPredecessorFloor: number | undefined = undefined;
    if (hasChainAnchor && effectiveTarget >= 0) {
      const checkLimit = Math.min(effectiveTarget, chain.entries.length);
      let provenActivePrefix = 0;
      for (let i = 0; i < checkLimit; i += 1) {
        const entry = chain.entries[i]!;
        if (entry.maybeRejected || (!entry.settled && !entry.confirmedAbsent)) {
          break;
        }
        if (!entry.confirmedAbsent) provenActivePrefix += 1;
      }
      if (provenActivePrefix > 0) {
        provenPredecessorFloor = selectLastWithinLimit(
          database,
          fallbackAnchor,
          provenActivePrefix,
          exclusiveUpper,
        );
      }
    }
    const fallbackPredecessorFloor = () =>
      maxDefined(
        provenPredecessorFloor,
        isStrictlyAfterSelf ? filterUpper(currentPinnedSelfFloorIdx()) : undefined,
        filterUpper(resolvedTargetEntry?.resolvedPredecessorIndex),
        effectiveTarget >= 0 ? currentCompactedAnchorFloor() : undefined,
      );
    const unresolvedOwnership = () => ({
      index: undefined,
      provenOwnIndex: undefined,
      completionIndex: undefined,
      errorExclusionIndex: fallbackPredecessorFloor(),
    });
    if (isTargetConfirmedAbsent) {
      return unresolvedOwnership();
    }
    const prefixCheckEnd = Math.min(effectiveTarget, chain.entries.length - 1);
    let hasMaybeRejectedAtOrBeforeTarget = false;
    for (let i = 0; i <= prefixCheckEnd; i += 1) {
      if (chain.entries[i]!.maybeRejected) {
        hasMaybeRejectedAtOrBeforeTarget = true;
        break;
      }
    }
    const isUnsettledBeforeLaterEntry =
      resolvedTargetEntry !== undefined &&
      !resolvedTargetEntry.settled &&
      effectiveTarget < chain.entries.length - 1;
    let activeBeforeTarget = 0;
    let hasConfirmedAbsentBeforeTarget = false;
    let hasUnsettledBeforeTarget = false;
    const beforeLimit = Math.min(effectiveTarget, chain.entries.length);
    for (let i = 0; i < beforeLimit; i += 1) {
      const entry = chain.entries[i]!;
      if (entry.confirmedAbsent) {
        hasConfirmedAbsentBeforeTarget = true;
      } else {
        activeBeforeTarget += 1;
        if (!entry.settled) hasUnsettledBeforeTarget = true;
      }
    }
    if (effectiveTarget > chain.entries.length) {
      activeBeforeTarget += effectiveTarget - chain.entries.length;
    }
    let confirmedAbsentAfterTarget = 0;
    for (let i = effectiveTarget + 1; i < chain.entries.length; i += 1) {
      if (chain.entries[i]!.confirmedAbsent) confirmedAbsentAfterTarget += 1;
    }
    const canUseRawBaseline =
      chain.baseIndex === 0 && !hasConfirmedAbsentBeforeTarget && confirmedAbsentAfterTarget === 0;
    const isZeroOffsetSelfTail =
      canUseRawBaseline &&
      delta === 0 &&
      (targetSequenceEntry === undefined || targetSequenceEntry === sequence.targetEntry) &&
      effectiveTarget >= chain.entries.length - 1 &&
      effectiveExtraCompletion === 0 &&
      baseline.ownUserInputOffset === 0 &&
      baseline.completionUserInputOffset === 0;
    // Guard both raw and adjusted positional fallbacks against rejected entries, unsettled
    // predecessors (except a zero-offset raw self tail whose baseline already passed them), and
    // unsettled targets preceding later entries so ownership never shifts onto a later row.
    if (
      hasMaybeRejectedAtOrBeforeTarget ||
      isUnsettledBeforeLaterEntry ||
      (hasUnsettledBeforeTarget && !isZeroOffsetSelfTail)
    ) {
      return unresolvedOwnership();
    }
    if (canUseRawBaseline) {
      return undefined;
    }
    if (!hasChainAnchor || effectiveTarget < 0) {
      return unresolvedOwnership();
    }
    if (effectiveExtraCompletion === 0) {
      const baseIdx = selectAfter(fallbackAnchor, activeBeforeTarget, exclusiveUpper);
      return {
        index: baseIdx,
        provenOwnIndex: baseIdx,
        completionIndex: baseIdx,
        errorExclusionIndex: baseIdx ?? fallbackPredecessorFloor(),
        upperBoundCandidateIndex: baseIdx,
      };
    }
    const ownOffset = activeBeforeTarget;
    const completionOffset = activeBeforeTarget + effectiveExtraCompletion;
    const baseIdx = selectAfter(fallbackAnchor, ownOffset, exclusiveUpper);
    const trailingActive = countTrailingActiveChainEntries(chain, effectiveTarget);
    const subsequentCount = Math.max(
      0,
      baseline.subsequentDispatchedCount - delta - confirmedAbsentAfterTarget,
      minSubsequentCount,
      trailingActive,
    );
    const hasProof =
      subsequentCount === 0
        ? true
        : selectAfter(fallbackAnchor, completionOffset + subsequentCount) !== undefined;
    const shiftedBaseIndex = selectAfter(fallbackAnchor, completionOffset, exclusiveUpper);
    const completionIndex = hasProof ? shiftedBaseIndex : undefined;
    const predecessorFloor =
      baseIdx === undefined
        ? maxDefined(
            !hasUnsettledBeforeTarget && ownOffset > 0
              ? selectLastWithinLimit(database, fallbackAnchor, ownOffset, exclusiveUpper)
              : undefined,
            fallbackPredecessorFloor(),
          )
        : undefined;
    return {
      index: completionIndex ?? baseIdx,
      provenOwnIndex: shiftedBaseIndex,
      completionIndex,
      errorExclusionIndex: completionIndex ?? baseIdx ?? predecessorFloor,
      upperBoundCandidateIndex: completionIndex ?? baseIdx,
    };
  };
  const paddedLength = Math.max(chain.entries.length, effectiveTarget + 1);
  if (paddedLength + effectiveExtraCompletion > MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES) {
    if (allowOverflowCompact && canCompactChain && paddedLength === chain.entries.length) {
      const overflowTrailingActive = countTrailingActiveChainEntries(chain, effectiveTarget);
      const overflowSubsequentCount = Math.max(
        0,
        baseline.subsequentDispatchedCount - delta,
        minSubsequentCount,
        overflowTrailingActive,
      );
      if (
        overflowSubsequentCount <= overflowTrailingActive &&
        compactOverflowUniqueAnchor(
          database,
          chain,
          anchorStartIndex,
          effectiveExtraCompletion,
          undefined,
          hasChainAnchor,
        )
      ) {
        return resolvePromptSequenceUserInputIndex(
          database,
          selectAfter,
          baseline,
          sequence,
          delta,
          minSubsequentCount,
          exclusiveUpper,
          targetSequenceEntry,
          false,
        );
      }
    }
    return fallbackWhenAlignmentUnavailable();
  }
  const seq: Array<PromptSequenceEntry> = [...chain.entries];
  while (seq.length < paddedLength) {
    seq.push(WILDCARD_SEQUENCE_ENTRY);
  }
  const minTargetRowIndex =
    isStrictlyAfterSelf && pinnedSelfFloorIdx !== undefined
      ? Math.max(baseline.startIndex, pinnedSelfFloorIdx)
      : baseline.startIndex;
  const { prepared, minByteLength } = prepareSequenceEntries(seq);
  const rowLimit = Math.max(paddedLength + effectiveExtraCompletion + 16, 64);
  const rows = loadAlignmentRows(database, anchorStartIndex, undefined, rowLimit, minByteLength);
  if (effectiveExtraCompletion === 0) {
    const baseAligned = alignPromptSequenceTarget(
      seq,
      prepared,
      rows,
      effectiveTarget,
      minTargetRowIndex,
      chain.frozenAtReanchor === true,
      pinnedSelfRowIdx !== undefined && selfLocal >= 0
        ? { index: selfLocal, rowIdx: pinnedSelfRowIdx }
        : undefined,
      undefined,
      chain.frozenAtReanchor === true ? exclusiveUpper : undefined,
      chain.frozenAtReanchor === true ? chain.frozenAtStepIndex : undefined,
    );
    if (!baseAligned.matched) return fallbackWhenAlignmentUnavailable();
    const basePredecessorFloor = alignedPredecessorFloor(baseAligned, rows, effectiveTarget);
    const priorCompactedAnchorFloor = currentCompactedAnchorFloor();
    if (
      canCompactChain &&
      rows.length < rowLimit &&
      baseAligned.effectiveM === rows.length &&
      chain.entries.length === seq.length
    ) {
      compactAlignedSequenceChain(
        chain,
        rows,
        baseAligned.effectiveM,
        baseAligned.canMatch,
        baseAligned.fwd,
        baseAligned.bwd,
      );
    }
    if (isTargetConfirmedAbsent) {
      return {
        index: undefined,
        provenOwnIndex: undefined,
        completionIndex: undefined,
        errorExclusionIndex: maxDefined(
          filterUpper(basePredecessorFloor),
          isStrictlyAfterSelf ? filterUpper(currentPinnedSelfFloorIdx()) : undefined,
          filterUpper(resolvedTargetEntry.resolvedPredecessorIndex),
          priorCompactedAnchorFloor,
        ),
      };
    }
    const candidateErrorExclusionIndex = filterUpper(baseAligned.errorExclusionIndex);
    return {
      index: filterUpper(baseAligned.minIndex),
      provenOwnIndex: filterUpper(baseAligned.maxIndex),
      completionIndex: filterUpper(baseAligned.maxIndex),
      errorExclusionIndex:
        candidateErrorExclusionIndex ??
        maxDefined(
          filterUpper(basePredecessorFloor),
          isStrictlyAfterSelf ? filterUpper(currentPinnedSelfFloorIdx()) : undefined,
          filterUpper(resolvedTargetEntry?.resolvedPredecessorIndex),
          priorCompactedAnchorFloor,
        ),
      upperBoundCandidateIndex: candidateErrorExclusionIndex,
    };
  }
  const trailingActiveEntries = countTrailingActiveChainEntries(chain, effectiveTarget);
  const subsequentCount = Math.max(
    0,
    baseline.subsequentDispatchedCount - delta,
    minSubsequentCount,
    trailingActiveEntries,
  );
  const allowTrailingExtraRows =
    chain.frozenAtReanchor === true || subsequentCount > trailingActiveEntries;
  const maxTrailingExtraRows =
    subsequentCount > trailingActiveEntries ? subsequentCount - trailingActiveEntries : undefined;
  const maxTargetRowIndex = allowTrailingExtraRows ? exclusiveUpper : undefined;
  const viable: Array<{
    readonly w: number;
    readonly evalSeq: ReadonlyArray<PromptSequenceEntry>;
    readonly aligned: Extract<
      ReturnType<typeof alignPromptSequenceTarget>,
      { readonly matched: true }
    >;
  }> = [];
  for (let w = 0; w <= effectiveExtraCompletion; w += 1) {
    const evalCandidate = buildLeadingWildcardSequence(seq, prepared, w);
    const aligned = alignPromptSequenceTarget(
      evalCandidate.seq,
      evalCandidate.prepared,
      rows,
      effectiveTarget + w,
      minTargetRowIndex,
      allowTrailingExtraRows,
      pinnedSelfRowIdx !== undefined && selfLocal >= 0
        ? { index: selfLocal + w, rowIdx: pinnedSelfRowIdx }
        : undefined,
      maxTrailingExtraRows,
      maxTargetRowIndex,
      chain.frozenAtReanchor === true ? chain.frozenAtStepIndex : undefined,
    );
    if (aligned.matched) {
      viable.push({ w, evalSeq: evalCandidate.seq, aligned });
    }
  }
  if (viable.length === 0) return fallbackWhenAlignmentUnavailable();
  const provenAbsentAfterTarget = countProvenAbsentAfterInAllViable(chain, viable, effectiveTarget);
  const effectiveSubsequentCount = Math.max(0, subsequentCount - provenAbsentAfterTarget);
  const hasOwnershipProof = (candidate: (typeof viable)[number]): boolean => {
    const candidateMaxIndex = candidate.aligned.maxIndex;
    if (candidateMaxIndex === undefined) return false;
    if (
      effectiveSubsequentCount === 0 ||
      selectAfter(candidateMaxIndex, effectiveSubsequentCount - 1) !== undefined
    ) {
      return true;
    }
    if (
      chain.frozenAtReanchor === true &&
      chain.frozenAtStepIndex !== undefined &&
      candidateMaxIndex <= chain.frozenAtStepIndex
    ) {
      const frozenRequired = Math.max(0, trailingActiveEntries - provenAbsentAfterTarget);
      return (
        frozenRequired === 0 ||
        selectAfter(candidateMaxIndex, frozenRequired - 1, chain.frozenAtStepIndex + 1) !==
          undefined
      );
    }
    return false;
  };
  const maxViable = viable[viable.length - 1]!;
  const completionIndex = hasOwnershipProof(maxViable)
    ? filterUpper(maxViable.aligned.maxIndex)
    : undefined;
  if (
    delta === 0 &&
    (targetSequenceEntry === undefined || targetSequenceEntry === sequence.targetEntry) &&
    completionIndex !== undefined &&
    exclusiveUpper === undefined &&
    rows.length < rowLimit &&
    maxViable.w === effectiveExtraCompletion &&
    maxViable.aligned.minIndex !== undefined &&
    maxViable.aligned.minIndex === maxViable.aligned.maxIndex &&
    chain.baseIndex === 0 &&
    chain.entries.every((entry) => entry.settled || entry.confirmedAbsent) &&
    (!chain.entries.some((entry) => entry.maybeRejected) ||
      (viable.length === 1 && !allowTrailingExtraRows))
  ) {
    baseline.resolvedBeforeLaterPrompt = completionIndex;
  }
  let chosenIndex = 0;
  for (let i = viable.length - 1; i >= 1; i -= 1) {
    if (hasOwnershipProof(viable[i]!)) {
      chosenIndex = i;
      break;
    }
  }
  const chosen = viable[chosenIndex]!;
  const allRemainingViableHaveMinIndex = viable
    .slice(chosenIndex)
    .every((candidate) => candidate.aligned.minIndex !== undefined);
  const resolvedOwnIndex = allRemainingViableHaveMinIndex ? chosen.aligned.minIndex : undefined;
  const resolvedProvenOwnIndex = allRemainingViableHaveMinIndex
    ? maxDefined(...viable.slice(chosenIndex).map((candidate) => candidate.aligned.maxIndex))
    : undefined;
  let chosenErrorExclusionIndex = chosen.aligned.errorExclusionIndex;
  if (chosenErrorExclusionIndex === undefined) {
    for (const candidate of viable) {
      const candidateIdx = candidate.aligned.errorExclusionIndex;
      if (
        candidateIdx !== undefined &&
        (chosenErrorExclusionIndex === undefined || candidateIdx < chosenErrorExclusionIndex)
      ) {
        chosenErrorExclusionIndex = candidateIdx;
      }
    }
  }
  let viablePredecessorFloor: number | undefined = undefined;
  const candidateChosenErrorExclusionIndex = filterUpper(chosenErrorExclusionIndex);
  if (candidateChosenErrorExclusionIndex === undefined) {
    let allHaveFloor = true;
    for (const candidate of viable) {
      const floor = alignedPredecessorFloor(candidate.aligned, rows, effectiveTarget + candidate.w);
      if (floor === undefined) {
        allHaveFloor = false;
        break;
      }
      if (viablePredecessorFloor === undefined || floor < viablePredecessorFloor) {
        viablePredecessorFloor = floor;
      }
    }
    if (!allHaveFloor) {
      viablePredecessorFloor = undefined;
    }
  }
  const priorCompactedAnchorFloor = currentCompactedAnchorFloor();
  if (
    viable.length === 1 &&
    completionIndex !== undefined &&
    !allowTrailingExtraRows &&
    canCompactChain &&
    rows.length >= effectiveExtraCompletion &&
    rows.length < rowLimit &&
    viable[0]!.aligned.effectiveM === rows.length &&
    chain.entries.length === seq.length &&
    chain.entries.length >= CLEAN_PREFIX_COMPACT_THRESHOLD
  ) {
    const only = viable[0]!;
    if (
      compactAlignedSequenceChain(
        chain,
        rows,
        only.aligned.effectiveM,
        only.aligned.canMatch,
        only.aligned.fwd,
        only.aligned.bwd,
        chain.entries.length - 1,
        only.w,
      )
    ) {
      chain.extraCompletionResolved = true;
    }
  }
  if (isTargetConfirmedAbsent) {
    return {
      index: undefined,
      provenOwnIndex: undefined,
      completionIndex: undefined,
      errorExclusionIndex: maxDefined(
        filterUpper(viablePredecessorFloor),
        isStrictlyAfterSelf ? filterUpper(currentPinnedSelfFloorIdx()) : undefined,
        filterUpper(resolvedTargetEntry.resolvedPredecessorIndex),
        priorCompactedAnchorFloor,
      ),
    };
  }
  const filteredErrorExclusionIndex =
    candidateChosenErrorExclusionIndex ??
    maxDefined(
      filterUpper(viablePredecessorFloor),
      isStrictlyAfterSelf ? filterUpper(currentPinnedSelfFloorIdx()) : undefined,
      filterUpper(resolvedTargetEntry?.resolvedPredecessorIndex),
      priorCompactedAnchorFloor,
    );
  return {
    index: filterUpper(resolvedOwnIndex),
    provenOwnIndex: filterUpper(resolvedProvenOwnIndex),
    completionIndex,
    errorExclusionIndex: filteredErrorExclusionIndex,
    upperBoundCandidateIndex: candidateChosenErrorExclusionIndex,
  };
};

const resolveBaselineUserInputIndex = (
  database: NodeSqlite.DatabaseSync,
  selectAfter: (
    afterIndex: number,
    offset: number,
    exclusiveUpperIndex?: number,
  ) => number | undefined,
  baseline: PromptBaseline,
  resolveOptions?: {
    readonly offsetDelta?: number | undefined;
    readonly minSubsequentCount?: number | undefined;
    readonly exclusiveUpperIndex?: number | undefined;
    readonly targetSequenceEntry?: PromptSequenceEntry | undefined;
  },
): {
  readonly index: number | undefined;
  readonly provenOwnIndex: number | undefined;
  readonly completionIndex: number | undefined;
  readonly errorExclusionIndex: number | undefined;
  readonly upperBoundCandidateIndex?: number | undefined;
} => {
  const delta = resolveOptions?.offsetDelta ?? 0;
  const exclusiveUpper = resolveOptions?.exclusiveUpperIndex;
  const isSelfTarget =
    delta === 0 &&
    (resolveOptions?.targetSequenceEntry === undefined ||
      resolveOptions.targetSequenceEntry === baseline.promptSequence?.targetEntry);
  if (
    isSelfTarget &&
    baseline.resolvedBeforeLaterPrompt !== undefined &&
    baseline.promptSequence?.targetEntry?.confirmedAbsent !== true
  ) {
    const pinned =
      exclusiveUpper === undefined || baseline.resolvedBeforeLaterPrompt < exclusiveUpper
        ? baseline.resolvedBeforeLaterPrompt
        : undefined;
    return {
      index: pinned,
      provenOwnIndex: pinned,
      completionIndex: pinned,
      errorExclusionIndex: pinned,
    };
  }
  if (baseline.promptSequence !== undefined) {
    const aligned = resolvePromptSequenceUserInputIndex(
      database,
      selectAfter,
      baseline,
      baseline.promptSequence,
      delta,
      resolveOptions?.minSubsequentCount ?? 0,
      exclusiveUpper,
      resolveOptions?.targetSequenceEntry,
    );
    if (aligned !== undefined) {
      return aligned;
    }
  }
  const fallbackPinned =
    baseline.resolvedBeforeLaterPrompt ?? baseline.promptSequence?.targetEntry?.resolvedRowIndex;
  if (fallbackPinned !== undefined) {
    const filteredPinned =
      exclusiveUpper === undefined || fallbackPinned < exclusiveUpper ? fallbackPinned : undefined;
    if (isSelfTarget) {
      return {
        index: filteredPinned,
        provenOwnIndex: filteredPinned,
        completionIndex: filteredPinned,
        errorExclusionIndex: filteredPinned,
      };
    }
    const pinned = delta > 0 ? selectAfter(fallbackPinned, delta - 1, exclusiveUpper) : undefined;
    return {
      index: pinned,
      provenOwnIndex: pinned,
      completionIndex: pinned,
      errorExclusionIndex: pinned ?? filteredPinned,
    };
  }
  const ownOffset = baseline.ownUserInputOffset + delta;
  const completionOffset = baseline.completionUserInputOffset + delta;
  const baseIndex = selectAfter(baseline.startIndex, ownOffset, exclusiveUpper);
  const seq = baseline.promptSequence;
  const seqTargetLocal =
    seq === undefined
      ? -1
      : seq.targetEntry !== undefined && delta === 0
        ? seq.chain.entries.indexOf(seq.targetEntry)
        : seq.targetIndex + delta - seq.chain.baseIndex;
  const canUsePositionalPredecessorFloor =
    ownOffset > 0 &&
    (seq === undefined ||
      (seqTargetLocal >= 0
        ? !seq.chain.entries
            .slice(0, Math.min(seqTargetLocal, seq.chain.entries.length))
            .some((entry) => entry.maybeRejected || (!entry.settled && !entry.confirmedAbsent))
        : !seq.chain.entries.some(
            (entry, idx) =>
              entry.maybeRejected ||
              (!entry.settled && !entry.confirmedAbsent && idx < seq.chain.entries.length - 1),
          )));
  const positionalPredecessorFloor =
    baseIndex === undefined && canUsePositionalPredecessorFloor
      ? selectLastWithinLimit(database, baseline.startIndex, ownOffset, exclusiveUpper)
      : undefined;
  if (completionOffset === ownOffset) {
    return {
      index: baseIndex,
      provenOwnIndex: baseIndex,
      completionIndex: baseIndex,
      errorExclusionIndex: baseIndex ?? positionalPredecessorFloor,
      upperBoundCandidateIndex: baseIndex,
    };
  }
  const subsequentCount = Math.max(
    0,
    baseline.subsequentDispatchedCount - delta,
    resolveOptions?.minSubsequentCount ?? 0,
  );
  const hasProof =
    subsequentCount === 0
      ? true
      : selectAfter(baseline.startIndex, completionOffset + subsequentCount) !== undefined;
  const shiftedBaseIndex = selectAfter(baseline.startIndex, completionOffset, exclusiveUpper);
  const completionIndex = hasProof ? shiftedBaseIndex : undefined;
  if (delta === 0 && completionIndex !== undefined) {
    baseline.resolvedBeforeLaterPrompt = completionIndex;
  }
  return {
    index: completionIndex ?? baseIndex,
    provenOwnIndex: shiftedBaseIndex,
    completionIndex,
    errorExclusionIndex: completionIndex ?? baseIndex ?? positionalPredecessorFloor,
    upperBoundCandidateIndex: completionIndex ?? baseIndex,
  };
};

type UpperBoundResolution =
  | { readonly _tag: "none" }
  | { readonly _tag: "found"; readonly index: number }
  | { readonly _tag: "ambiguous"; readonly earliestCandidateIndex: number | undefined }
  | { readonly _tag: "allAbsent" }
  | { readonly _tag: "unresolved" };

type SingleUpperBoundResolution =
  | { readonly _tag: "found"; readonly index: number }
  | { readonly _tag: "absent"; readonly nextInsertedIndex: number | undefined }
  | { readonly _tag: "ambiguous"; readonly earliestCandidateIndex: number | undefined }
  | { readonly _tag: "unresolved" };

const resolveSingleUpperBound = (
  database: NodeSqlite.DatabaseSync,
  selectAfter: (
    afterIndex: number,
    offset: number,
    exclusiveUpperIndex?: number,
  ) => number | undefined,
  baseline: PromptBaseline,
): SingleUpperBoundResolution => {
  if (
    baseline.resolvedBeforeLaterPrompt !== undefined &&
    baseline.promptSequence?.targetEntry?.confirmedAbsent !== true
  ) {
    return { _tag: "found", index: baseline.resolvedBeforeLaterPrompt };
  }
  const sequence = baseline.promptSequence;
  if (sequence !== undefined) {
    const { chain } = sequence;
    const targetEntry = sequence.targetEntry;
    const initialUpperLocal =
      targetEntry !== undefined
        ? chain.entries.indexOf(targetEntry)
        : sequence.targetIndex - chain.baseIndex;
    if (isConflictingUnattachedSequence(baseline, sequence, initialUpperLocal)) {
      return { _tag: "unresolved" };
    }
    let effectiveExtraCompletion = effectiveSequenceExtraCompletionCount(sequence);
    const canCompactUpperBoundChain = (localIndex: number): boolean =>
      sequence.allowChainCompaction !== false &&
      chain.frozenAtReanchor !== true &&
      !isConflictingUnattachedSequence(baseline, sequence, localIndex);
    if (chain.entries.length + effectiveExtraCompletion > MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES) {
      const targetLocal =
        targetEntry !== undefined
          ? chain.entries.indexOf(targetEntry)
          : sequence.targetIndex - chain.baseIndex;
      const trailingActive =
        targetLocal >= 0 ? countTrailingActiveChainEntries(chain, targetLocal) : 0;
      const subsequentCount = Math.max(0, baseline.subsequentDispatchedCount, trailingActive);
      if (
        targetLocal >= 0 &&
        canCompactUpperBoundChain(targetLocal) &&
        subsequentCount <= trailingActive &&
        compactOverflowUniqueAnchor(
          database,
          chain,
          chain.anchorStartIndex ?? baseline.startIndex,
          effectiveExtraCompletion,
          undefined,
          chain.anchorStartIndex !== undefined ||
            (sequence.targetIndex === 0 && baseline.ownUserInputOffset === 0),
        )
      ) {
        effectiveExtraCompletion = effectiveSequenceExtraCompletionCount(sequence);
      }
    }
    const resolveAlignedUpperBoundAt = (
      localIndex: number,
      entryForLocal: PromptSequenceEntry | undefined,
      minTargetRowIndex: number,
    ): SingleUpperBoundResolution => {
      const entry = entryForLocal ?? chain.entries[localIndex];
      // When full alignment fails or overflows, a proven settled prefix with no rejected or
      // unsettled predecessors still fixes localIndex's row (or earliest candidate if extra
      // completions remain) so a later unrecognized prompt cannot hide an earlier failure.
      const fallbackUpperBoundWhenAlignmentUnavailable = (): SingleUpperBoundResolution => {
        if (
          localIndex < 0 ||
          localIndex >= chain.entries.length ||
          entry === undefined ||
          entry.confirmedAbsent ||
          entry.maybeRejected ||
          (!entry.settled && localIndex < chain.entries.length - 1)
        ) {
          return { _tag: "ambiguous", earliestCandidateIndex: undefined };
        }
        let activeBeforeLocal = 0;
        let hasConfirmedAbsentBeforeLocal = false;
        for (let i = 0; i < localIndex; i += 1) {
          const pred = chain.entries[i]!;
          if (pred.maybeRejected || (!pred.settled && !pred.confirmedAbsent)) {
            return { _tag: "ambiguous", earliestCandidateIndex: undefined };
          }
          if (pred.confirmedAbsent) {
            hasConfirmedAbsentBeforeLocal = true;
          } else {
            activeBeforeLocal += 1;
          }
        }
        let confirmedAbsentAfterLocal = 0;
        for (let i = localIndex + 1; i < chain.entries.length; i += 1) {
          if (chain.entries[i]!.confirmedAbsent) confirmedAbsentAfterLocal += 1;
        }
        const targetLocal =
          targetEntry !== undefined
            ? chain.entries.indexOf(targetEntry)
            : sequence.targetIndex - chain.baseIndex;
        const hasChainAnchor =
          chain.anchorStartIndex !== undefined ||
          (sequence.targetIndex === 0 && baseline.ownUserInputOffset === 0);
        let anchor: number;
        let offset: number;
        if (hasChainAnchor) {
          anchor = chain.anchorStartIndex ?? baseline.startIndex;
          offset = activeBeforeLocal;
        } else if (
          localIndex === targetLocal &&
          chain.baseIndex === 0 &&
          !hasConfirmedAbsentBeforeLocal &&
          confirmedAbsentAfterLocal === 0
        ) {
          anchor = baseline.startIndex;
          offset = baseline.ownUserInputOffset;
        } else {
          return { _tag: "ambiguous", earliestCandidateIndex: undefined };
        }
        const baseIdx = selectAfter(anchor, offset);
        if (baseIdx === undefined) {
          return { _tag: "unresolved" };
        }
        if (baseIdx <= minTargetRowIndex) {
          return { _tag: "ambiguous", earliestCandidateIndex: undefined };
        }
        return effectiveExtraCompletion === 0
          ? { _tag: "found", index: baseIdx }
          : { _tag: "ambiguous", earliestCandidateIndex: baseIdx };
      };
      if (chain.entries.length + effectiveExtraCompletion > MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES) {
        return fallbackUpperBoundWhenAlignmentUnavailable();
      }
      const anchorStartIndex = chain.anchorStartIndex ?? baseline.startIndex;
      const { prepared, minByteLength } = prepareSequenceEntries(chain.entries);
      const rowLimit = Math.max(chain.entries.length + effectiveExtraCompletion + 16, 64);
      const rows = loadAlignmentRows(
        database,
        anchorStartIndex,
        undefined,
        rowLimit,
        minByteLength,
      );
      const evaluateAlignedUpperBound = (
        evalSeq: ReadonlyArray<PromptSequenceEntry>,
        evalAligned: Extract<
          ReturnType<typeof alignPromptSequenceTarget>,
          { readonly matched: true }
        >,
        evalTargetIndex: number,
      ): {
        readonly resolution: SingleUpperBoundResolution;
        readonly matchedSuccessorOffset: number | undefined;
        readonly matchedSuccessorChainDelta: number | undefined;
      } => {
        if (evalAligned.minIndex !== undefined) {
          return {
            resolution: { _tag: "found", index: evalAligned.minIndex },
            matchedSuccessorOffset: undefined,
            matchedSuccessorChainDelta: undefined,
          };
        }
        let earliestLaterRowIdx: number | undefined = undefined;
        let firstNonAbsentLater:
          | {
              readonly minJ: number;
              readonly canBeUnmatched: boolean;
              readonly successorOffset: number;
              readonly chainDelta: number;
            }
          | undefined = undefined;
        let activeSuccessorOffset = 0;
        for (let k = evalTargetIndex + 1; k < evalAligned.canMatch.length; k += 1) {
          if (!evalSeq[k]!.confirmedAbsent) {
            activeSuccessorOffset += 1;
          }
          let minJ = -1;
          for (let j = 0; j < evalAligned.effectiveM; j += 1) {
            if (
              evalAligned.fwd[k]![j] === 1 &&
              evalAligned.canMatch[k]![j] === 1 &&
              evalAligned.bwd[k + 1]![j + 1] === 1
            ) {
              minJ = j;
              break;
            }
          }
          if (minJ !== -1) {
            const rowIdx = rows[minJ]!.idx;
            if (earliestLaterRowIdx === undefined || rowIdx < earliestLaterRowIdx) {
              earliestLaterRowIdx = rowIdx;
            }
          }
          if (firstNonAbsentLater === undefined) {
            if (minJ === -1) {
              if (evalAligned.tailExhausted[k] === 0) continue;
              firstNonAbsentLater = {
                minJ: -1,
                canBeUnmatched: true,
                successorOffset: activeSuccessorOffset,
                chainDelta: k - evalTargetIndex,
              };
            } else {
              let kCanBeUnmatched = evalAligned.tailExhausted[k] === 1;
              if (!kCanBeUnmatched && canSkipSequenceEntry(evalSeq[k]!)) {
                for (let j = 0; j < evalAligned.effectiveM; j += 1) {
                  if (evalAligned.fwd[k]![j] === 1 && evalAligned.bwd[k + 1]![j] === 1) {
                    kCanBeUnmatched = true;
                    break;
                  }
                }
              }
              firstNonAbsentLater = {
                minJ,
                canBeUnmatched: kCanBeUnmatched,
                successorOffset: activeSuccessorOffset,
                chainDelta: k - evalTargetIndex,
              };
            }
          }
        }
        if (
          entry !== undefined &&
          entry.settled &&
          canSkipSequenceEntry(entry) &&
          evalAligned.errorExclusionIndex === undefined &&
          evalAligned.tailExhausted[evalTargetIndex] === 0
        ) {
          if (firstNonAbsentLater === undefined) {
            return {
              resolution: { _tag: "absent", nextInsertedIndex: undefined },
              matchedSuccessorOffset: undefined,
              matchedSuccessorChainDelta: undefined,
            };
          }
          if (firstNonAbsentLater.minJ === -1) {
            return {
              resolution: { _tag: "unresolved" },
              matchedSuccessorOffset: undefined,
              matchedSuccessorChainDelta: undefined,
            };
          }
          if (!firstNonAbsentLater.canBeUnmatched) {
            return {
              resolution: {
                _tag: "absent",
                nextInsertedIndex: rows[firstNonAbsentLater.minJ]!.idx,
              },
              matchedSuccessorOffset: firstNonAbsentLater.successorOffset,
              matchedSuccessorChainDelta: firstNonAbsentLater.chainDelta,
            };
          }
          return {
            resolution: {
              _tag: "ambiguous",
              earliestCandidateIndex: earliestLaterRowIdx ?? rows[firstNonAbsentLater.minJ]!.idx,
            },
            matchedSuccessorOffset: firstNonAbsentLater.successorOffset,
            matchedSuccessorChainDelta: firstNonAbsentLater.chainDelta,
          };
        }
        if (evalAligned.errorExclusionIndex !== undefined || earliestLaterRowIdx !== undefined) {
          const clampIdx =
            evalAligned.errorExclusionIndex !== undefined && earliestLaterRowIdx !== undefined
              ? Math.min(evalAligned.errorExclusionIndex, earliestLaterRowIdx)
              : (evalAligned.errorExclusionIndex ?? earliestLaterRowIdx);
          return {
            resolution: { _tag: "ambiguous", earliestCandidateIndex: clampIdx },
            matchedSuccessorOffset: undefined,
            matchedSuccessorChainDelta: undefined,
          };
        }
        if (evalAligned.tailExhausted[evalTargetIndex] === 0) {
          return {
            resolution: { _tag: "ambiguous", earliestCandidateIndex: undefined },
            matchedSuccessorOffset: undefined,
            matchedSuccessorChainDelta: undefined,
          };
        }
        return {
          resolution: { _tag: "unresolved" },
          matchedSuccessorOffset: undefined,
          matchedSuccessorChainDelta: undefined,
        };
      };
      if (effectiveExtraCompletion === 0) {
        const aligned = alignPromptSequenceTarget(
          chain.entries,
          prepared,
          rows,
          localIndex,
          minTargetRowIndex,
          chain.frozenAtReanchor === true,
          undefined,
          undefined,
          undefined,
          chain.frozenAtReanchor === true ? chain.frozenAtStepIndex : undefined,
        );
        if (!aligned.matched) return fallbackUpperBoundWhenAlignmentUnavailable();
        const { resolution } = evaluateAlignedUpperBound(chain.entries, aligned, localIndex);
        if (
          canCompactUpperBoundChain(localIndex) &&
          rows.length < rowLimit &&
          aligned.effectiveM === rows.length
        ) {
          compactAlignedSequenceChain(
            chain,
            rows,
            aligned.effectiveM,
            aligned.canMatch,
            aligned.fwd,
            aligned.bwd,
          );
        }
        return resolution;
      }
      const targetLocal = sequence.targetIndex - chain.baseIndex;
      let activeDeltaFromTarget = 0;
      for (
        let i = Math.max(0, targetLocal + 1);
        i <= localIndex && i < chain.entries.length;
        i += 1
      ) {
        if (!chain.entries[i]!.confirmedAbsent) {
          activeDeltaFromTarget += 1;
        }
      }
      const trailingActiveEntries = countTrailingActiveChainEntries(chain, localIndex);
      const subsequentCount = Math.max(
        0,
        baseline.subsequentDispatchedCount - activeDeltaFromTarget,
        trailingActiveEntries,
      );
      const allowTrailingExtraRows =
        chain.frozenAtReanchor === true || subsequentCount > trailingActiveEntries;
      const maxTrailingExtraRows =
        subsequentCount > trailingActiveEntries
          ? subsequentCount - trailingActiveEntries
          : undefined;
      const viable: Array<{
        readonly w: number;
        readonly evalSeq: ReadonlyArray<PromptSequenceEntry>;
        readonly aligned: Extract<
          ReturnType<typeof alignPromptSequenceTarget>,
          { readonly matched: true }
        >;
        readonly evalResult: ReturnType<typeof evaluateAlignedUpperBound>;
      }> = [];
      for (let w = 0; w <= effectiveExtraCompletion; w += 1) {
        const evalCandidate = buildLeadingWildcardSequence(chain.entries, prepared, w);
        const evalTargetIndex = localIndex + w;
        const evalAligned = alignPromptSequenceTarget(
          evalCandidate.seq,
          evalCandidate.prepared,
          rows,
          evalTargetIndex,
          minTargetRowIndex,
          allowTrailingExtraRows,
          undefined,
          maxTrailingExtraRows,
          undefined,
          chain.frozenAtReanchor === true ? chain.frozenAtStepIndex : undefined,
        );
        if (evalAligned.matched) {
          viable.push({
            w,
            evalSeq: evalCandidate.seq,
            aligned: evalAligned,
            evalResult: evaluateAlignedUpperBound(evalCandidate.seq, evalAligned, evalTargetIndex),
          });
        }
      }
      if (viable.length === 0) {
        return fallbackUpperBoundWhenAlignmentUnavailable();
      }
      const provenAbsentAfterTarget = countProvenAbsentAfterInAllViable(chain, viable, localIndex);
      const effectiveSubsequentCount = Math.max(0, subsequentCount - provenAbsentAfterTarget);
      const hasFoundProof = (candidate: (typeof viable)[number]): boolean => {
        if (candidate.evalResult.resolution._tag !== "found") return false;
        const foundIndex = candidate.evalResult.resolution.index;
        if (
          effectiveSubsequentCount === 0 ||
          selectAfter(foundIndex, effectiveSubsequentCount - 1) !== undefined
        ) {
          return true;
        }
        if (
          chain.frozenAtReanchor === true &&
          chain.frozenAtStepIndex !== undefined &&
          foundIndex <= chain.frozenAtStepIndex
        ) {
          const frozenRequired = Math.max(0, trailingActiveEntries - provenAbsentAfterTarget);
          return (
            frozenRequired === 0 ||
            selectAfter(foundIndex, frozenRequired - 1, chain.frozenAtStepIndex + 1) !== undefined
          );
        }
        return false;
      };
      const hasAbsentProof = (candidate: (typeof viable)[number]): boolean => {
        const { resolution, matchedSuccessorOffset, matchedSuccessorChainDelta } =
          candidate.evalResult;
        if (
          resolution._tag !== "absent" ||
          resolution.nextInsertedIndex === undefined ||
          matchedSuccessorOffset === undefined ||
          matchedSuccessorChainDelta === undefined
        ) {
          return false;
        }
        const successorLocalIndex = localIndex + matchedSuccessorChainDelta;
        const provenAbsentAfterSuccessor = countProvenAbsentAfterInAllViable(
          chain,
          viable,
          successorLocalIndex,
        );
        const remainingSubsequent = Math.max(
          0,
          subsequentCount - matchedSuccessorOffset - provenAbsentAfterSuccessor,
        );
        if (
          remainingSubsequent === 0 ||
          selectAfter(resolution.nextInsertedIndex, remainingSubsequent - 1) !== undefined
        ) {
          return true;
        }
        if (
          chain.frozenAtReanchor === true &&
          chain.frozenAtStepIndex !== undefined &&
          resolution.nextInsertedIndex <= chain.frozenAtStepIndex
        ) {
          const frozenRemainingAfterSuccessor = Math.max(
            0,
            countTrailingActiveChainEntries(chain, successorLocalIndex) -
              provenAbsentAfterSuccessor,
          );
          return (
            frozenRemainingAfterSuccessor === 0 ||
            selectAfter(
              resolution.nextInsertedIndex,
              frozenRemainingAfterSuccessor - 1,
              chain.frozenAtStepIndex + 1,
            ) !== undefined
          );
        }
        return false;
      };
      const candidateIndexOf = (resolution: SingleUpperBoundResolution): number | undefined =>
        resolution._tag === "found"
          ? resolution.index
          : resolution._tag === "absent"
            ? resolution.nextInsertedIndex
            : resolution._tag === "ambiguous"
              ? resolution.earliestCandidateIndex
              : undefined;
      const resolveViableUpperBound = (): SingleUpperBoundResolution => {
        const minViable = viable[0]!;
        for (let i = viable.length - 1; i >= 1; i -= 1) {
          const candidate = viable[i]!;
          if (hasFoundProof(candidate)) {
            const allLaterResolved = viable
              .slice(i)
              .every(
                (later) =>
                  later.evalResult.resolution._tag === "found" ||
                  later.evalResult.resolution._tag === "absent",
              );
            return allLaterResolved
              ? candidate.evalResult.resolution
              : {
                  _tag: "ambiguous",
                  earliestCandidateIndex:
                    candidate.evalResult.resolution._tag === "found"
                      ? candidate.evalResult.resolution.index
                      : undefined,
                };
          }
          const allEarlierUnresolved = viable
            .slice(0, i)
            .every((earlier) => earlier.evalResult.resolution._tag === "unresolved");
          if (allEarlierUnresolved && hasAbsentProof(candidate)) {
            const allLaterAbsent = viable
              .slice(i)
              .every((later) => later.evalResult.resolution._tag === "absent");
            return allLaterAbsent
              ? candidate.evalResult.resolution
              : {
                  _tag: "ambiguous",
                  earliestCandidateIndex:
                    candidate.evalResult.resolution._tag === "absent"
                      ? candidate.evalResult.resolution.nextInsertedIndex
                      : undefined,
                };
          }
        }
        if (minViable.evalResult.resolution._tag === "unresolved") {
          let earliestShiftedCandidate: number | undefined = undefined;
          for (let i = 1; i < viable.length; i += 1) {
            const candidateIdx = candidateIndexOf(viable[i]!.evalResult.resolution);
            if (
              candidateIdx !== undefined &&
              (earliestShiftedCandidate === undefined || candidateIdx < earliestShiftedCandidate)
            ) {
              earliestShiftedCandidate = candidateIdx;
            }
          }
          if (earliestShiftedCandidate !== undefined) {
            return { _tag: "ambiguous", earliestCandidateIndex: earliestShiftedCandidate };
          }
          return minViable.evalResult.resolution;
        }
        const allViableResolvedForFound = viable.every(
          (candidate) =>
            candidate.evalResult.resolution._tag === "found" ||
            candidate.evalResult.resolution._tag === "absent",
        );
        if (
          (minViable.w === 0 && viable.length === 1) ||
          (hasFoundProof(minViable) && allViableResolvedForFound) ||
          (hasAbsentProof(minViable) && viable.length === 1)
        ) {
          return minViable.evalResult.resolution;
        }
        if (minViable.evalResult.resolution._tag === "found") {
          return {
            _tag: "ambiguous",
            earliestCandidateIndex: minViable.evalResult.resolution.index,
          };
        }
        if (minViable.evalResult.resolution._tag === "absent") {
          return minViable.evalResult.resolution.nextInsertedIndex !== undefined
            ? {
                _tag: "ambiguous",
                earliestCandidateIndex: minViable.evalResult.resolution.nextInsertedIndex,
              }
            : { _tag: "unresolved" };
        }
        return minViable.evalResult.resolution;
      };
      const resolution = resolveViableUpperBound();
      if (
        viable.length === 1 &&
        (resolution._tag === "found" || resolution._tag === "absent") &&
        !allowTrailingExtraRows &&
        canCompactUpperBoundChain(localIndex) &&
        rows.length >= effectiveExtraCompletion &&
        rows.length < rowLimit &&
        viable[0]!.aligned.effectiveM === rows.length &&
        chain.entries.length >= CLEAN_PREFIX_COMPACT_THRESHOLD
      ) {
        const only = viable[0]!;
        if (
          compactAlignedSequenceChain(
            chain,
            rows,
            only.aligned.effectiveM,
            only.aligned.canMatch,
            only.aligned.fwd,
            only.aligned.bwd,
            chain.entries.length - 1,
            only.w,
          )
        ) {
          chain.extraCompletionResolved = true;
        }
      }
      return resolution;
    };
    if (targetEntry?.confirmedAbsent === true) {
      if (targetEntry.resolvedAbsentSuccessor !== undefined) {
        return targetEntry.resolvedAbsentSuccessor._tag === "found"
          ? { _tag: "absent", nextInsertedIndex: targetEntry.resolvedAbsentSuccessor.index }
          : {
              _tag: "ambiguous",
              earliestCandidateIndex: targetEntry.resolvedAbsentSuccessor.earliestCandidateIndex,
            };
      }
      const afterStart = Math.max(0, sequence.targetIndex + 1 - chain.baseIndex);
      for (let k = afterStart; k < chain.entries.length; k += 1) {
        const nextEntry = chain.entries[k]!;
        if (nextEntry.confirmedAbsent) continue;
        if (nextEntry.resolvedRowIndex !== undefined) {
          return { _tag: "absent", nextInsertedIndex: nextEntry.resolvedRowIndex };
        }
        if (nextEntry.resolvedBounds !== undefined) {
          if (nextEntry.resolvedBounds.index !== undefined) {
            return { _tag: "absent", nextInsertedIndex: nextEntry.resolvedBounds.index };
          }
          const nextCandidateIdx =
            nextEntry.resolvedBounds.upperBoundCandidateIndex ??
            nextEntry.resolvedBounds.errorExclusionIndex;
          if (nextCandidateIdx !== undefined) {
            return {
              _tag: "ambiguous",
              earliestCandidateIndex: nextCandidateIdx,
            };
          }
          return { _tag: "unresolved" };
        }
        if (
          chainNeedsSequenceAlignment(chain, k) ||
          (effectiveExtraCompletion > 0 &&
            chain.entries.length + effectiveExtraCompletion <=
              MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES)
        ) {
          const nextStatus = resolveAlignedUpperBoundAt(k, nextEntry, baseline.startIndex);
          if (nextStatus._tag === "found") {
            return { _tag: "absent", nextInsertedIndex: nextStatus.index };
          }
          return nextStatus;
        }
        if (chain.anchorStartIndex === undefined) {
          return { _tag: "ambiguous", earliestCandidateIndex: undefined };
        }
        let activeOffset = 0;
        for (let i = 0; i < k; i += 1) {
          if (!chain.entries[i]!.confirmedAbsent) activeOffset += 1;
        }
        let nextIdx = selectAfter(chain.anchorStartIndex, activeOffset);
        if (effectiveExtraCompletion > 0) {
          const shiftedOffset = activeOffset + effectiveExtraCompletion;
          const trailingAfterK = countTrailingActiveChainEntries(chain, k);
          const hasShiftedProof =
            trailingAfterK === 0 ||
            selectAfter(chain.anchorStartIndex, shiftedOffset + trailingAfterK) !== undefined;
          if (hasShiftedProof) {
            const shiftedIdx = selectAfter(chain.anchorStartIndex, shiftedOffset);
            if (shiftedIdx !== undefined) {
              nextIdx = shiftedIdx;
            }
          }
        }
        return nextIdx !== undefined
          ? { _tag: "absent", nextInsertedIndex: nextIdx }
          : { _tag: "unresolved" };
      }
      return { _tag: "absent", nextInsertedIndex: undefined };
    }
    if (targetEntry?.resolvedRowIndex !== undefined) {
      return { _tag: "found", index: targetEntry.resolvedRowIndex };
    }
    if (targetEntry?.resolvedBounds !== undefined) {
      if (targetEntry.resolvedBounds.index !== undefined) {
        return { _tag: "found", index: targetEntry.resolvedBounds.index };
      }
      const targetCandidateIdx =
        targetEntry.resolvedBounds.upperBoundCandidateIndex ??
        targetEntry.resolvedBounds.errorExclusionIndex;
      if (targetCandidateIdx !== undefined) {
        return {
          _tag: "ambiguous",
          earliestCandidateIndex: targetCandidateIdx,
        };
      }
      return { _tag: "unresolved" };
    }
    const cLocal =
      targetEntry !== undefined
        ? chain.entries.indexOf(targetEntry)
        : sequence.targetIndex - chain.baseIndex;
    if (
      cLocal >= 0 &&
      cLocal < chain.entries.length &&
      (chainNeedsSequenceAlignment(chain, cLocal) ||
        (effectiveExtraCompletion > 0 &&
          chain.entries.length + effectiveExtraCompletion <= MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES))
    ) {
      return resolveAlignedUpperBoundAt(cLocal, targetEntry, baseline.startIndex);
    }
  }
  const resolved = resolveBaselineUserInputIndex(database, selectAfter, baseline);
  if (resolved.index !== undefined && resolved.provenOwnIndex !== undefined) {
    return { _tag: "found", index: resolved.index };
  }
  const earliestCandidateIndex = resolved.index ?? resolved.upperBoundCandidateIndex;
  if (earliestCandidateIndex !== undefined) {
    return { _tag: "ambiguous", earliestCandidateIndex };
  }
  return { _tag: "unresolved" };
};

const resolveUpperBoundUserInputIndex = (
  database: NodeSqlite.DatabaseSync,
  selectAfter: (
    afterIndex: number,
    offset: number,
    exclusiveUpperIndex?: number,
  ) => number | undefined,
  upperBoundCandidates: ReadonlyArray<PromptBaseline | "unresolved" | "overflow">,
): UpperBoundResolution => {
  if (upperBoundCandidates.length === 0) return { _tag: "none" };
  let sawAbsent = false;
  let blocked: "unresolved" | "ambiguous" | undefined = undefined;
  let earliestClamp: number | undefined = undefined;
  const noteClamp = (idx: number | undefined) => {
    if (idx !== undefined && (earliestClamp === undefined || idx < earliestClamp)) {
      earliestClamp = idx;
    }
  };
  for (const candidate of upperBoundCandidates) {
    if (candidate === "overflow") {
      return { _tag: "ambiguous", earliestCandidateIndex: earliestClamp };
    }
    if (candidate === "unresolved") {
      if (blocked === undefined) blocked = "unresolved";
      continue;
    }
    const status = resolveSingleUpperBound(database, selectAfter, candidate);
    if (status._tag === "found") {
      if (blocked === undefined) {
        return { _tag: "found", index: status.index };
      }
      noteClamp(status.index);
      break;
    }
    if (status._tag === "ambiguous") {
      if (status.earliestCandidateIndex === undefined) {
        if (earliestClamp !== undefined) {
          return { _tag: "ambiguous", earliestCandidateIndex: earliestClamp };
        }
        return status;
      }
      blocked = "ambiguous";
      noteClamp(status.earliestCandidateIndex);
      continue;
    }
    if (status._tag === "absent") {
      sawAbsent = true;
      if (status.nextInsertedIndex !== undefined) {
        if (blocked === undefined) {
          return { _tag: "found", index: status.nextInsertedIndex };
        }
        noteClamp(status.nextInsertedIndex);
        break;
      }
      continue;
    }
    if (blocked === undefined) blocked = "unresolved";
  }
  if (blocked !== undefined) {
    if (earliestClamp !== undefined) {
      return { _tag: "ambiguous", earliestCandidateIndex: earliestClamp };
    }
    return blocked === "ambiguous"
      ? { _tag: "ambiguous", earliestCandidateIndex: undefined }
      : { _tag: "unresolved" };
  }
  return sawAbsent ? { _tag: "allAbsent" } : { _tag: "unresolved" };
};

// The final step is the current prompt's own; whether the model answered spans the whole turn.
const inspectStepsAfter =
  (
    selfBaseline: PromptBaseline,
    turnStartIndex: number,
    ignoreErrorAtOrBefore?: number,
    ignoreTurnEvidenceAtOrBefore?: number,
    upperBoundBaselines?: ReadonlyArray<PromptBaseline | "unresolved" | "overflow">,
    requireUserInputUpperBound?: boolean,
    requireUserInputBeforeComplete?: boolean,
    boundErrorToOwnUserInput?: boolean,
    boundTurnStartToOwnUserInput?: boolean,
    offsetDelta = 0,
    turnStartBaseline: PromptBaseline = selfBaseline,
    targetSequenceEntry?: PromptSequenceEntry,
  ) =>
  (database: NodeSqlite.DatabaseSync): StepInspection | undefined => {
    const startIndex = selfBaseline.startIndex;
    const hasStatus =
      database.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get() !==
      undefined;
    const selectUserInputAfter = (
      afterIndex: number,
      offset: number,
      exclusiveUpperIndex?: number,
    ) => {
      const row =
        exclusiveUpperIndex === undefined
          ? database
              .prepare(
                "SELECT idx FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx ASC LIMIT 1 OFFSET ?",
              )
              .get(afterIndex, USER_INPUT_STEP_TYPE, offset)
          : database
              .prepare(
                "SELECT idx FROM steps WHERE idx > ? AND idx < ? AND step_type = ? ORDER BY idx ASC LIMIT 1 OFFSET ?",
              )
              .get(afterIndex, exclusiveUpperIndex, USER_INPUT_STEP_TYPE, offset);
      return typeof row?.idx === "number" ? row.idx : undefined;
    };
    const upperBoundResolution = resolveUpperBoundUserInputIndex(
      database,
      selectUserInputAfter,
      upperBoundBaselines ?? [],
    );
    if (
      requireUserInputUpperBound === true &&
      (upperBoundResolution._tag === "unresolved" || upperBoundResolution._tag === "ambiguous")
    ) {
      return undefined;
    }
    if (
      upperBoundResolution._tag === "ambiguous" &&
      upperBoundResolution.earliestCandidateIndex === undefined
    ) {
      return undefined;
    }
    const maxExclusiveIndex =
      upperBoundResolution._tag === "found"
        ? upperBoundResolution.index
        : upperBoundResolution._tag === "ambiguous"
          ? upperBoundResolution.earliestCandidateIndex
          : undefined;
    const selectStep = (whereClause: string) =>
      database.prepare(
        `SELECT idx, step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE ${whereClause} ORDER BY idx DESC LIMIT 1`,
      );
    const newestRow =
      maxExclusiveIndex === undefined
        ? selectStep("idx > ?").get(MAX_ERROR_PAYLOAD_BYTES, startIndex)
        : selectStep("idx > ? AND idx < ?").get(
            MAX_ERROR_PAYLOAD_BYTES,
            startIndex,
            maxExclusiveIndex,
          );
    if (typeof newestRow?.idx !== "number" || typeof newestRow?.type !== "number") return undefined;
    const needsOwnUserInput =
      requireUserInputBeforeComplete === true ||
      boundErrorToOwnUserInput === true ||
      boundTurnStartToOwnUserInput === true;
    const ownResolved = needsOwnUserInput
      ? resolveBaselineUserInputIndex(database, selectUserInputAfter, selfBaseline, {
          offsetDelta,
          exclusiveUpperIndex: maxExclusiveIndex,
          targetSequenceEntry,
        })
      : {
          index: undefined,
          provenOwnIndex: undefined,
          completionIndex: undefined,
          errorExclusionIndex: undefined,
        };
    const ownUserInputIndex = ownResolved.index;
    const provenOwnUserInputIndex = ownResolved.provenOwnIndex;
    const completionUserInputIndex = ownResolved.completionIndex;
    const errorExclusionIndex = ownResolved.errorExclusionIndex;
    const isSamePromptAsTurnStart = turnStartBaseline === selfBaseline && offsetDelta === 0;
    const turnStartOwnUserInputIndex =
      boundTurnStartToOwnUserInput !== true
        ? undefined
        : isSamePromptAsTurnStart
          ? selfBaseline.promptSequence !== undefined
            ? provenOwnUserInputIndex
            : ownUserInputIndex
          : (() => {
              const turnStartResolved = resolveBaselineUserInputIndex(
                database,
                selectUserInputAfter,
                turnStartBaseline,
                {
                  minSubsequentCount: Math.max(1, offsetDelta),
                  exclusiveUpperIndex: maxExclusiveIndex,
                },
              );
              return turnStartBaseline.promptSequence !== undefined
                ? turnStartResolved.provenOwnIndex
                : turnStartResolved.index;
            })();
    const baseErrorLowerBound =
      ignoreErrorAtOrBefore === undefined
        ? startIndex
        : Math.max(startIndex, ignoreErrorAtOrBefore);
    const effectiveErrorInputBound = ownUserInputIndex ?? errorExclusionIndex;
    const errorLowerBound =
      boundErrorToOwnUserInput === true && effectiveErrorInputBound !== undefined
        ? Math.max(baseErrorLowerBound, effectiveErrorInputBound)
        : baseErrorLowerBound;
    const baseEffectiveTurnStartIndex =
      ignoreTurnEvidenceAtOrBefore === undefined
        ? turnStartIndex
        : Math.max(turnStartIndex, ignoreTurnEvidenceAtOrBefore);
    const effectiveTurnStartIndex =
      boundTurnStartToOwnUserInput === true && turnStartOwnUserInputIndex !== undefined
        ? Math.max(baseEffectiveTurnStartIndex, turnStartOwnUserInputIndex)
        : baseEffectiveTurnStartIndex;
    const errorRow =
      newestRow.type === ERROR_STEP_TYPE && newestRow.idx > errorLowerBound
        ? newestRow
        : maxExclusiveIndex === undefined
          ? selectStep("idx > ? AND step_type = ?").get(
              MAX_ERROR_PAYLOAD_BYTES,
              errorLowerBound,
              ERROR_STEP_TYPE,
            )
          : selectStep("idx > ? AND idx < ? AND step_type = ?").get(
              MAX_ERROR_PAYLOAD_BYTES,
              errorLowerBound,
              maxExclusiveIndex,
              ERROR_STEP_TYPE,
            );
    const reachedModelBefore = (stepIndex: number) =>
      boundTurnStartToOwnUserInput === true && turnStartOwnUserInputIndex === undefined
        ? false
        : database
            .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1")
            .get(effectiveTurnStartIndex, stepIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    const newest = parseStep(
      newestRow,
      newestRow.type === ERROR_STEP_TYPE ? reachedModelBefore(newestRow.idx) : false,
    );
    if (newest === undefined) return undefined;
    const errorStep =
      typeof errorRow?.idx === "number" && typeof errorRow?.type === "number"
        ? errorRow === newestRow
          ? newest
          : parseStep(
              errorRow,
              errorRow.type === ERROR_STEP_TYPE ? reachedModelBefore(errorRow.idx) : false,
            )
        : undefined;
    const selected =
      errorStep ??
      (newest.type === ERROR_STEP_TYPE && newest.index <= errorLowerBound ? undefined : newest);
    const progressLowerBound =
      ignoreTurnEvidenceAtOrBefore === undefined
        ? errorLowerBound
        : Math.max(errorLowerBound, ignoreTurnEvidenceAtOrBefore);
    const completionLowerBound =
      requireUserInputBeforeComplete !== true
        ? progressLowerBound
        : completionUserInputIndex === undefined
          ? undefined
          : Math.max(progressLowerBound, completionUserInputIndex);
    const hasPlannerResponseAfterBound =
      completionLowerBound === undefined
        ? false
        : (maxExclusiveIndex === undefined
            ? database
                .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
                .get(completionLowerBound, PLANNER_RESPONSE_STEP_TYPE)
            : database
                .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1")
                .get(completionLowerBound, maxExclusiveIndex, PLANNER_RESPONSE_STEP_TYPE)) !==
          undefined;
    return {
      newest,
      selected,
      hasPlannerResponseAfterBound,
      progressLowerBound,
      completionLowerBound,
      ownUserInputIndex,
      provenOwnUserInputIndex,
      errorExclusionIndex,
    };
  };

function resetAtFrom(text: string, now: DateTime.Utc | undefined): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined || now === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs })) : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function verificationErrorInfo(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const response = Option.getOrUndefined(decodeVerificationError(json));
    if (response === undefined) continue;
    for (const detail of response.error.details) {
      const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
      if (info !== undefined) return info;
    }
  }
  return undefined;
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
      readonly evidenceId?: number;
    }
  | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const evidence = step?.type === ERROR_STEP_TYPE ? { evidenceId: step.index } : {};
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable", ...evidence }) as const;
  const isQuotaOrRateLimitStep =
    QUOTA_EXHAUSTED.test(text) || apiError?.[1] === "429" || apiError?.[3] === "RESOURCE_EXHAUSTED";
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    const quotaStep = isQuotaOrRateLimitStep;
    const quotaFailure = makeProviderFailure({
      class: "usage_limit",
      message: "You have reached your Antigravity quota for this period.",
      code: quotaStep ? (apiError?.[3] ?? "QUOTA_EXHAUSTED") : "QUOTA_EXHAUSTED",
      retryable: true,
      resetAt: quotaStep ? (resetAtFrom(text, now) ?? null) : null,
    });
    return quotaStep
      ? reusable(quotaFailure)
      : ({ failure: quotaFailure, threadDisposition: "reusable" } as const);
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      }),
      threadDisposition: "broken",
      ...evidence,
    };
  }
  const verification = verificationErrorInfo(text);
  if (verification !== undefined) {
    return reusable(
      makeProviderFailure({
        class: "permission_error",
        message: "Verify your Google account, then retry this turn.",
        code: "VALIDATION_REQUIRED",
        retryable: false,
        verificationUrl: verification.metadata?.validation_url,
      }),
    );
  }
  if (apiError === null) {
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: "Antigravity stopped this turn because of an error.",
      }),
    );
  }
  const [, httpStatus, message, status] = apiError;
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && step?.reachedModel === true;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: message!.trim(),
    code: status ?? null,
    retryable: rateLimited || transientNotFound || Number(httpStatus) >= 500,
    resetAt: resetAtFrom(text, now) ?? null,
  });
  return transientNotFound
    ? { failure, threadDisposition: "reusable", resumeWith: "continue", ...evidence }
    : reusable(failure);
}

const isMissingPath = (filePath: string) =>
  NodeFSP.lstat(filePath).then(
    () => false,
    (error: unknown) =>
      typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT",
  );

const conversationSegments = ["antigravity-acp", "conversations"];

type PromptOutcomeCheck = ((
  result: EffectAcpSchema.PromptResponse,
  options?: {
    readonly retired?: boolean;
    readonly reportProgress?: boolean;
    readonly ignoreErrorAtOrBefore?: number;
    readonly ignoreTurnEvidenceAtOrBefore?: number;
    readonly stopBeforeUserInputAfter?: () => unknown;
    readonly requireUserInputUpperBound?: boolean;
    readonly requireUserInputBeforeComplete?: boolean;
    readonly boundErrorToOwnUserInput?: boolean;
    readonly boundTurnStartToOwnUserInput?: boolean;
    readonly userInputOffsetDelta?: number;
    readonly targetSequenceEntry?: PromptSequenceEntry;
    readonly onStepBound?: (stepIndex: number) => void;
    readonly onOwnUserInputIndex?: (stepIndex: number) => void;
    readonly onErrorExclusionIndex?: (stepIndex: number) => void;
  },
) => Effect.Effect<ReturnType<typeof turnFailure> | "completed" | "inconclusive">) & {
  readonly baselineUnavailable?: boolean;
  readonly remainingUnanchoredPriorPromptCount?: number;
  readonly outstandingPriorPromptCount?: number;
  readonly outstandingCompletionPromptCount?: number;
  readonly upperBoundStatus?: "confirmed_absent" | "definite" | "uncertain";
  readonly hasUserInputSinceBaseline?: () => Effect.Effect<boolean>;
  readonly ownUserInputIndex?: (
    userInputOffsetDelta?: number,
    options?: {
      readonly stopBeforeUserInputAfter?: () => unknown;
      readonly requireUserInputUpperBound?: boolean;
      readonly targetSequenceEntry?: PromptSequenceEntry;
    },
  ) => Effect.Effect<number | undefined>;
  readonly errorExclusionIndex?: (
    userInputOffsetDelta?: number,
    options?: {
      readonly stopBeforeUserInputAfter?: () => unknown;
      readonly requireUserInputUpperBound?: boolean;
      readonly targetSequenceEntry?: PromptSequenceEntry;
    },
  ) => Effect.Effect<number | undefined>;
  readonly noteSubsequentPrompt?: () => (() => void) | undefined;
  readonly notePriorPromptRejected?: () => void;
  readonly attachPromptSequence?: (attach: {
    readonly chain: PromptSequenceChain;
    readonly targetEntry?: PromptSequenceEntry;
    readonly targetIndex: number;
    readonly extraCompletionPromptCount?: number;
    readonly anchorAtSelfBaseline?: boolean;
    readonly freezePriorChain?: PromptSequenceChain;
  }) => void;
};

interface PromptSequenceEntry {
  readonly needle: string | ReadonlyArray<string>;
  settled: boolean;
  maybeRejected: boolean;
  confirmedAbsent: boolean;
  bound?: boolean | undefined;
  minRowIndex?: number | undefined;
  resolvedRowIndex?: number | undefined;
  resolvedPredecessorIndex?: number | undefined;
  resolvedBounds?:
    | {
        readonly index: number | undefined;
        readonly completionIndex: number | undefined;
        readonly errorExclusionIndex: number | undefined;
        readonly upperBoundCandidateIndex?: number | undefined;
      }
    | undefined;
  resolvedAbsentSuccessor?:
    | { readonly _tag: "found"; readonly index: number }
    | { readonly _tag: "ambiguous"; readonly earliestCandidateIndex: number | undefined }
    | undefined;
}

interface PromptSequenceChain {
  anchorStartIndex: number | undefined;
  baseIndex: number;
  readonly entries: Array<PromptSequenceEntry>;
  compactedEntries?: Array<PromptSequenceEntry> | undefined;
  frozenAtReanchor?: boolean | undefined;
  frozenAtStepIndex?: number | undefined;
  extraCompletionResolved?: boolean | undefined;
}

interface PromptSequenceContext {
  readonly chain: PromptSequenceChain;
  readonly targetEntry: PromptSequenceEntry | undefined;
  readonly targetIndex: number;
  readonly extraCompletionPromptCount: number;
  readonly preAdmission?: boolean | undefined;
  readonly allowChainCompaction?: boolean | undefined;
}

interface PromptBaseline {
  readonly root: string;
  readonly sessionId: string;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  readonly startIndex: number;
  ownUserInputOffset: number;
  completionUserInputOffset: number;
  resolvedBeforeLaterPrompt: number | undefined;
  subsequentDispatchedCount: number;
  promptSequence: PromptSequenceContext | undefined;
}

// Where each check's prompt started, so a prompt-steer can read the whole turn.
const promptBaselines = new WeakMap<object, PromptBaseline>();

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`. Its
 * session log ends that turn with an error step, so the check reads only steps the
 * current prompt added, read-only, from this session's own unlinked database. Without
 * that evidence a typed `refusal` still fails the turn.
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
  turnStart?:
    | PromptOutcomeCheck
    | {
        readonly baseCheck?: unknown;
        readonly minTurnStartIndex?: number;
        readonly priorPromptCount?: number;
      },
  watchOptions?: {
    readonly priorPromptCount?: number;
    readonly promptCountBaseline?: unknown;
    readonly countFromSessionStart?: boolean;
    readonly unanchoredPriorPromptCount?: number;
    readonly unanchoredPriorPromptTexts?: ReadonlyArray<string | ReadonlyArray<string>>;
    readonly extraCompletionPromptCount?: number;
    readonly freezeBaselines?: ReadonlyArray<unknown>;
    readonly promptSequence?: {
      readonly chain: PromptSequenceChain;
      readonly targetEntry?: PromptSequenceEntry;
      readonly targetIndex: number;
      readonly preAdmission?: boolean;
    };
  },
) {
  const typedOnly: PromptOutcomeCheck = Object.assign(
    (result: EffectAcpSchema.PromptResponse) =>
      DateTime.now.pipe(
        Effect.map(
          (now) => turnFailure(result.stopReason, undefined, now) ?? ("inconclusive" as const),
        ),
      ),
    { baselineUnavailable: true as const },
  );
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        return undefined;
      }
      const database = await antigravityManagedPath(root, segments, "file");
      // A path that exists but fails the proof is a link or other foreign entry; only ENOENT is absent.
      if (database === undefined) {
        const missing = await isMissingPath(NodePath.join(root, ...segments));
        return missing ? { root, identity: undefined, startIndex: -1 } : undefined;
      }
      return { root, identity: database.info, startIndex: undefined };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return typedOnly;
  }
  // A turn baseline from an earlier copy of this session's log has no bearing on this one.
  const rawTurnStart =
    turnStart !== undefined && "baseCheck" in turnStart && typeof turnStart.baseCheck === "function"
      ? turnStart.baseCheck
      : turnStart;
  const turnBaseline = rawTurnStart === undefined ? undefined : promptBaselines.get(rawTurnStart);
  const countFromSessionStart = watchOptions?.countFromSessionStart === true;
  const rawCountBaselineInput = countFromSessionStart
    ? undefined
    : watchOptions?.promptCountBaseline !== undefined
      ? watchOptions.promptCountBaseline
      : watchOptions?.unanchoredPriorPromptCount !== undefined &&
          watchOptions?.priorPromptCount === undefined
        ? undefined
        : rawTurnStart;
  const rawCountBaseline =
    rawCountBaselineInput !== null &&
    (typeof rawCountBaselineInput === "object" || typeof rawCountBaselineInput === "function") &&
    "baseCheck" in rawCountBaselineInput &&
    typeof rawCountBaselineInput.baseCheck === "function"
      ? rawCountBaselineInput.baseCheck
      : rawCountBaselineInput;
  const countBaseline =
    rawCountBaseline !== null &&
    (typeof rawCountBaseline === "object" || typeof rawCountBaseline === "function")
      ? promptBaselines.get(rawCountBaseline)
      : undefined;
  const rawPriorPromptCount =
    watchOptions?.priorPromptCount ??
    (turnStart !== undefined &&
    "priorPromptCount" in turnStart &&
    typeof turnStart.priorPromptCount === "number"
      ? turnStart.priorPromptCount
      : undefined);
  const priorPromptCount =
    typeof rawPriorPromptCount === "number" &&
    Number.isInteger(rawPriorPromptCount) &&
    rawPriorPromptCount > 0
      ? rawPriorPromptCount
      : 0;
  const unanchoredPriorPromptCount =
    typeof watchOptions?.unanchoredPriorPromptCount === "number" &&
    Number.isInteger(watchOptions.unanchoredPriorPromptCount) &&
    watchOptions.unanchoredPriorPromptCount > 0
      ? watchOptions.unanchoredPriorPromptCount
      : 0;
  const unanchoredPriorPromptTexts =
    unanchoredPriorPromptCount > 0 &&
    watchOptions?.unanchoredPriorPromptTexts !== undefined &&
    watchOptions.unanchoredPriorPromptTexts.length === unanchoredPriorPromptCount
      ? watchOptions.unanchoredPriorPromptTexts
      : undefined;
  const extraCompletionPromptCount =
    typeof watchOptions?.extraCompletionPromptCount === "number" &&
    Number.isInteger(watchOptions.extraCompletionPromptCount) &&
    watchOptions.extraCompletionPromptCount > 0
      ? watchOptions.extraCompletionPromptCount
      : 0;
  const matchesBaseline = (
    baseline: PromptBaseline | undefined,
    currentStartIndex: number,
  ): baseline is PromptBaseline =>
    baseline !== undefined &&
    baseline.root === before.root &&
    baseline.sessionId === sessionId &&
    baseline.startIndex <= currentStartIndex &&
    (baseline.identity === undefined ||
      (before.identity !== undefined &&
        baseline.identity.dev === before.identity.dev &&
        baseline.identity.ino === before.identity.ino));
  const baselineRead =
    before.startIndex !== undefined
      ? {
          startIndex: before.startIndex,
          committedPriorUserInputs: 0,
          sequenceOutstandingPrior: undefined as number | undefined,
          resolvedRemainingExtraCompletion: undefined as number | undefined,
          remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
        }
      : yield* readSteps(NodePath.join(before.root, ...segments), (database) => {
          const currentStartIndex = lastStepIndex(database) ?? -1;
          const captureSequenceInput = watchOptions?.promptSequence;
          const captureSequenceChain = captureSequenceInput?.chain;
          const captureSlotIndex =
            captureSequenceChain !== undefined
              ? captureSequenceInput!.targetIndex - captureSequenceChain.baseIndex
              : -1;
          const captureSlotEntry =
            captureSequenceChain !== undefined &&
            captureSequenceInput!.targetEntry === undefined &&
            captureSlotIndex >= 0
              ? captureSequenceChain.entries[captureSlotIndex]
              : undefined;
          const captureTargetConflicts =
            captureSequenceChain !== undefined &&
            captureSequenceInput!.targetEntry === undefined &&
            (captureSlotIndex < 0 ||
              (captureSequenceInput!.preAdmission === true && captureSlotEntry !== undefined) ||
              entryConflictsWithUnattachedBaseline(captureSlotEntry, currentStartIndex));
          const frozenBaselines = new Set<PromptBaseline>();
          const freezeResolvedBeforeDispatch = (baseline: PromptBaseline | undefined) => {
            if (
              !matchesBaseline(baseline, currentStartIndex) ||
              frozenBaselines.has(baseline) ||
              baseline.resolvedBeforeLaterPrompt !== undefined
            ) {
              return;
            }
            const sequence = baseline.promptSequence;
            if (sequence !== undefined && isConflictingUnattachedSequence(baseline, sequence)) {
              return;
            }
            const hasSettledMaybeRejectedSequence =
              sequence !== undefined &&
              sequence.chain.frozenAtReanchor !== true &&
              sequence.chain.entries.every((entry) => entry.settled || entry.confirmedAbsent) &&
              sequence.chain.entries.some((entry) => entry.maybeRejected);
            if (
              baseline.completionUserInputOffset === baseline.ownUserInputOffset &&
              !hasSettledMaybeRejectedSequence
            ) {
              return;
            }
            if (sequence !== undefined) {
              const { chain } = sequence;
              if (
                chain.frozenAtReanchor === true ||
                !chain.entries.every((entry) => entry.settled || entry.confirmedAbsent)
              ) {
                return;
              }
              if (hasSettledMaybeRejectedSequence) {
                frozenBaselines.add(baseline);
                let effectiveExtra = effectiveSequenceExtraCompletionCount(sequence);
                if (chain.baseIndex > 0 && effectiveExtra > 0) {
                  return;
                }
                let targetLocal =
                  sequence.targetEntry !== undefined
                    ? chain.entries.indexOf(sequence.targetEntry)
                    : sequence.targetIndex - chain.baseIndex;
                if (
                  targetLocal >= 0 &&
                  targetLocal < chain.entries.length &&
                  !chain.entries[targetLocal]!.confirmedAbsent &&
                  chain.entries.length + effectiveExtra > MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES
                ) {
                  const overflowTrailing = countTrailingActiveChainEntries(chain, targetLocal);
                  const overflowSubsequent = Math.max(
                    0,
                    baseline.subsequentDispatchedCount,
                    overflowTrailing,
                  );
                  if (
                    overflowSubsequent <= overflowTrailing &&
                    compactOverflowUniqueAnchor(
                      database,
                      chain,
                      chain.anchorStartIndex ?? baseline.startIndex,
                      effectiveExtra,
                      currentStartIndex,
                      chain.anchorStartIndex !== undefined ||
                        (sequence.targetIndex === 0 && baseline.ownUserInputOffset === 0),
                    )
                  ) {
                    effectiveExtra = effectiveSequenceExtraCompletionCount(sequence);
                    targetLocal =
                      sequence.targetEntry !== undefined
                        ? chain.entries.indexOf(sequence.targetEntry)
                        : sequence.targetIndex - chain.baseIndex;
                  }
                }
                if (
                  targetLocal < 0 ||
                  targetLocal >= chain.entries.length ||
                  chain.entries[targetLocal]!.confirmedAbsent ||
                  chain.entries.length + effectiveExtra > MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES
                ) {
                  return;
                }
                const trailingActiveEntries = countTrailingActiveChainEntries(chain, targetLocal);
                const subsequentCount = Math.max(
                  0,
                  baseline.subsequentDispatchedCount,
                  trailingActiveEntries,
                );
                if (subsequentCount > trailingActiveEntries) return;
                const anchorStartIndex = chain.anchorStartIndex ?? baseline.startIndex;
                const minTargetRowIndex = Math.max(baseline.startIndex, anchorStartIndex);
                const { prepared, minByteLength } = prepareSequenceEntries(chain.entries);
                const rowLimit = Math.max(chain.entries.length + effectiveExtra + 16, 64);
                const rows = loadAlignmentRows(
                  database,
                  anchorStartIndex,
                  currentStartIndex,
                  rowLimit,
                  minByteLength,
                );
                if (rows.length >= rowLimit) return;
                const viable: Array<{
                  readonly w: number;
                  readonly evalSeq: ReadonlyArray<PromptSequenceEntry>;
                  readonly aligned: Extract<
                    ReturnType<typeof alignPromptSequenceTarget>,
                    { readonly matched: true }
                  >;
                }> = [];
                for (let w = 0; w <= effectiveExtra; w += 1) {
                  const evalCandidate = buildLeadingWildcardSequence(chain.entries, prepared, w);
                  const aligned = alignPromptSequenceTarget(
                    evalCandidate.seq,
                    evalCandidate.prepared,
                    rows,
                    targetLocal + w,
                    minTargetRowIndex,
                    false,
                  );
                  if (aligned.matched) {
                    viable.push({ w, evalSeq: evalCandidate.seq, aligned });
                  }
                }
                if (viable.length !== 1) return;
                const only = viable[0]!;
                if (
                  only.w !== effectiveExtra ||
                  only.aligned.minIndex === undefined ||
                  only.aligned.minIndex !== only.aligned.maxIndex
                ) {
                  return;
                }
                if (effectiveExtra > 0) {
                  const provenAbsentAfterTarget = countProvenAbsentAfterInAllViable(
                    chain,
                    viable,
                    targetLocal,
                  );
                  const effectiveSubsequentCount = Math.max(
                    0,
                    subsequentCount - provenAbsentAfterTarget,
                  );
                  if (effectiveSubsequentCount > 0) {
                    let rowsAfterTarget = 0;
                    for (const row of rows) {
                      if (row.idx > only.aligned.maxIndex) rowsAfterTarget += 1;
                    }
                    if (rowsAfterTarget < effectiveSubsequentCount) return;
                  }
                }
                baseline.resolvedBeforeLaterPrompt = only.aligned.maxIndex;
                return;
              }
              if (chain.baseIndex > 0) {
                return;
              }
            }
            frozenBaselines.add(baseline);
            const proofOffset =
              baseline.completionUserInputOffset + baseline.subsequentDispatchedCount;
            const proofRow = database
              .prepare(
                "SELECT idx FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? ORDER BY idx ASC LIMIT 1 OFFSET ?",
              )
              .get(baseline.startIndex, currentStartIndex, USER_INPUT_STEP_TYPE, proofOffset);
            if (typeof proofRow?.idx !== "number") return;
            const resolvedRow =
              proofOffset === baseline.completionUserInputOffset
                ? proofRow
                : database
                    .prepare(
                      "SELECT idx FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? ORDER BY idx ASC LIMIT 1 OFFSET ?",
                    )
                    .get(
                      baseline.startIndex,
                      currentStartIndex,
                      USER_INPUT_STEP_TYPE,
                      baseline.completionUserInputOffset,
                    );
            if (typeof resolvedRow?.idx === "number") {
              baseline.resolvedBeforeLaterPrompt = resolvedRow.idx;
            }
          };
          if (!captureTargetConflicts) {
            freezeResolvedBeforeDispatch(turnBaseline);
            freezeResolvedBeforeDispatch(countBaseline);
            if (watchOptions?.freezeBaselines !== undefined) {
              for (const candidate of watchOptions.freezeBaselines) {
                freezeResolvedBeforeDispatch(
                  candidate !== null &&
                    (typeof candidate === "object" || typeof candidate === "function")
                    ? promptBaselines.get(candidate)
                    : undefined,
                );
              }
            }
          }
          const matchedCountAnchor = matchesBaseline(countBaseline, currentStartIndex);
          if (matchedCountAnchor || countFromSessionStart) {
            const baseAnchorStartIndex = matchedCountAnchor ? countBaseline.startIndex : -1;
            const sequenceInput = watchOptions?.promptSequence;
            const chain = sequenceInput?.chain;
            if (chain !== undefined) {
              if (captureTargetConflicts) {
                return {
                  startIndex: currentStartIndex,
                  committedPriorUserInputs: 0,
                  sequenceOutstandingPrior: undefined as number | undefined,
                  resolvedRemainingExtraCompletion: undefined as number | undefined,
                  remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                };
              }
              if (chain.anchorStartIndex === undefined) {
                chain.anchorStartIndex = baseAnchorStartIndex;
              }
              let effectiveChainExtraCompletion =
                chain.extraCompletionResolved === true ? 0 : extraCompletionPromptCount;
              let effectiveAnchorStartIndex = chain.anchorStartIndex;
              if (
                chain.frozenAtReanchor !== true &&
                chain.entries.length + effectiveChainExtraCompletion >
                  MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES &&
                compactOverflowUniqueAnchor(
                  database,
                  chain,
                  effectiveAnchorStartIndex,
                  effectiveChainExtraCompletion,
                  currentStartIndex,
                )
              ) {
                effectiveChainExtraCompletion =
                  chain.extraCompletionResolved === true ? 0 : extraCompletionPromptCount;
                effectiveAnchorStartIndex = chain.anchorStartIndex;
              }
              const localPriorEnd = Math.max(
                0,
                Math.min(chain.entries.length, sequenceInput!.targetIndex - chain.baseIndex),
              );
              const priorSlice = chain.entries.slice(0, localPriorEnd);
              const compactFullChainThroughPrior = () => {
                if (
                  chain.frozenAtReanchor === true ||
                  chain.entries.length > MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES
                ) {
                  return;
                }
                const { prepared: fullPrepared, minByteLength: fullMinByteLength } =
                  prepareSequenceEntries(chain.entries);
                const fullRowLimit = Math.max(chain.entries.length + 16, 64);
                const fullRows = loadAlignmentRows(
                  database,
                  effectiveAnchorStartIndex,
                  currentStartIndex,
                  fullRowLimit,
                  fullMinByteLength,
                );
                if (fullRows.length === 0 || fullRows.length >= fullRowLimit) return;
                const fullM = fullRows.length;
                const fullMinRowIndexes = buildEntryMinRowIndexes(chain.entries);
                const fullCanMatch = fullPrepared.map((prep, i) => {
                  const matchRow = new Uint8Array(fullM);
                  const minRowIdx = fullMinRowIndexes[i]!;
                  for (let j = 0; j < fullM; j += 1) {
                    const row = fullRows[j]!;
                    if (row.idx > minRowIdx && canMatchPreparedSequenceEntry(prep, row)) {
                      matchRow[j] = 1;
                    }
                  }
                  return matchRow;
                });
                const fullFwd = buildSequenceForwardDp(chain.entries, fullM, fullCanMatch);
                const fullBwd = buildSequenceBackwardDp(chain.entries, fullM, fullCanMatch);
                if (fullBwd[0]![0] === 1) {
                  compactAlignedSequenceChain(
                    chain,
                    fullRows,
                    fullM,
                    fullCanMatch,
                    fullFwd,
                    fullBwd,
                    localPriorEnd,
                  );
                }
              };
              const resolveShiftedPrior = (
                entries: ReadonlyArray<PromptSequenceEntry>,
                prepared: ReadonlyArray<PreparedSequenceEntry>,
                priorRows: ReadonlyArray<AlignmentRow>,
                lastActiveIndex: number,
                activePriorCount: number,
                compactMaxPrefixLength: number,
                compactSizeForThreshold: number,
                checkUnsettledSkippable: boolean,
              ) => {
                const m = priorRows.length;
                const viablePrior: Array<{
                  readonly w: number;
                  readonly aligned: Extract<
                    ReturnType<typeof alignPromptSequenceTarget>,
                    { readonly matched: true }
                  >;
                }> = [];
                for (let w = 0; w <= effectiveChainExtraCompletion; w += 1) {
                  const evalCandidate = buildLeadingWildcardSequence(entries, prepared, w);
                  const evalAligned = alignPromptSequenceTarget(
                    evalCandidate.seq,
                    evalCandidate.prepared,
                    priorRows,
                    evalCandidate.seq.length - 1,
                    effectiveAnchorStartIndex,
                    false,
                  );
                  if (evalAligned.matched) {
                    viablePrior.push({ w, aligned: evalAligned });
                  }
                }
                if (viablePrior.length === 0) return undefined;
                const hasUnsettledSkippableIn = (candidate: (typeof viablePrior)[number]) => {
                  if (!checkUnsettledSkippable) return false;
                  for (let i = 0; i <= lastActiveIndex; i += 1) {
                    const entry = entries[i]!;
                    if (!entry.settled && !entry.confirmedAbsent) {
                      for (let j = 0; j <= m; j += 1) {
                        if (
                          candidate.aligned.fwd[i + candidate.w]![j] === 1 &&
                          candidate.aligned.bwd[i + candidate.w + 1]![j] === 1
                        ) {
                          return true;
                        }
                      }
                    }
                  }
                  return false;
                };
                if (viablePrior.length === 1) {
                  const only = viablePrior[0]!;
                  const dpLast = lastActiveIndex + only.w;
                  const lastEntryMatched =
                    only.aligned.fwd[dpLast + 1]![m] === 1 &&
                    only.aligned.tailExhausted[dpLast] === 0;
                  const effectiveCommitted = Math.max(0, m - only.w);
                  if (lastEntryMatched) {
                    if (
                      localPriorEnd === chain.entries.length &&
                      m >= effectiveChainExtraCompletion &&
                      chain.frozenAtReanchor !== true &&
                      compactSizeForThreshold >= CLEAN_PREFIX_COMPACT_THRESHOLD &&
                      compactAlignedSequenceChain(
                        chain,
                        priorRows,
                        m,
                        only.aligned.canMatch,
                        only.aligned.fwd,
                        only.aligned.bwd,
                        compactMaxPrefixLength,
                        only.w,
                      )
                    ) {
                      chain.extraCompletionResolved = true;
                    }
                    const sequenceOutstandingPrior = hasUnsettledSkippableIn(only)
                      ? Math.max(1, activePriorCount - effectiveCommitted)
                      : 0;
                    return {
                      startIndex: currentStartIndex,
                      committedPriorUserInputs: effectiveCommitted,
                      sequenceOutstandingPrior,
                      resolvedRemainingExtraCompletion: (m >= effectiveChainExtraCompletion
                        ? 0
                        : undefined) as number | undefined,
                      remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                    };
                  }
                  return {
                    startIndex: currentStartIndex,
                    committedPriorUserInputs: effectiveCommitted,
                    sequenceOutstandingPrior: Math.max(1, activePriorCount - effectiveCommitted),
                    resolvedRemainingExtraCompletion: undefined as number | undefined,
                    remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                  };
                }
                const maxViable = viablePrior[viablePrior.length - 1]!;
                const allViableFinished = viablePrior.every((candidate) => {
                  const dpLast = lastActiveIndex + candidate.w;
                  return (
                    candidate.aligned.fwd[dpLast + 1]![m] === 1 &&
                    candidate.aligned.tailExhausted[dpLast] === 0 &&
                    !hasUnsettledSkippableIn(candidate)
                  );
                });
                const effectiveCommitted = Math.max(0, m - maxViable.w);
                return {
                  startIndex: currentStartIndex,
                  committedPriorUserInputs: effectiveCommitted,
                  sequenceOutstandingPrior: allViableFinished
                    ? 0
                    : Math.max(1, activePriorCount - effectiveCommitted),
                  resolvedRemainingExtraCompletion: (allViableFinished &&
                  m >= effectiveChainExtraCompletion
                    ? 0
                    : undefined) as number | undefined,
                  remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                };
              };
              const needsPriorAlignment =
                priorSlice.length > 0 &&
                priorSlice.length <= MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES &&
                priorSlice.some(
                  (entry) => entry.maybeRejected || (!entry.settled && !entry.confirmedAbsent),
                );
              if (needsPriorAlignment) {
                let lastActiveIndex = -1;
                let activePriorCount = 0;
                for (let i = 0; i < priorSlice.length; i += 1) {
                  if (!priorSlice[i]!.confirmedAbsent) {
                    activePriorCount += 1;
                    lastActiveIndex = i;
                  }
                }
                if (lastActiveIndex === -1) {
                  return {
                    startIndex: currentStartIndex,
                    committedPriorUserInputs: 0,
                    sequenceOutstandingPrior: 0,
                    resolvedRemainingExtraCompletion: undefined as number | undefined,
                    remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                  };
                }
                const activePrefix = priorSlice.slice(0, lastActiveIndex + 1);
                const { prepared, minByteLength } = prepareSequenceEntries(activePrefix);
                const rowLimit = Math.max(
                  priorSlice.length + effectiveChainExtraCompletion + 16,
                  64,
                );
                const priorRows = loadAlignmentRows(
                  database,
                  effectiveAnchorStartIndex,
                  currentStartIndex,
                  rowLimit,
                  minByteLength,
                );
                const m = priorRows.length;
                if (
                  effectiveChainExtraCompletion > 0 &&
                  activePrefix.length + effectiveChainExtraCompletion <=
                    MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES &&
                  priorRows.length < rowLimit
                ) {
                  const shiftedPrior = resolveShiftedPrior(
                    activePrefix,
                    prepared,
                    priorRows,
                    lastActiveIndex,
                    activePriorCount,
                    activePrefix.length,
                    activePrefix.length,
                    true,
                  );
                  if (shiftedPrior !== undefined) {
                    return shiftedPrior;
                  }
                }
                const activePrefixMinRowIndexes = buildEntryMinRowIndexes(activePrefix);
                const canMatch = prepared.map((prep, i) => {
                  const matchRow = new Uint8Array(m);
                  const minRowIdx = activePrefixMinRowIndexes[i]!;
                  for (let j = 0; j < m; j += 1) {
                    const row = priorRows[j]!;
                    if (row.idx > minRowIdx && canMatchPreparedSequenceEntry(prep, row)) {
                      matchRow[j] = 1;
                    }
                  }
                  return matchRow;
                });
                const fwd = buildSequenceForwardDp(activePrefix, m, canMatch);
                const bwd = buildSequenceBackwardDp(activePrefix, m, canMatch);
                if (
                  effectiveChainExtraCompletion === 0 &&
                  chain.frozenAtReanchor !== true &&
                  priorRows.length < rowLimit
                ) {
                  if (localPriorEnd === chain.entries.length) {
                    if (bwd[0]![0] === 1) {
                      compactAlignedSequenceChain(
                        chain,
                        priorRows,
                        m,
                        canMatch,
                        fwd,
                        bwd,
                        activePrefix.length,
                      );
                    }
                  } else {
                    compactFullChainThroughPrior();
                  }
                }
                const tailExhausted = buildSequenceTailExhausted(fwd, m);
                const allExplained = fwd[lastActiveIndex + 1]![m] === 1;
                const prefixExplained = tailExhausted[lastActiveIndex] === 1;
                let hasUnsettledSkippable = false;
                if (allExplained && !prefixExplained) {
                  for (let i = 0; i <= lastActiveIndex; i += 1) {
                    const entry = activePrefix[i]!;
                    if (!entry.settled && !entry.confirmedAbsent) {
                      for (let j = 0; j <= m; j += 1) {
                        if (fwd[i]![j] === 1 && bwd[i + 1]![j] === 1) {
                          hasUnsettledSkippable = true;
                          break;
                        }
                      }
                      if (hasUnsettledSkippable) break;
                    }
                  }
                }
                const sequenceOutstandingPrior = allExplained
                  ? prefixExplained || hasUnsettledSkippable
                    ? Math.max(1, activePriorCount - m)
                    : 0
                  : Math.max(0, activePriorCount - m);
                return {
                  startIndex: currentStartIndex,
                  committedPriorUserInputs: m,
                  sequenceOutstandingPrior,
                  resolvedRemainingExtraCompletion: undefined as number | undefined,
                  remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                };
              }
              if (effectiveChainExtraCompletion === 0 && chain.frozenAtReanchor !== true) {
                compactCleanSettledPrefix(
                  database,
                  chain,
                  effectiveAnchorStartIndex,
                  currentStartIndex,
                  localPriorEnd,
                );
              } else if (
                effectiveChainExtraCompletion > 0 &&
                localPriorEnd > 0 &&
                priorSlice.length + effectiveChainExtraCompletion <=
                  MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES
              ) {
                let lastActivePrior = -1;
                let activePriorCount = 0;
                for (let i = 0; i < priorSlice.length; i += 1) {
                  if (!priorSlice[i]!.confirmedAbsent) {
                    activePriorCount += 1;
                    lastActivePrior = i;
                  }
                }
                if (lastActivePrior >= 0) {
                  const { prepared, minByteLength } = prepareSequenceEntries(priorSlice);
                  const rowLimit = Math.max(
                    priorSlice.length + effectiveChainExtraCompletion + 16,
                    64,
                  );
                  const priorRows = loadAlignmentRows(
                    database,
                    effectiveAnchorStartIndex,
                    currentStartIndex,
                    rowLimit,
                    minByteLength,
                  );
                  if (priorRows.length < rowLimit) {
                    const shiftedPrior = resolveShiftedPrior(
                      priorSlice,
                      prepared,
                      priorRows,
                      lastActivePrior,
                      activePriorCount,
                      localPriorEnd,
                      chain.entries.length,
                      false,
                    );
                    if (shiftedPrior !== undefined) {
                      return shiftedPrior;
                    }
                  }
                }
              }
              if (chain.baseIndex > 0) {
                const compactedAnchorStartIndex = chain.anchorStartIndex ?? baseAnchorStartIndex;
                const compactedLocalPriorEnd = Math.max(
                  0,
                  Math.min(chain.entries.length, sequenceInput!.targetIndex - chain.baseIndex),
                );
                let activePriorCount = 0;
                for (let i = 0; i < compactedLocalPriorEnd; i += 1) {
                  if (!chain.entries[i]!.confirmedAbsent) activePriorCount += 1;
                }
                const row = database
                  .prepare(
                    "SELECT count(*) AS count FROM steps WHERE idx > ? AND idx <= ? AND step_type = ?",
                  )
                  .get(compactedAnchorStartIndex, currentStartIndex, USER_INPUT_STEP_TYPE);
                const committedSinceCompact = typeof row?.count === "number" ? row.count : 0;
                return {
                  startIndex: currentStartIndex,
                  committedPriorUserInputs: committedSinceCompact,
                  sequenceOutstandingPrior: Math.max(0, activePriorCount - committedSinceCompact),
                  resolvedRemainingExtraCompletion: undefined as number | undefined,
                  remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                };
              }
            }
            if (priorPromptCount + unanchoredPriorPromptCount + extraCompletionPromptCount === 0) {
              return {
                startIndex: currentStartIndex,
                committedPriorUserInputs: 0,
                sequenceOutstandingPrior: undefined as number | undefined,
                resolvedRemainingExtraCompletion: undefined as number | undefined,
                remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
              };
            }
            const row = database
              .prepare(
                "SELECT count(*) AS count FROM steps WHERE idx > ? AND idx <= ? AND step_type = ?",
              )
              .get(baseAnchorStartIndex, currentStartIndex, USER_INPUT_STEP_TYPE);
            const committedPriorUserInputs = typeof row?.count === "number" ? row.count : 0;
            return {
              startIndex: currentStartIndex,
              committedPriorUserInputs,
              sequenceOutstandingPrior: undefined as number | undefined,
              resolvedRemainingExtraCompletion: undefined as number | undefined,
              remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
            };
          }
          if (unanchoredPriorPromptTexts === undefined || currentStartIndex < 0) {
            return {
              startIndex: currentStartIndex,
              committedPriorUserInputs: 0,
              sequenceOutstandingPrior: undefined as number | undefined,
              resolvedRemainingExtraCompletion: undefined as number | undefined,
              remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
            };
          }
          const preparedUnanchoredNeedles = unanchoredPriorPromptTexts.map((raw) =>
            normalizeUnanchoredPromptNeedles(raw),
          );
          let unanchoredMinByteLength = Number.POSITIVE_INFINITY;
          for (const needles of preparedUnanchoredNeedles) {
            for (const needle of needles) {
              const byteLength = utf8Encoder.encode(needle).byteLength;
              if (byteLength > 0 && byteLength < unanchoredMinByteLength) {
                unanchoredMinByteLength = byteLength;
              }
            }
          }
          const recentRows = loadPreparedUnanchoredRows(
            database,
            currentStartIndex,
            unanchoredPriorPromptTexts.length,
            Number.isFinite(unanchoredMinByteLength) ? unanchoredMinByteLength : 1,
          );
          const matchesPreparedUnanchored = (
            row: PreparedUnanchoredRow | undefined,
            needles: ReadonlyArray<string>,
          ): boolean => {
            if (row?.candidates === undefined || needles.length === 0) return false;
            for (const needle of needles) {
              if (row.candidates.has(needle)) return true;
            }
            return false;
          };
          let matchedUnanchored = 0;
          const maxCandidate = Math.min(recentRows.length, preparedUnanchoredNeedles.length);
          for (let count = maxCandidate; count >= 1; count -= 1) {
            let allMatched = true;
            for (let i = 0; i < count; i += 1) {
              if (
                !matchesPreparedUnanchored(
                  recentRows[recentRows.length - count + i],
                  preparedUnanchoredNeedles[i]!,
                )
              ) {
                allMatched = false;
                break;
              }
            }
            if (allMatched) {
              matchedUnanchored = count;
              break;
            }
          }
          return {
            startIndex: currentStartIndex,
            committedPriorUserInputs: 0,
            sequenceOutstandingPrior: undefined as number | undefined,
            resolvedRemainingExtraCompletion: undefined as number | undefined,
            remainingUnanchoredPriorPromptCount: Math.max(
              0,
              unanchoredPriorPromptCount - matchedUnanchored,
            ),
          };
        }).pipe(
          Effect.map(
            (result) =>
              result ?? {
                startIndex: -1,
                committedPriorUserInputs: 0,
                sequenceOutstandingPrior: undefined as number | undefined,
                resolvedRemainingExtraCompletion: undefined as number | undefined,
                remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
              },
          ),
          Effect.orElseSucceed(() => undefined),
        );
  if (baselineRead === undefined) {
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return typedOnly;
  }
  const {
    startIndex,
    committedPriorUserInputs,
    sequenceOutstandingPrior,
    resolvedRemainingExtraCompletion,
    remainingUnanchoredPriorPromptCount,
  } = baselineRead;
  const matchedTurnBaseline = matchesBaseline(turnBaseline, startIndex);
  const matchedCountBaseline = matchesBaseline(countBaseline, startIndex);
  const hasCountAnchor = matchedCountBaseline || countFromSessionStart;
  const initialSequenceChain =
    hasCountAnchor && watchOptions?.promptSequence !== undefined
      ? watchOptions.promptSequence.chain
      : undefined;
  const explicitTargetEntry = watchOptions?.promptSequence?.targetEntry;
  const isPreAdmission = watchOptions?.promptSequence?.preAdmission === true;
  const initialSlotIndex =
    initialSequenceChain !== undefined
      ? watchOptions!.promptSequence!.targetIndex - initialSequenceChain.baseIndex
      : -1;
  const indexedTargetEntry =
    initialSequenceChain !== undefined && explicitTargetEntry === undefined && initialSlotIndex >= 0
      ? initialSequenceChain.entries[initialSlotIndex]
      : undefined;
  const indexedTargetConflicts =
    initialSequenceChain !== undefined &&
    explicitTargetEntry === undefined &&
    (initialSlotIndex < 0 ||
      (isPreAdmission && indexedTargetEntry !== undefined) ||
      entryConflictsWithUnattachedBaseline(indexedTargetEntry, startIndex));
  if (
    !indexedTargetConflicts &&
    initialSequenceChain !== undefined &&
    initialSequenceChain.anchorStartIndex === undefined
  ) {
    initialSequenceChain.anchorStartIndex = matchedCountBaseline ? countBaseline.startIndex : -1;
  }
  const effectiveChainExtraCompletionPromptCount =
    initialSequenceChain?.extraCompletionResolved === true ? 0 : extraCompletionPromptCount;
  const effectiveBaselineExtraCompletionPromptCount =
    initialSequenceChain?.extraCompletionResolved === true
      ? 0
      : (resolvedRemainingExtraCompletion ?? extraCompletionPromptCount);
  let rawOwnOffset = hasCountAnchor
    ? (sequenceOutstandingPrior ??
      priorPromptCount + unanchoredPriorPromptCount - committedPriorUserInputs)
    : remainingUnanchoredPriorPromptCount;
  // Without a trusted pre-dispatch log anchor, text matches can still collide with an identical
  // historical prompt, so keep completion ownership conservative while avoiding false 502 shifts.
  let rawCompletionOffset = hasCountAnchor
    ? sequenceOutstandingPrior !== undefined
      ? effectiveBaselineExtraCompletionPromptCount === 0
        ? sequenceOutstandingPrior
        : sequenceOutstandingPrior === 0
          ? Math.max(
              0,
              effectiveBaselineExtraCompletionPromptCount -
                Math.max(
                  0,
                  committedPriorUserInputs - priorPromptCount - unanchoredPriorPromptCount,
                ),
            )
          : Math.max(
              sequenceOutstandingPrior,
              priorPromptCount +
                unanchoredPriorPromptCount +
                effectiveBaselineExtraCompletionPromptCount -
                committedPriorUserInputs,
            )
      : priorPromptCount +
        unanchoredPriorPromptCount +
        effectiveBaselineExtraCompletionPromptCount -
        committedPriorUserInputs
    : unanchoredPriorPromptCount + effectiveBaselineExtraCompletionPromptCount;
  const ownUserInputOffset = Math.max(0, rawOwnOffset);
  const completionUserInputOffset = Math.max(0, rawCompletionOffset);
  const baseTurnStartIndex = matchedTurnBaseline ? turnBaseline.startIndex : startIndex;
  const turnStartIndex =
    matchedTurnBaseline &&
    turnStart !== undefined &&
    "minTurnStartIndex" in turnStart &&
    typeof turnStart.minTurnStartIndex === "number"
      ? Math.min(startIndex, Math.max(baseTurnStartIndex, turnStart.minTurnStartIndex))
      : baseTurnStartIndex;
  // Untraced: callers own the named outcome-operation spans.
  const lookupManagedLogAfter = Effect.fnUntraced(function* () {
    // The same file as before the prompt, or one this prompt created, still unlinked.
    const afterPath = NodePath.join(before.root, ...segments);
    const afterLookup = yield* Effect.tryPromise({
      try: async () => {
        const managed = await antigravityManagedPath(before.root, segments, "file");
        if (managed !== undefined) return { _tag: "managed" as const, file: managed };
        if (before.identity !== undefined) return { _tag: "unreadable" as const };
        const missing = await isMissingPath(afterPath);
        return missing ? { _tag: "absent" as const } : { _tag: "unreadable" as const };
      },
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => ({ _tag: "unreadable" as const })));
    const sameFile =
      afterLookup._tag === "managed" &&
      (before.identity === undefined ||
        (afterLookup.file.info.dev === before.identity.dev &&
          afterLookup.file.info.ino === before.identity.ino));
    return { afterLookup, sameFile } as const;
  });
  const resolveStopBeforeUpperBound = (
    afterLookup:
      | {
          readonly _tag: "managed";
          readonly file: { readonly info: { readonly dev: number; readonly ino: number } };
        }
      | { readonly _tag: "absent" }
      | { readonly _tag: "unreadable" },
    sameFile: boolean,
    stopBeforeUserInputAfter?: () => unknown,
  ) => {
    const rawUpperBound = stopBeforeUserInputAfter?.();
    const rawList: ReadonlyArray<unknown> = Array.isArray(rawUpperBound)
      ? rawUpperBound.filter((item) => item !== undefined && item !== null)
      : rawUpperBound !== undefined && rawUpperBound !== null
        ? [rawUpperBound]
        : [];
    if (rawList.length === 0) {
      return {
        upperBoundUnresolved: false,
        upperBoundBaselines: [] as ReadonlyArray<PromptBaseline | "unresolved" | "overflow">,
      } as const;
    }
    let firstResolved = true;
    const candidates: Array<PromptBaseline | "unresolved" | "overflow"> = [];
    for (let i = 0; i < rawList.length; i += 1) {
      const rawItem = rawList[i]!;
      if (
        typeof rawItem === "object" &&
        rawItem !== null &&
        "upperBoundOverflow" in rawItem &&
        rawItem.upperBoundOverflow === true
      ) {
        if (i === 0) firstResolved = false;
        candidates.push("overflow");
        continue;
      }
      const unwrapped =
        typeof rawItem === "function" &&
        "baseCheck" in rawItem &&
        typeof rawItem.baseCheck === "function"
          ? rawItem.baseCheck
          : rawItem;
      const candidateBaseline =
        unwrapped !== null && (typeof unwrapped === "object" || typeof unwrapped === "function")
          ? promptBaselines.get(unwrapped)
          : undefined;
      const candidateResolved =
        candidateBaseline !== undefined &&
        candidateBaseline.root === before.root &&
        candidateBaseline.sessionId === sessionId &&
        (candidateBaseline.identity === undefined ||
          (sameFile &&
            afterLookup._tag === "managed" &&
            afterLookup.file.info.dev === candidateBaseline.identity.dev &&
            afterLookup.file.info.ino === candidateBaseline.identity.ino));
      if (i === 0) firstResolved = candidateResolved;
      candidates.push(
        sameFile && afterLookup._tag === "managed" && candidateResolved
          ? candidateBaseline
          : "unresolved",
      );
    }
    return {
      upperBoundUnresolved: !firstResolved,
      upperBoundBaselines: sameFile && afterLookup._tag === "managed" ? candidates : [],
    } as const;
  };
  const initialTargetEntry =
    initialSequenceChain !== undefined
      ? (explicitTargetEntry ??
        (isPreAdmission || indexedTargetConflicts ? undefined : indexedTargetEntry))
      : undefined;
  if (explicitTargetEntry !== undefined) {
    explicitTargetEntry.minRowIndex = maxDefined(explicitTargetEntry.minRowIndex, startIndex);
    explicitTargetEntry.bound = true;
  }
  const allowChainCompaction = explicitTargetEntry !== undefined || !indexedTargetConflicts;
  const selfBaseline: PromptBaseline = {
    root: before.root,
    sessionId,
    identity: before.identity,
    startIndex,
    ownUserInputOffset,
    completionUserInputOffset,
    resolvedBeforeLaterPrompt: undefined,
    subsequentDispatchedCount: 0,
    promptSequence:
      initialSequenceChain !== undefined
        ? {
            chain: initialSequenceChain,
            targetEntry: initialTargetEntry,
            targetIndex: watchOptions!.promptSequence!.targetIndex,
            extraCompletionPromptCount: effectiveChainExtraCompletionPromptCount,
            preAdmission: isPreAdmission,
            allowChainCompaction,
          }
        : undefined,
  };
  const normalizedOffsetDelta = (userInputOffsetDelta?: number): number =>
    typeof userInputOffsetDelta === "number" &&
    Number.isInteger(userInputOffsetDelta) &&
    userInputOffsetDelta > 0
      ? userInputOffsetDelta
      : 0;
  // Untraced: callers own the named user-input-index operation spans.
  const readUserInputIndexAtDelta = Effect.fnUntraced(function* (
    offsetDelta: number,
    mode: "own" | "completion" | "errorExclusion",
    options?: {
      readonly stopBeforeUserInputAfter?: () => unknown;
      readonly requireUserInputUpperBound?: boolean;
      readonly targetSequenceEntry?: PromptSequenceEntry;
    },
  ) {
    const { afterLookup, sameFile } = yield* lookupManagedLogAfter();
    if (!sameFile || afterLookup._tag !== "managed") return undefined;
    const upperBound = resolveStopBeforeUpperBound(
      afterLookup,
      sameFile,
      options?.stopBeforeUserInputAfter,
    );
    if (upperBound.upperBoundUnresolved) return undefined;
    return yield* readSteps(afterLookup.file.path, (database) => {
      const selectAfter = (afterIndex: number, offset: number, exclusiveUpperIndex?: number) => {
        const row =
          exclusiveUpperIndex === undefined
            ? database
                .prepare(
                  "SELECT idx FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx ASC LIMIT 1 OFFSET ?",
                )
                .get(afterIndex, USER_INPUT_STEP_TYPE, offset)
            : database
                .prepare(
                  "SELECT idx FROM steps WHERE idx > ? AND idx < ? AND step_type = ? ORDER BY idx ASC LIMIT 1 OFFSET ?",
                )
                .get(afterIndex, exclusiveUpperIndex, USER_INPUT_STEP_TYPE, offset);
        return typeof row?.idx === "number" ? row.idx : undefined;
      };
      const upperBoundResolution = resolveUpperBoundUserInputIndex(
        database,
        selectAfter,
        upperBound.upperBoundBaselines,
      );
      if (
        options?.requireUserInputUpperBound === true &&
        (upperBoundResolution._tag === "unresolved" || upperBoundResolution._tag === "ambiguous")
      ) {
        return undefined;
      }
      if (
        upperBoundResolution._tag === "ambiguous" &&
        upperBoundResolution.earliestCandidateIndex === undefined
      ) {
        return undefined;
      }
      const maxExclusiveIndex =
        upperBoundResolution._tag === "found"
          ? upperBoundResolution.index
          : upperBoundResolution._tag === "ambiguous"
            ? upperBoundResolution.earliestCandidateIndex
            : undefined;
      const resolved = resolveBaselineUserInputIndex(database, selectAfter, selfBaseline, {
        offsetDelta,
        exclusiveUpperIndex: maxExclusiveIndex,
        targetSequenceEntry: options?.targetSequenceEntry,
      });
      return mode === "completion"
        ? resolved.completionIndex
        : mode === "errorExclusion"
          ? resolved.errorExclusionIndex
          : resolved.index;
    }).pipe(Effect.orElseSucceed(() => undefined));
  });
  const ownUserInputIndex = Effect.fn("AntigravityTurnOutcome.ownUserInputIndex")(function* (
    userInputOffsetDelta?: number,
    options?: {
      readonly stopBeforeUserInputAfter?: () => unknown;
      readonly requireUserInputUpperBound?: boolean;
      readonly targetSequenceEntry?: PromptSequenceEntry;
    },
  ) {
    return yield* readUserInputIndexAtDelta(
      normalizedOffsetDelta(userInputOffsetDelta),
      "own",
      options,
    );
  });
  const errorExclusionIndex = Effect.fn("AntigravityTurnOutcome.errorExclusionIndex")(function* (
    userInputOffsetDelta?: number,
    options?: {
      readonly stopBeforeUserInputAfter?: () => unknown;
      readonly requireUserInputUpperBound?: boolean;
      readonly targetSequenceEntry?: PromptSequenceEntry;
    },
  ) {
    return yield* readUserInputIndexAtDelta(
      normalizedOffsetDelta(userInputOffsetDelta),
      "errorExclusion",
      options,
    );
  });
  const hasUserInputSinceBaseline = Effect.fn("AntigravityTurnOutcome.hasUserInputSinceBaseline")(
    function* () {
      return (yield* readUserInputIndexAtDelta(0, "completion")) !== undefined;
    },
  );
  const noteSubsequentPrompt = () => {
    if (
      selfBaseline.resolvedBeforeLaterPrompt === undefined &&
      selfBaseline.completionUserInputOffset !== selfBaseline.ownUserInputOffset
    ) {
      selfBaseline.subsequentDispatchedCount += 1;
      let rolledBack = false;
      return () => {
        if (rolledBack) return;
        rolledBack = true;
        if (selfBaseline.subsequentDispatchedCount > 0) {
          selfBaseline.subsequentDispatchedCount -= 1;
        }
      };
    }
    return undefined;
  };
  const notePriorPromptRejected = () => {
    if (selfBaseline.resolvedBeforeLaterPrompt !== undefined) return;
    rawOwnOffset -= 1;
    rawCompletionOffset -= 1;
    selfBaseline.ownUserInputOffset = Math.max(0, rawOwnOffset);
    selfBaseline.completionUserInputOffset = Math.max(0, rawCompletionOffset);
  };
  const attachPromptSequence = (attach: {
    readonly chain: PromptSequenceChain;
    readonly targetEntry?: PromptSequenceEntry;
    readonly targetIndex: number;
    readonly extraCompletionPromptCount?: number;
    readonly anchorAtSelfBaseline?: boolean;
    readonly freezePriorChain?: PromptSequenceChain;
  }) => {
    if (attach.freezePriorChain !== undefined) {
      attach.freezePriorChain.frozenAtReanchor = true;
      attach.freezePriorChain.frozenAtStepIndex =
        attach.freezePriorChain.frozenAtStepIndex === undefined
          ? selfBaseline.startIndex
          : Math.min(attach.freezePriorChain.frozenAtStepIndex, selfBaseline.startIndex);
    }
    const resolvedAnchor =
      attach.anchorAtSelfBaseline === true
        ? selfBaseline.startIndex
        : hasCountAnchor
          ? matchedCountBaseline
            ? countBaseline.startIndex
            : -1
          : selfBaseline.startIndex;
    if (attach.chain.anchorStartIndex === undefined || attach.anchorAtSelfBaseline === true) {
      attach.chain.anchorStartIndex = resolvedAnchor;
    }
    if (attach.targetEntry !== undefined) {
      attach.targetEntry.minRowIndex = maxDefined(
        attach.targetEntry.minRowIndex,
        selfBaseline.startIndex,
      );
      attach.targetEntry.bound = true;
    }
    selfBaseline.promptSequence = {
      chain: attach.chain,
      targetEntry: attach.targetEntry,
      targetIndex: attach.targetIndex,
      extraCompletionPromptCount:
        attach.chain.extraCompletionResolved === true
          ? 0
          : (attach.extraCompletionPromptCount ??
            (attach.anchorAtSelfBaseline === true
              ? effectiveBaselineExtraCompletionPromptCount
              : effectiveChainExtraCompletionPromptCount)),
      preAdmission: false,
      allowChainCompaction: true,
    };
  };
  const check: PromptOutcomeCheck = Object.assign(
    Effect.fn("AntigravityTurnOutcome.check")(function* (
      result: EffectAcpSchema.PromptResponse,
      options?: {
        readonly retired?: boolean;
        readonly reportProgress?: boolean;
        readonly ignoreErrorAtOrBefore?: number;
        readonly ignoreTurnEvidenceAtOrBefore?: number;
        readonly stopBeforeUserInputAfter?: () => unknown;
        readonly requireUserInputUpperBound?: boolean;
        readonly requireUserInputBeforeComplete?: boolean;
        readonly boundErrorToOwnUserInput?: boolean;
        readonly boundTurnStartToOwnUserInput?: boolean;
        readonly userInputOffsetDelta?: number;
        readonly targetSequenceEntry?: PromptSequenceEntry;
        readonly onStepBound?: (stepIndex: number) => void;
        readonly onOwnUserInputIndex?: (stepIndex: number) => void;
        readonly onErrorExclusionIndex?: (stepIndex: number) => void;
      },
    ) {
      const { afterLookup, sameFile } = yield* lookupManagedLogAfter();
      const upperBound = resolveStopBeforeUpperBound(
        afterLookup,
        sameFile,
        options?.stopBeforeUserInputAfter,
      );
      const offsetDelta = normalizedOffsetDelta(options?.userInputOffsetDelta);
      const effectiveTurnStartBaseline = matchedTurnBaseline ? turnBaseline : selfBaseline;
      const readOutcome:
        | { readonly _tag: "ok"; readonly inspection: StepInspection | undefined }
        | { readonly _tag: "unreadable" } = upperBound.upperBoundUnresolved
        ? { _tag: "unreadable" as const }
        : sameFile && afterLookup._tag === "managed"
          ? yield* readSteps(
              afterLookup.file.path,
              inspectStepsAfter(
                selfBaseline,
                turnStartIndex,
                options?.ignoreErrorAtOrBefore,
                options?.ignoreTurnEvidenceAtOrBefore,
                upperBound.upperBoundBaselines,
                options?.requireUserInputUpperBound,
                options?.requireUserInputBeforeComplete,
                options?.boundErrorToOwnUserInput,
                options?.boundTurnStartToOwnUserInput,
                offsetDelta,
                effectiveTurnStartBaseline,
                options?.targetSequenceEntry,
              ),
            ).pipe(
              Effect.map((inspection) => ({ _tag: "ok" as const, inspection })),
              Effect.tapError(() =>
                Effect.logWarning("Could not read the Antigravity session log after the prompt."),
              ),
              Effect.orElseSucceed(() => ({ _tag: "unreadable" as const })),
            )
          : afterLookup._tag === "absent"
            ? { _tag: "ok" as const, inspection: undefined }
            : { _tag: "unreadable" as const };
      const inspection = readOutcome._tag === "ok" ? readOutcome.inspection : undefined;
      if (inspection !== undefined) {
        options?.onStepBound?.(inspection.newest.index);
        if (inspection.ownUserInputIndex !== undefined) {
          options?.onOwnUserInputIndex?.(inspection.ownUserInputIndex);
        }
        if (inspection.errorExclusionIndex !== undefined) {
          options?.onErrorExclusionIndex?.(inspection.errorExclusionIndex);
        }
      }
      // A retired prompt's check runs long after the error, so a relative delay has no anchor.
      const retired = options?.retired === true;
      const now = retired ? undefined : yield* DateTime.now;
      const failureStep =
        result.stopReason === "refusal" &&
        options?.boundErrorToOwnUserInput === true &&
        (inspection?.provenOwnUserInputIndex === undefined ||
          (inspection.selected !== undefined &&
            inspection.selected.index <= inspection.provenOwnUserInputIndex))
          ? undefined
          : inspection?.selected;
      const failure = turnFailure(result.stopReason, failureStep, now);
      // The reply finished while session/prompt never answered, or a caller asked whether
      // a newer planner response appeared after this check's baseline.
      const finished =
        readOutcome._tag === "ok" &&
        failure === undefined &&
        ((retired &&
          inspection !== undefined &&
          inspection.completionLowerBound !== undefined &&
          inspection.newest.type === PLANNER_RESPONSE_STEP_TYPE &&
          inspection.newest.status === DONE_STEP_STATUS &&
          inspection.newest.index > inspection.completionLowerBound) ||
          (options?.reportProgress === true && inspection?.hasPlannerResponseAfterBound === true));
      return finished
        ? ("completed" as const)
        : (failure ?? (readOutcome._tag === "unreadable" ? ("inconclusive" as const) : undefined));
    }),
    {
      hasUserInputSinceBaseline,
      ownUserInputIndex,
      errorExclusionIndex,
      notePriorPromptRejected,
      attachPromptSequence,
      ...(completionUserInputOffset !== ownUserInputOffset ? { noteSubsequentPrompt } : {}),
    },
  );
  Object.defineProperty(check, "upperBoundStatus", {
    enumerable: true,
    get: (): "confirmed_absent" | "definite" | "uncertain" => {
      if (selfBaseline.resolvedBeforeLaterPrompt !== undefined) return "definite";
      const sequence = selfBaseline.promptSequence;
      const entry = sequence?.targetEntry;
      if (entry === undefined) return "uncertain";
      if (entry.resolvedRowIndex !== undefined || entry.resolvedBounds?.index !== undefined) {
        return "definite";
      }
      if (entry.confirmedAbsent) {
        if (entry.resolvedAbsentSuccessor !== undefined) {
          return entry.resolvedAbsentSuccessor._tag === "found" ? "definite" : "uncertain";
        }
        const localIdx = sequence!.chain.entries.indexOf(entry);
        const afterStart =
          localIdx !== -1
            ? localIdx + 1
            : Math.max(0, sequence!.targetIndex + 1 - sequence!.chain.baseIndex);
        for (let i = afterStart; i < sequence!.chain.entries.length; i += 1) {
          const nextEntry = sequence!.chain.entries[i]!;
          if (nextEntry.confirmedAbsent) continue;
          if (
            nextEntry.resolvedRowIndex !== undefined ||
            nextEntry.resolvedBounds?.index !== undefined ||
            (nextEntry.settled && !nextEntry.maybeRejected)
          ) {
            return "definite";
          }
          return "uncertain";
        }
        return "confirmed_absent";
      }
      if (entry.settled && !entry.maybeRejected) return "definite";
      return "uncertain";
    },
  });
  if (hasCountAnchor) {
    Object.defineProperties(check, {
      outstandingPriorPromptCount: {
        enumerable: true,
        get: () => selfBaseline.ownUserInputOffset,
      },
      outstandingCompletionPromptCount: {
        enumerable: true,
        get: () => selfBaseline.completionUserInputOffset,
      },
    });
  } else if (unanchoredPriorPromptTexts !== undefined) {
    Object.defineProperty(check, "remainingUnanchoredPriorPromptCount", {
      enumerable: true,
      get: () => selfBaseline.ownUserInputOffset,
    });
  }
  promptBaselines.set(check, selfBaseline);
  return check;
});
