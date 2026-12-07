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
// Bounded payload size decoded in JS when reconciling unanchored prompts on double-locked resumed sessions.
const MAX_USER_INPUT_MATCH_BYTES = 16 * 1024 * 1024;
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

const matchesUserInputCandidate = (candidate: string, expected: string): boolean => {
  if (candidate === expected) return true;
  const wrapped = extractWrappedUserRequest(candidate);
  if (wrapped !== undefined && wrapped === expected) return true;
  const stripped = stripLeadingAppContextBlocks(candidate);
  return stripTrailingRuntimeInfo(stripped) === expected;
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

const matchesUnanchoredUserInputRow = (
  database: NodeSqlite.DatabaseSync,
  row: Record<string, unknown> | undefined,
  expectedRaw: string | ReadonlyArray<string>,
): boolean => {
  const expectedList = normalizeUnanchoredPromptNeedles(expectedRaw);
  if (expectedList.length === 0 || typeof row?.idx !== "number") return false;
  if (typeof row.payload === "string") {
    const candidate = row.payload.trim();
    return expectedList.some((expected) => matchesUserInputCandidate(candidate, expected));
  }
  const encodedExpected = expectedList.map((expected) => ({
    expected,
    bytes: utf8Encoder.encode(expected),
  }));
  if (row.payload instanceof Uint8Array) {
    const minByteLength = Math.min(...encodedExpected.map((entry) => entry.bytes.byteLength));
    const candidates = extractUserInputCandidateStrings(row.payload, minByteLength);
    return candidates.some((candidate) =>
      encodedExpected.some(({ expected }) => matchesUserInputCandidate(candidate, expected)),
    );
  }
  // Payloads exceeding MAX_USER_INPUT_MATCH_BYTES stay in SQLite; require complete equality
  // instead of matching edge substrings so oversized prompts never collide falsely.
  const size = typeof row.size === "number" ? row.size : 0;
  for (const { bytes } of encodedExpected) {
    if (size !== bytes.byteLength) continue;
    const exact = database
      .prepare(
        "SELECT (length(CAST(step_payload AS BLOB)) = ? AND CAST(step_payload AS BLOB) = ?) AS matched FROM steps WHERE idx = ?",
      )
      .get(bytes.byteLength, bytes, row.idx);
    if (exact?.matched === 1) return true;
  }
  return false;
};

const MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES = 128;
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
): ReadonlyArray<AlignmentRow> => {
  const metaRows =
    maxInclusiveIndex === undefined
      ? database
          .prepare(
            "SELECT idx, CASE typeof(step_payload) WHEN 'blob' THEN length(step_payload) ELSE length(CAST(step_payload AS BLOB)) END AS size FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx ASC LIMIT ?",
          )
          .all(anchorStartIndex, USER_INPUT_STEP_TYPE, rowLimit)
      : database
          .prepare(
            "SELECT idx, CASE typeof(step_payload) WHEN 'blob' THEN length(step_payload) ELSE length(CAST(step_payload AS BLOB)) END AS size FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? ORDER BY idx ASC LIMIT ?",
          )
          .all(anchorStartIndex, maxInclusiveIndex, USER_INPUT_STEP_TYPE, rowLimit);
  if (metaRows.length === 0) return [];
  const selectPayload = database.prepare("SELECT step_payload AS payload FROM steps WHERE idx = ?");
  let decodedBytes = 0;
  const rows: Array<AlignmentRow> = [];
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
      rows.push({ idx: meta.idx, size, candidates, overBudget: false });
    } else {
      rows.push({ idx: meta.idx, size, candidates: undefined, overBudget: true });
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
): Array<Uint8Array> => {
  const n = seq.length;
  const bwd: Array<Uint8Array> = Array.from(
    { length: n + 1 },
    () => new Uint8Array(effectiveM + 1),
  );
  for (let i = 0; i <= n; i += 1) {
    bwd[i]![effectiveM] = 1;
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

const compactAlignedSequenceChain = (
  chain: PromptSequenceChain,
  rows: ReadonlyArray<AlignmentRow>,
  effectiveM: number,
  canMatch: ReadonlyArray<Uint8Array>,
  fwd: ReadonlyArray<Uint8Array>,
  bwd: ReadonlyArray<Uint8Array>,
): void => {
  const entryCount = chain.entries.length;
  if (entryCount <= 1 || effectiveM === 0) return;
  const resolvedJ: Array<number | undefined> = [];
  let compactPrefixLength = 0;
  let compactAnchorRowIndex: number | undefined = undefined;
  for (let i = 0; i < entryCount - 1; i += 1) {
    const entry = chain.entries[i]!;
    if (!entry.settled && !entry.confirmedAbsent) break;
    let canBeUnmatched = fwd[i]![effectiveM] === 1;
    if (!canBeUnmatched && canSkipSequenceEntry(entry)) {
      for (let j = 0; j < effectiveM; j += 1) {
        if (fwd[i]![j] === 1 && bwd[i + 1]![j] === 1) {
          canBeUnmatched = true;
          break;
        }
      }
    }
    let minJ = -1;
    let maxJ = -1;
    for (let j = 0; j < effectiveM; j += 1) {
      if (fwd[i]![j] === 1 && canMatch[i]![j] === 1 && bwd[i + 1]![j + 1] === 1) {
        if (minJ === -1) minJ = j;
        maxJ = j;
      }
    }
    if (!canBeUnmatched && minJ !== -1 && minJ === maxJ) {
      resolvedJ.push(minJ);
      compactPrefixLength = i + 1;
      compactAnchorRowIndex = rows[minJ]!.idx;
    } else if (minJ === -1 && fwd[i]![effectiveM] === 0) {
      // Entry matched zero rows in every valid alignment and is strictly before committed rows.
      resolvedJ.push(undefined);
    } else {
      break;
    }
  }
  if (compactPrefixLength === 0 || compactAnchorRowIndex === undefined) return;
  for (let i = 0; i < compactPrefixLength; i += 1) {
    const entry = chain.entries[i]!;
    const matchedJ = resolvedJ[i];
    if (matchedJ !== undefined) {
      entry.resolvedRowIndex = rows[matchedJ]!.idx;
      entry.maybeRejected = false;
    } else {
      entry.confirmedAbsent = true;
      entry.maybeRejected = false;
    }
  }
  chain.anchorStartIndex = compactAnchorRowIndex;
  chain.baseIndex += compactPrefixLength;
  chain.entries.splice(0, compactPrefixLength);
};

const compactCleanSettledPrefix = (
  database: NodeSqlite.DatabaseSync,
  chain: PromptSequenceChain,
  anchorStartIndex: number,
): void => {
  if (chain.entries.length < CLEAN_PREFIX_COMPACT_THRESHOLD) return;
  let prefixLength = 0;
  let activeCount = 0;
  while (prefixLength < chain.entries.length - 1) {
    const entry = chain.entries[prefixLength]!;
    if (!entry.settled || entry.maybeRejected) break;
    if (!entry.confirmedAbsent) activeCount += 1;
    prefixLength += 1;
  }
  if (prefixLength === 0 || activeCount === 0) return;
  const rows = database
    .prepare("SELECT idx FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx ASC LIMIT ?")
    .all(anchorStartIndex, USER_INPUT_STEP_TYPE, activeCount);
  if (rows.length === 0) return;
  let matchedRows = 0;
  let compactCount = 0;
  let lastMatchedIdx: number | undefined = undefined;
  for (let i = 0; i < prefixLength; i += 1) {
    const entry = chain.entries[i]!;
    if (entry.confirmedAbsent) {
      if (lastMatchedIdx !== undefined) compactCount = i + 1;
      continue;
    }
    if (matchedRows >= rows.length) break;
    const rowIdx = rows[matchedRows]?.idx;
    if (typeof rowIdx !== "number") break;
    entry.resolvedRowIndex = rowIdx;
    lastMatchedIdx = rowIdx;
    matchedRows += 1;
    compactCount = i + 1;
  }
  if (compactCount === 0 || lastMatchedIdx === undefined) return;
  chain.anchorStartIndex = lastMatchedIdx;
  chain.baseIndex += compactCount;
  chain.entries.splice(0, compactCount);
};

const alignPromptSequenceTarget = (
  seq: ReadonlyArray<PromptSequenceEntry>,
  prepared: ReadonlyArray<PreparedSequenceEntry>,
  rows: ReadonlyArray<AlignmentRow>,
  targetIndex: number,
  minTargetRowIndex: number,
  allowTrailingExtraRows: boolean,
):
  | {
      readonly matched: true;
      readonly minIndex: number | undefined;
      readonly maxIndex: number | undefined;
      readonly errorExclusionIndex: number | undefined;
      readonly effectiveM: number;
      readonly canMatch: ReadonlyArray<Uint8Array>;
      readonly fwd: ReadonlyArray<Uint8Array>;
      readonly bwd: ReadonlyArray<Uint8Array>;
    }
  | { readonly matched: false } => {
  const n = seq.length;
  const m = rows.length;
  const canMatch: Array<Uint8Array> = Array.from({ length: n }, (_, i) => {
    const matchRow = new Uint8Array(m);
    const prep = prepared[i]!;
    for (let j = 0; j < m; j += 1) {
      const row = rows[j]!;
      if (i >= targetIndex && row.idx <= minTargetRowIndex) continue;
      if (canMatchPreparedSequenceEntry(prep, row)) {
        matchRow[j] = 1;
      }
    }
    return matchRow;
  });
  const fwd = buildSequenceForwardDp(seq, m, canMatch);
  let effectiveM = m;
  let bwd = buildSequenceBackwardDp(seq, effectiveM, canMatch);
  if (bwd[0]![0] === 0) {
    if (!allowTrailingExtraRows) {
      return { matched: false };
    }
    let prefixM = -1;
    for (let candidate = m - 1; candidate >= 0; candidate -= 1) {
      if (fwd[n]![candidate] === 1) {
        prefixM = candidate;
        break;
      }
    }
    if (prefixM === -1) {
      return { matched: false };
    }
    effectiveM = prefixM;
    bwd = buildSequenceBackwardDp(seq, effectiveM, canMatch);
  }
  const canBeTailUnmatched = fwd[targetIndex]![effectiveM] === 1;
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
    canMatch,
    fwd,
    bwd,
  };
};

const chainNeedsSequenceAlignment = (chain: PromptSequenceChain, localTarget: number): boolean => {
  if (chain.entries.length === 0 || chain.entries.length > MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES) {
    return false;
  }
  for (let i = 0; i < chain.entries.length; i += 1) {
    const entry = chain.entries[i]!;
    if (entry.maybeRejected || (!entry.settled && !entry.confirmedAbsent && i < localTarget)) {
      return true;
    }
  }
  return false;
};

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
):
  | {
      readonly index: number | undefined;
      readonly completionIndex: number | undefined;
      readonly errorExclusionIndex: number | undefined;
    }
  | undefined => {
  const { chain } = sequence;
  const anchorStartIndex = chain.anchorStartIndex ?? baseline.startIndex;
  const filterUpper = (idx: number | undefined): number | undefined =>
    idx !== undefined && (exclusiveUpper === undefined || idx < exclusiveUpper) ? idx : undefined;
  const activeTargetEntry = targetSequenceEntry ?? (delta === 0 ? sequence.targetEntry : undefined);
  if (activeTargetEntry !== undefined) {
    if (activeTargetEntry.confirmedAbsent) {
      return { index: undefined, completionIndex: undefined, errorExclusionIndex: undefined };
    }
    if (activeTargetEntry.resolvedRowIndex !== undefined) {
      const pinned = filterUpper(activeTargetEntry.resolvedRowIndex);
      return { index: pinned, completionIndex: pinned, errorExclusionIndex: pinned };
    }
  }
  let effectiveTarget: number;
  if (activeTargetEntry !== undefined) {
    effectiveTarget = chain.entries.indexOf(activeTargetEntry);
    if (effectiveTarget === -1) return undefined;
  } else {
    const rawBaseLocal = sequence.targetIndex - chain.baseIndex;
    if (rawBaseLocal < 0) {
      if (delta === 0) {
        const pinned = filterUpper(sequence.targetEntry?.resolvedRowIndex);
        return pinned === undefined
          ? undefined
          : { index: pinned, completionIndex: pinned, errorExclusionIndex: pinned };
      }
      if (sequence.targetEntry?.resolvedRowIndex !== undefined) {
        const shifted = selectAfter(
          sequence.targetEntry.resolvedRowIndex,
          delta - 1,
          exclusiveUpper,
        );
        return { index: shifted, completionIndex: shifted, errorExclusionIndex: shifted };
      }
      return undefined;
    }
    const baseLocal = rawBaseLocal;
    effectiveTarget = baseLocal;
    if (delta > 0) {
      let remaining = delta;
      let cursor = baseLocal + 1;
      while (cursor < chain.entries.length && remaining > 0) {
        if (!chain.entries[cursor]!.confirmedAbsent) {
          remaining -= 1;
          if (remaining === 0) {
            effectiveTarget = cursor;
            break;
          }
        }
        cursor += 1;
      }
      if (remaining > 0) {
        effectiveTarget = chain.entries.length + remaining - 1;
      }
    }
  }
  if (!chainNeedsSequenceAlignment(chain, effectiveTarget)) {
    if (sequence.extraCompletionPromptCount === 0 && chain.frozenAtReanchor !== true) {
      compactCleanSettledPrefix(database, chain, anchorStartIndex);
      if (activeTargetEntry?.resolvedRowIndex !== undefined) {
        const pinned = filterUpper(activeTargetEntry.resolvedRowIndex);
        return { index: pinned, completionIndex: pinned, errorExclusionIndex: pinned };
      }
    }
    if (chain.baseIndex === 0) {
      return undefined;
    }
    const postCompactAnchor = chain.anchorStartIndex ?? anchorStartIndex;
    let postCompactTarget: number;
    if (activeTargetEntry !== undefined) {
      postCompactTarget = chain.entries.indexOf(activeTargetEntry);
    } else {
      const postCompactBase = sequence.targetIndex - chain.baseIndex;
      if (postCompactBase < 0) {
        if (delta === 0) {
          const pinned = filterUpper(sequence.targetEntry?.resolvedRowIndex);
          return pinned === undefined
            ? undefined
            : { index: pinned, completionIndex: pinned, errorExclusionIndex: pinned };
        }
        if (sequence.targetEntry?.resolvedRowIndex !== undefined) {
          const shifted = selectAfter(
            sequence.targetEntry.resolvedRowIndex,
            delta - 1,
            exclusiveUpper,
          );
          return { index: shifted, completionIndex: shifted, errorExclusionIndex: shifted };
        }
        return undefined;
      }
      postCompactTarget = postCompactBase + delta;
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
    if (sequence.extraCompletionPromptCount === 0) {
      return { index: baseIdx, completionIndex: baseIdx, errorExclusionIndex: baseIdx };
    }
    const compOffset = activeOffset + sequence.extraCompletionPromptCount;
    const subsequentCount = Math.max(
      0,
      baseline.subsequentDispatchedCount - delta,
      minSubsequentCount,
    );
    const hasProof =
      subsequentCount === 0
        ? true
        : selectAfter(postCompactAnchor, compOffset + subsequentCount) !== undefined;
    const compIdx = hasProof
      ? selectAfter(postCompactAnchor, compOffset, exclusiveUpper)
      : undefined;
    return {
      index: compIdx ?? baseIdx,
      completionIndex: compIdx,
      errorExclusionIndex: compIdx ?? baseIdx,
    };
  }
  const paddedLength = Math.max(chain.entries.length, effectiveTarget + 1);
  if (paddedLength + sequence.extraCompletionPromptCount > MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES) {
    return undefined;
  }
  const seq: Array<PromptSequenceEntry> = [...chain.entries];
  while (seq.length < paddedLength) {
    seq.push(WILDCARD_SEQUENCE_ENTRY);
  }
  const { prepared, minByteLength } = prepareSequenceEntries(seq);
  const rowLimit = Math.max(paddedLength + sequence.extraCompletionPromptCount + 16, 64);
  const rows = loadAlignmentRows(database, anchorStartIndex, undefined, rowLimit, minByteLength);
  const baseAligned = alignPromptSequenceTarget(
    seq,
    prepared,
    rows,
    effectiveTarget,
    baseline.startIndex,
    chain.frozenAtReanchor === true,
  );
  if (!baseAligned.matched) return undefined;
  if (
    sequence.extraCompletionPromptCount === 0 &&
    chain.frozenAtReanchor !== true &&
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
  const baseIndex = filterUpper(baseAligned.minIndex);
  const baseCompletionIndex = filterUpper(baseAligned.maxIndex);
  const baseErrorExclusionIndex = filterUpper(baseAligned.errorExclusionIndex);
  if (sequence.extraCompletionPromptCount === 0) {
    return {
      index: baseIndex,
      completionIndex: baseCompletionIndex,
      errorExclusionIndex: baseErrorExclusionIndex,
    };
  }
  const leadingWildcards = Array.from(
    { length: sequence.extraCompletionPromptCount },
    () => WILDCARD_SEQUENCE_ENTRY,
  );
  const compSeq: Array<PromptSequenceEntry> = [...leadingWildcards, ...seq];
  const compPrepared: Array<PreparedSequenceEntry> = [
    ...leadingWildcards.map((entry) => ({
      entry,
      confirmedAbsent: false,
      isWildcard: true,
      needles: [] as const,
    })),
    ...prepared,
  ];
  const compAligned = alignPromptSequenceTarget(
    compSeq,
    compPrepared,
    rows,
    effectiveTarget + sequence.extraCompletionPromptCount,
    baseline.startIndex,
    chain.frozenAtReanchor === true,
  );
  if (!compAligned.matched) return undefined;
  const subsequentCount = Math.max(
    0,
    baseline.subsequentDispatchedCount - delta,
    minSubsequentCount,
  );
  const hasProof =
    subsequentCount === 0
      ? true
      : compAligned.maxIndex !== undefined &&
        selectAfter(compAligned.maxIndex, subsequentCount - 1) !== undefined;
  const completionIndex = hasProof ? filterUpper(compAligned.maxIndex) : undefined;
  return {
    index: completionIndex ?? baseIndex,
    completionIndex,
    errorExclusionIndex: completionIndex ?? baseErrorExclusionIndex,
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
  readonly completionIndex: number | undefined;
  readonly errorExclusionIndex: number | undefined;
} => {
  const delta = resolveOptions?.offsetDelta ?? 0;
  const exclusiveUpper = resolveOptions?.exclusiveUpperIndex;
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
  if (baseline.resolvedBeforeLaterPrompt !== undefined) {
    const pinned =
      delta === 0
        ? exclusiveUpper === undefined || baseline.resolvedBeforeLaterPrompt < exclusiveUpper
          ? baseline.resolvedBeforeLaterPrompt
          : undefined
        : selectAfter(baseline.resolvedBeforeLaterPrompt, delta - 1, exclusiveUpper);
    return { index: pinned, completionIndex: pinned, errorExclusionIndex: pinned };
  }
  const ownOffset = baseline.ownUserInputOffset + delta;
  const completionOffset = baseline.completionUserInputOffset + delta;
  const baseIndex = selectAfter(baseline.startIndex, ownOffset, exclusiveUpper);
  if (completionOffset === ownOffset) {
    return { index: baseIndex, completionIndex: baseIndex, errorExclusionIndex: baseIndex };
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
  const completionIndex = hasProof
    ? selectAfter(baseline.startIndex, completionOffset, exclusiveUpper)
    : undefined;
  if (delta === 0 && completionIndex !== undefined) {
    baseline.resolvedBeforeLaterPrompt = completionIndex;
  }
  return {
    index: completionIndex ?? baseIndex,
    completionIndex,
    errorExclusionIndex: completionIndex ?? baseIndex,
  };
};

// The final step is the current prompt's own; whether the model answered spans the whole turn.
const inspectStepsAfter =
  (
    selfBaseline: PromptBaseline,
    turnStartIndex: number,
    ignoreErrorAtOrBefore?: number,
    ignoreTurnEvidenceAtOrBefore?: number,
    upperBoundBaseline?: PromptBaseline,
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
    const maxExclusiveIndex =
      upperBoundBaseline === undefined
        ? undefined
        : resolveBaselineUserInputIndex(database, selectUserInputAfter, upperBoundBaseline).index;
    if (requireUserInputUpperBound === true && maxExclusiveIndex === undefined) {
      return undefined;
    }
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
      : { index: undefined, completionIndex: undefined, errorExclusionIndex: undefined };
    const ownUserInputIndex = ownResolved.index;
    const completionUserInputIndex = ownResolved.completionIndex;
    const errorExclusionIndex = ownResolved.errorExclusionIndex;
    const isSamePromptAsTurnStart = turnStartBaseline === selfBaseline && offsetDelta === 0;
    const turnStartOwnUserInputIndex =
      boundTurnStartToOwnUserInput !== true
        ? undefined
        : isSamePromptAsTurnStart
          ? ownUserInputIndex
          : resolveBaselineUserInputIndex(database, selectUserInputAfter, turnStartBaseline, {
              minSubsequentCount: Math.max(1, offsetDelta),
              exclusiveUpperIndex: maxExclusiveIndex,
            }).index;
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
  readonly hasUserInputSinceBaseline?: () => Effect.Effect<boolean>;
  readonly ownUserInputIndex?: (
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
  }) => void;
};

interface PromptSequenceEntry {
  readonly needle: string | ReadonlyArray<string>;
  settled: boolean;
  maybeRejected: boolean;
  confirmedAbsent: boolean;
  resolvedRowIndex?: number | undefined;
}

interface PromptSequenceChain {
  anchorStartIndex: number | undefined;
  baseIndex: number;
  readonly entries: Array<PromptSequenceEntry>;
  frozenAtReanchor?: boolean | undefined;
}

interface PromptSequenceContext {
  readonly chain: PromptSequenceChain;
  readonly targetEntry: PromptSequenceEntry | undefined;
  readonly targetIndex: number;
  readonly extraCompletionPromptCount: number;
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
      readonly targetIndex: number;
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
          remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
        }
      : yield* readSteps(NodePath.join(before.root, ...segments), (database) => {
          const currentStartIndex = lastStepIndex(database) ?? -1;
          const frozenBaselines = new Set<PromptBaseline>();
          const freezeResolvedBeforeDispatch = (baseline: PromptBaseline | undefined) => {
            if (
              !matchesBaseline(baseline, currentStartIndex) ||
              frozenBaselines.has(baseline) ||
              baseline.resolvedBeforeLaterPrompt !== undefined ||
              baseline.completionUserInputOffset === baseline.ownUserInputOffset ||
              (baseline.promptSequence !== undefined &&
                (baseline.promptSequence.chain.baseIndex > 0 ||
                  baseline.promptSequence.chain.entries.some(
                    (entry) => entry.maybeRejected || (!entry.settled && !entry.confirmedAbsent),
                  )))
            ) {
              return;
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
          const matchedCountAnchor = matchesBaseline(countBaseline, currentStartIndex);
          if (matchedCountAnchor || countFromSessionStart) {
            const baseAnchorStartIndex = matchedCountAnchor ? countBaseline.startIndex : -1;
            const sequenceInput = watchOptions?.promptSequence;
            const chain = sequenceInput?.chain;
            if (chain !== undefined) {
              if (chain.anchorStartIndex === undefined) {
                chain.anchorStartIndex = baseAnchorStartIndex;
              }
              const effectiveAnchorStartIndex = chain.anchorStartIndex;
              const localPriorEnd = Math.max(
                0,
                Math.min(chain.entries.length, sequenceInput!.targetIndex - chain.baseIndex),
              );
              const priorSlice = chain.entries.slice(0, localPriorEnd);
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
                    remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                  };
                }
                const activePrefix = priorSlice.slice(0, lastActiveIndex + 1);
                const { prepared, minByteLength } = prepareSequenceEntries(activePrefix);
                const rowLimit = Math.max(priorSlice.length + extraCompletionPromptCount + 16, 64);
                const priorRows = loadAlignmentRows(
                  database,
                  effectiveAnchorStartIndex,
                  currentStartIndex,
                  rowLimit,
                  minByteLength,
                );
                const m = priorRows.length;
                const canMatch = prepared.map((prep) => {
                  const matchRow = new Uint8Array(m);
                  for (let j = 0; j < m; j += 1) {
                    if (canMatchPreparedSequenceEntry(prep, priorRows[j]!)) {
                      matchRow[j] = 1;
                    }
                  }
                  return matchRow;
                });
                const fwd = buildSequenceForwardDp(activePrefix, m, canMatch);
                const bwd = buildSequenceBackwardDp(activePrefix, m, canMatch);
                if (
                  extraCompletionPromptCount === 0 &&
                  chain.frozenAtReanchor !== true &&
                  bwd[0]![0] === 1 &&
                  localPriorEnd === chain.entries.length &&
                  activePrefix.length === chain.entries.length
                ) {
                  compactAlignedSequenceChain(chain, priorRows, m, canMatch, fwd, bwd);
                }
                const allExplained = fwd[lastActiveIndex + 1]![m] === 1;
                const prefixExplained = fwd[lastActiveIndex]![m] === 1;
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
                  remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                };
              }
              if (chain.baseIndex > 0) {
                let activePriorCount = 0;
                for (const entry of priorSlice) {
                  if (!entry.confirmedAbsent) activePriorCount += 1;
                }
                const row = database
                  .prepare(
                    "SELECT count(*) AS count FROM steps WHERE idx > ? AND idx <= ? AND step_type = ?",
                  )
                  .get(effectiveAnchorStartIndex, currentStartIndex, USER_INPUT_STEP_TYPE);
                const committedSinceCompact = typeof row?.count === "number" ? row.count : 0;
                return {
                  startIndex: currentStartIndex,
                  committedPriorUserInputs: committedSinceCompact,
                  sequenceOutstandingPrior: Math.max(0, activePriorCount - committedSinceCompact),
                  remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
                };
              }
            }
            if (priorPromptCount + unanchoredPriorPromptCount + extraCompletionPromptCount === 0) {
              return {
                startIndex: currentStartIndex,
                committedPriorUserInputs: 0,
                sequenceOutstandingPrior: undefined as number | undefined,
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
              remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
            };
          }
          if (unanchoredPriorPromptTexts === undefined || currentStartIndex < 0) {
            return {
              startIndex: currentStartIndex,
              committedPriorUserInputs: 0,
              sequenceOutstandingPrior: undefined as number | undefined,
              remainingUnanchoredPriorPromptCount: unanchoredPriorPromptCount,
            };
          }
          const recentRows = database
            .prepare(
              `SELECT idx, length(CAST(step_payload AS BLOB)) AS size,
                 CASE WHEN length(CAST(step_payload AS BLOB)) <= ? THEN step_payload END AS payload
               FROM steps WHERE idx <= ? AND step_type = ? ORDER BY idx DESC LIMIT ?`,
            )
            .all(
              MAX_USER_INPUT_MATCH_BYTES,
              currentStartIndex,
              USER_INPUT_STEP_TYPE,
              unanchoredPriorPromptTexts.length,
            )
            .reverse();
          let matchedUnanchored = 0;
          const maxCandidate = Math.min(recentRows.length, unanchoredPriorPromptTexts.length);
          for (let count = maxCandidate; count >= 1; count -= 1) {
            let allMatched = true;
            for (let i = 0; i < count; i += 1) {
              if (
                !matchesUnanchoredUserInputRow(
                  database,
                  recentRows[recentRows.length - count + i],
                  unanchoredPriorPromptTexts[i]!,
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
    remainingUnanchoredPriorPromptCount,
  } = baselineRead;
  const matchedTurnBaseline = matchesBaseline(turnBaseline, startIndex);
  const matchedCountBaseline = matchesBaseline(countBaseline, startIndex);
  const hasCountAnchor = matchedCountBaseline || countFromSessionStart;
  let rawOwnOffset = hasCountAnchor
    ? (sequenceOutstandingPrior ??
      priorPromptCount + unanchoredPriorPromptCount - committedPriorUserInputs)
    : remainingUnanchoredPriorPromptCount;
  // Without a trusted pre-dispatch log anchor, text matches can still collide with an identical
  // historical prompt, so keep completion ownership conservative while avoiding false 502 shifts.
  let rawCompletionOffset = hasCountAnchor
    ? sequenceOutstandingPrior !== undefined
      ? sequenceOutstandingPrior === 0
        ? Math.max(
            0,
            extraCompletionPromptCount -
              Math.max(0, committedPriorUserInputs - priorPromptCount - unanchoredPriorPromptCount),
          )
        : Math.max(
            sequenceOutstandingPrior,
            priorPromptCount +
              unanchoredPriorPromptCount +
              extraCompletionPromptCount -
              committedPriorUserInputs,
          )
      : priorPromptCount +
        unanchoredPriorPromptCount +
        extraCompletionPromptCount -
        committedPriorUserInputs
    : unanchoredPriorPromptCount + extraCompletionPromptCount;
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
    const upperBoundRequested = rawUpperBound !== undefined && rawUpperBound !== null;
    const unwrappedUpperBound =
      typeof rawUpperBound === "function" &&
      "baseCheck" in rawUpperBound &&
      typeof rawUpperBound.baseCheck === "function"
        ? rawUpperBound.baseCheck
        : rawUpperBound;
    const upperBoundBaseline =
      unwrappedUpperBound !== null &&
      (typeof unwrappedUpperBound === "object" || typeof unwrappedUpperBound === "function")
        ? promptBaselines.get(unwrappedUpperBound)
        : undefined;
    const upperBoundResolved =
      upperBoundBaseline !== undefined &&
      upperBoundBaseline.root === before.root &&
      upperBoundBaseline.sessionId === sessionId &&
      (upperBoundBaseline.identity === undefined ||
        (sameFile &&
          afterLookup._tag === "managed" &&
          afterLookup.file.info.dev === upperBoundBaseline.identity.dev &&
          afterLookup.file.info.ino === upperBoundBaseline.identity.ino));
    return {
      upperBoundUnresolved: upperBoundRequested && !upperBoundResolved,
      upperBoundBaseline:
        sameFile && afterLookup._tag === "managed" && upperBoundResolved
          ? upperBoundBaseline
          : undefined,
    } as const;
  };
  const initialSequenceChain =
    hasCountAnchor && watchOptions?.promptSequence !== undefined
      ? watchOptions.promptSequence.chain
      : undefined;
  if (initialSequenceChain !== undefined && initialSequenceChain.anchorStartIndex === undefined) {
    initialSequenceChain.anchorStartIndex = matchedCountBaseline ? countBaseline.startIndex : -1;
  }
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
            targetEntry:
              initialSequenceChain.entries[
                watchOptions!.promptSequence!.targetIndex - initialSequenceChain.baseIndex
              ],
            targetIndex: watchOptions!.promptSequence!.targetIndex,
            extraCompletionPromptCount,
          }
        : undefined,
  };
  const normalizedOffsetDelta = (userInputOffsetDelta?: number): number =>
    typeof userInputOffsetDelta === "number" &&
    Number.isInteger(userInputOffsetDelta) &&
    userInputOffsetDelta > 0
      ? userInputOffsetDelta
      : 0;
  const readUserInputIndexAtDelta = Effect.fnUntraced(function* (
    offsetDelta: number,
    requireCompletionOnly: boolean,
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
      const maxExclusiveIndex =
        upperBound.upperBoundBaseline === undefined
          ? undefined
          : resolveBaselineUserInputIndex(database, selectAfter, upperBound.upperBoundBaseline)
              .index;
      if (options?.requireUserInputUpperBound === true && maxExclusiveIndex === undefined) {
        return undefined;
      }
      const resolved = resolveBaselineUserInputIndex(database, selectAfter, selfBaseline, {
        offsetDelta,
        exclusiveUpperIndex: maxExclusiveIndex,
        targetSequenceEntry: options?.targetSequenceEntry,
      });
      return requireCompletionOnly ? resolved.completionIndex : resolved.index;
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
      false,
      options,
    );
  });
  const hasUserInputSinceBaseline = Effect.fn("AntigravityTurnOutcome.hasUserInputSinceBaseline")(
    function* () {
      return (yield* readUserInputIndexAtDelta(0, true)) !== undefined;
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
  }) => {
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
    selfBaseline.promptSequence = {
      chain: attach.chain,
      targetEntry: attach.targetEntry,
      targetIndex: attach.targetIndex,
      extraCompletionPromptCount: attach.extraCompletionPromptCount ?? extraCompletionPromptCount,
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
                upperBound.upperBoundBaseline,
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
        inspection?.ownUserInputIndex === undefined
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
      notePriorPromptRejected,
      attachPromptSequence,
      ...(completionUserInputOffset !== ownUserInputOffset ? { noteSubsequentPrompt } : {}),
    },
  );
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
