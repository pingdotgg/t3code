import * as Schema from "effect/Schema";
import { NonBlankString, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const DEFAULT_TERMINAL_ID = "term-1";
export const DEFAULT_MAX_TERMINAL_BUFFER_BYTES = 512 * 1024;

const historyEncoder = new TextEncoder();
// A BOM at a retained chunk boundary is terminal data, not an encoding marker.
const historyDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

// libghostty-vt's parser states, merged where the same input takes them back to ground.
export const TERMINAL_SEQUENCE_GROUND = 0;
const SEQUENCE_ESCAPE = 1;
const SEQUENCE_ESCAPE_INTERMEDIATE = 2;
const SEQUENCE_CSI = 3;
const SEQUENCE_DCS = 4;
const SEQUENCE_SOS_PM_APC = 5;
const SEQUENCE_OSC = 6;

// Bits above the low three hold a high surrogate until its other half arrives.
function nextTerminalSequenceState(
  state: number,
  unit: number,
  onC1ReturnToGround?: (byte: number, remainingBytes: number) => void,
): number {
  if (unit === 0x1b) return SEQUENCE_ESCAPE;
  if (state === TERMINAL_SEQUENCE_GROUND || unit === 0x18 || unit === 0x1a) {
    return TERMINAL_SEQUENCE_GROUND;
  }
  let mode = state & 7;
  if (unit < 0x80) {
    switch (mode) {
      case SEQUENCE_ESCAPE:
        if (unit < 0x20 || unit === 0x7f) return mode;
        if (unit < 0x30) return SEQUENCE_ESCAPE_INTERMEDIATE;
        if (unit === 0x5b) return SEQUENCE_CSI;
        if (unit === 0x5d) return SEQUENCE_OSC;
        if (unit === 0x50) return SEQUENCE_DCS;
        return unit === 0x58 || unit === 0x5e || unit === 0x5f
          ? SEQUENCE_SOS_PM_APC
          : TERMINAL_SEQUENCE_GROUND;
      case SEQUENCE_ESCAPE_INTERMEDIATE:
        return unit >= 0x30 && unit !== 0x7f ? TERMINAL_SEQUENCE_GROUND : mode;
      case SEQUENCE_CSI:
        return unit >= 0x40 && unit !== 0x7f ? TERMINAL_SEQUENCE_GROUND : mode;
      case SEQUENCE_OSC:
        return unit === 0x07 ? TERMINAL_SEQUENCE_GROUND : mode;
      default:
        return mode;
    }
  }
  if (mode === SEQUENCE_OSC) return mode;
  if (unit >= 0xd800 && unit <= 0xdbff) return mode | (unit << 3);
  let codePoint = unit;
  if (unit >= 0xdc00 && unit <= 0xdfff) {
    if (state < 8) return mode;
    codePoint = 0x10000 + (((state >> 3) - 0xd800) << 10) + (unit - 0xdc00);
  }
  // Outside ground and OSC the parser reads UTF-8 bytes one at a time, so a continuation
  // byte in 0x80-0x9F acts as a C1 control: most end the sequence, five start another.
  for (let shift = codePoint > 0xffff ? 12 : codePoint > 0x7ff ? 6 : 0; shift >= 0; shift -= 6) {
    const byte = 0x80 | ((codePoint >> shift) & 0x3f);
    if (byte >= 0xa0) continue;
    if (byte === 0x9d) return SEQUENCE_OSC;
    if (byte === 0x90) mode = SEQUENCE_DCS;
    else if (byte === 0x9b) mode = SEQUENCE_CSI;
    else if (byte === 0x98 || byte >= 0x9e) mode = SEQUENCE_SOS_PM_APC;
    else {
      onC1ReturnToGround?.(byte, shift / 6);
      return TERMINAL_SEQUENCE_GROUND;
    }
  }
  return mode;
}

/** The parser state after `text.slice(start, end)`, for a terminal that entered it in `state`. */
export function terminalSequenceStateAfter(
  state: number,
  text: string,
  start = 0,
  end = text.length,
): number {
  if (end <= start) return state;
  // ESC enters the escape state from every state, so only what follows the last one matters.
  const escape = text.lastIndexOf("\u001b", end - 1);
  if (escape >= start) {
    state = SEQUENCE_ESCAPE;
    start = escape + 1;
  }
  for (let index = start; index < end && state !== TERMINAL_SEQUENCE_GROUND; index += 1) {
    state = nextTerminalSequenceState(state, text.charCodeAt(index));
  }
  return state;
}

/** Where in `text` a terminal that entered it in `state` is first back in ground state. */
export function terminalSequenceEnd(state: number, text: string): number {
  let index = 0;
  while (state !== TERMINAL_SEQUENCE_GROUND && index < text.length) {
    state = nextTerminalSequenceState(state, text.charCodeAt(index));
    index += 1;
  }
  return index;
}

// Modes that decide how a viewer encodes input, plus the cursor's visibility and the alternate screen.
const RESTORED_MODES = new Set([
  1, 9, 25, 47, 66, 67, 1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 1016, 1035, 1036, 1047,
  1049, 2004,
]);
const MODE_SEQUENCE = /\u001b(?:([=>c])|\[([?<>=])([\d;]*)([hlmu]))/g;
// Most output only colours or moves text. This skips the parse for it, unless it ends mid-sequence.
const MODE_SEQUENCE_START = /\u001b(?:[=>c]|\[[?<>=]|\[?$)/;
const UNFINISHED_MODE_SEQUENCE = /^\u001b(?:\[(?:[?<>=][\d;]*)?)?$/;
const MAX_UNFINISHED_MODE_SEQUENCE_LENGTH = 256;
const MAX_KITTY_KEYBOARD_STACK = 8;

function unfinishedModeSequence(text: string): string {
  const escape = text.lastIndexOf("\u001b");
  if (escape < 0 || text.length - escape > MAX_UNFINISHED_MODE_SEQUENCE_LENGTH) return "";
  const tail = text.slice(escape);
  return UNFINISHED_MODE_SEQUENCE.test(tail) ? tail : "";
}

function kittyKeyboardSequences([base = 0, ...pushed]: ReadonlyArray<number>): string {
  return (
    (base === 0 ? "" : `\u001b[=${base};1u`) + pushed.map((flags) => `\u001b[>${flags}u`).join("")
  );
}

/**
 * The shortest output that leaves a reset terminal in the modes `modes + text` would, for text that
 * is dropped from a replay. It ends with a sequence `text` left unfinished, so results can be chained.
 */
export function terminalModesAfter(modes: string, text: string): string {
  if (
    text.length === 0 ||
    (!MODE_SEQUENCE_START.test(text) && unfinishedModeSequence(modes) === "")
  ) {
    return modes;
  }
  const output = modes + text;
  // Kept in the order they were last changed: the last mouse mode a program touches wins.
  const privateModes = new Map<number, string>();
  // Each screen has its own Kitty keyboard stack.
  let main = [0];
  let alternate = [0];
  let onAlternate = false;
  let modifyOtherKeys = 0;
  for (const [, escape, marker, body = "", final = ""] of output.matchAll(MODE_SEQUENCE)) {
    if (escape === "c") {
      privateModes.clear();
      main = [0];
      alternate = [0];
      onAlternate = false;
      modifyOtherKeys = 0;
    } else if (escape !== undefined || (marker === "?" && (final === "h" || final === "l"))) {
      const change = escape === undefined ? final : escape === "=" ? "h" : "l";
      for (const mode of escape === undefined ? body.split(";").map(Number) : [66]) {
        if (!RESTORED_MODES.has(mode)) continue;
        privateModes.delete(mode);
        privateModes.set(mode, change);
        if (mode === 47 || mode === 1047 || mode === 1049) onAlternate = change === "h";
      }
    } else if (marker === ">" && final === "m") {
      const [resource, value = 0] = body.split(";").map(Number);
      if (resource === 4 || body === "") modifyOtherKeys = value;
    } else if (final === "u" && marker !== "?") {
      const stack = onAlternate ? alternate : main;
      const [first = "", operation = "1"] = body.split(";");
      if (marker === "<") {
        stack.splice(Math.max(0, stack.length - Number(first || 1)));
        if (stack.length === 0) stack.push(0);
        continue;
      }
      const flags = Number(first);
      if (flags > 31) continue;
      if (marker === ">") {
        stack.push(flags);
        if (stack.length > MAX_KITTY_KEYBOARD_STACK) stack.shift();
      } else {
        const current = stack.pop() ?? 0;
        stack.push(
          operation === "2" ? current | flags : operation === "3" ? current & ~flags : flags,
        );
      }
    }
  }

  const alternateKeyboard = kittyKeyboardSequences(alternate);
  let replay =
    (alternateKeyboard === "" ? "" : `\u001b[?1047h${alternateKeyboard}\u001b[?1047l`) +
    kittyKeyboardSequences(main);
  let pending = "";
  for (const [mode, change] of privateModes) {
    if (pending !== "" && pending !== change) replay += pending;
    replay += pending === change ? `;${mode}` : `\u001b[?${mode}`;
    pending = change;
  }
  replay += pending;
  if (modifyOtherKeys !== 0) replay += `\u001b[>4;${modifyOtherKeys}m`;
  return replay + unfinishedModeSequence(output);
}

/** `modes` without the unfinished sequence it may end with, whose rest a replay skips. */
export function terminalModesReplay(modes: string): string {
  return modes.slice(0, modes.length - unfinishedModeSequence(modes).length);
}

function scanSnapshotContinuation(state: number, data: string, limit = data.length) {
  let control = "";
  let replacementCount = 0;
  const replayC1 = (byte: number, remainingBytes: number) => {
    // Replay IND, NEL, HTS and RI from ground. Any bytes parsed after the control
    // are now stray UTF-8 continuation bytes.
    if (byte === 0x84 || byte === 0x85 || byte === 0x88 || byte === 0x8d) {
      control = "\u001b" + String.fromCharCode(byte - 0x40);
    }
    replacementCount = remainingBytes;
  };
  // Inside a CSI Ghostty executes 0x00-0x0F as they arrive, so a dropped CSI keeps them.
  let executed = "";
  let end = 0;
  while (state !== TERMINAL_SEQUENCE_GROUND && end < limit) {
    const unit = data.charCodeAt(end);
    if ((state & 7) === SEQUENCE_CSI && unit < 0x10) executed += data[end];
    state = nextTerminalSequenceState(state, unit, replayC1);
    end += 1;
  }
  return { state, end, control: executed + control, replacementCount };
}

/** Skip the continuation of an omitted snapshot prefix, retaining any new escape sequence. */
export function skipTerminalSnapshotContinuation(state: number, data: string) {
  if (data.length === 0) return { state, data };
  if (state === SEQUENCE_ESCAPE) {
    return {
      state: TERMINAL_SEQUENCE_GROUND,
      data: data[0] === "\\" ? data.slice(1) : "\u001b" + data,
    };
  }

  const escape = data.indexOf("\u001b");
  const {
    state: next,
    end,
    control,
    replacementCount,
  } = scanSnapshotContinuation(state, data, escape < 0 ? data.length : escape);
  if (next === TERMINAL_SEQUENCE_GROUND || end === data.length) {
    return { state: next, data: control + "\ufffd".repeat(replacementCount) + data.slice(end) };
  }
  // Hold a final ESC until we know whether it starts a new sequence or completes ST.
  if (end + 1 === data.length) return { state: SEQUENCE_ESCAPE, data: control };
  return {
    state: TERMINAL_SEQUENCE_GROUND,
    data: control + data.slice(data[end + 1] === "\\" ? end + 2 : end),
  };
}

/**
 * The final `maxBytes` of UTF-8 a client retains, starting at a code point boundary and
 * outside any control sequence the cut went through.
 */
export function retainedTerminalHistory(
  history: string,
  maxBytes: number,
  initialState = TERMINAL_SEQUENCE_GROUND,
): string {
  if (maxBytes <= 0) {
    return "";
  }

  // Each UTF-16 unit encodes to at least one UTF-8 byte; +1 ensures a split leading surrogate falls outside maxBytes.
  const suffix = history.length > maxBytes + 1 ? history.slice(-(maxBytes + 1)) : history;
  const encoded = historyEncoder.encode(suffix);
  if (
    initialState === TERMINAL_SEQUENCE_GROUND &&
    suffix.length === history.length &&
    encoded.byteLength <= maxBytes
  ) {
    return history;
  }

  let start = Math.max(0, encoded.byteLength - maxBytes);
  while (start < encoded.length) {
    const byte = encoded[start];
    if (byte === undefined || (byte & 0b1100_0000) !== 0b1000_0000) {
      break;
    }
    start += 1;
  }

  const retained = historyDecoder.decode(encoded.subarray(start));
  const state = terminalSequenceStateAfter(
    initialState,
    history,
    0,
    history.length - retained.length,
  );
  if (state === TERMINAL_SEQUENCE_GROUND) return retained;
  const escape = retained.indexOf("\u001b");
  const {
    state: next,
    end,
    control,
    replacementCount,
  } = scanSnapshotContinuation(state, retained, escape < 0 ? retained.length : escape);
  const tail = retained.slice(
    next !== TERMINAL_SEQUENCE_GROUND && retained[end + 1] === "\\" ? end + 2 : end,
  );
  if (replacementCount === 0) return control + tail;
  // The two-byte ESC form fits where the consumed code point did. Each replacement
  // glyph takes three bytes, so keep only as many as fit alongside the control and tail.
  const available = maxBytes - historyEncoder.encode(tail).byteLength - control.length;
  return control + "\ufffd".repeat(Math.min(replacementCount, Math.floor(available / 3))) + tail;
}

/**
 * Keep a whole unfinished prefix when possible, or skip its continuation during replay. The result
 * starts with the modes set by the output it leaves out, including `initialModes` from before `history`.
 */
export function retainTerminalSnapshotHistory(
  history: string,
  maxBytes: number,
  initialState = TERMINAL_SEQUENCE_GROUND,
  initialModes = "",
) {
  // The modes share the budget: a client would trim them off again otherwise.
  let reserved = initialModes.length;
  let retained = retainedTerminalHistory(history, maxBytes - reserved, initialState);
  let modes = terminalModesReplay(
    terminalModesAfter(initialModes, history.slice(0, history.length - retained.length)),
  );
  while (modes.length > reserved && retained !== "") {
    reserved = modes.length;
    const rest = retainedTerminalHistory(retained, maxBytes - reserved);
    modes = terminalModesReplay(
      terminalModesAfter(modes, retained.slice(0, retained.length - rest.length)),
    );
    retained = rest;
  }
  const replay = modes.length > maxBytes ? retained : modes + retained;
  // The last ESC starts a sequence independently of the discarded prefix. Without one in
  // the retained text, a history ending outside ground was cut inside its final sequence.
  if (retained.includes("\u001b")) return { history: replay };
  const state = terminalSequenceStateAfter(initialState, history);
  if (state === TERMINAL_SEQUENCE_GROUND) return { history: replay };
  return { history: replay, historySequenceState: state };
}

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
const TerminalColsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
  Schema.isLessThanOrEqualTo(1000),
);
const TerminalRowsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
  Schema.isLessThanOrEqualTo(500),
);
const TerminalIdSchema = TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(128));
const TerminalEnvKeySchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/),
).check(Schema.isMaxLength(128));
const TerminalEnvValueSchema = Schema.String.check(Schema.isMaxLength(8_192));
const TerminalEnvSchema = Schema.Record(TerminalEnvKeySchema, TerminalEnvValueSchema).check(
  Schema.isMaxProperties(128),
);

export const TerminalThreadInput = Schema.Struct({
  threadId: TrimmedNonEmptyStringSchema,
});
export type TerminalThreadInput = typeof TerminalThreadInput.Type;

// Terminal ids are client-chosen; the server never allocates them.
const TerminalSessionInput = Schema.Struct({
  ...TerminalThreadInput.fields,
  terminalId: TerminalIdSchema,
});
export type TerminalSessionInput = typeof TerminalSessionInput.Encoded;

export const TerminalOpenInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  cwd: NonBlankString,
  worktreePath: Schema.optional(Schema.NullOr(NonBlankString)),
  cols: Schema.optional(TerminalColsSchema),
  rows: Schema.optional(TerminalRowsSchema),
  env: Schema.optional(TerminalEnvSchema),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  stopOnSettle: Schema.optional(Schema.Boolean),
});
export type TerminalOpenInput = typeof TerminalOpenInput.Type;

export const TerminalObserveInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  // The viewer can skip a discarded prefix using the snapshot's parser state.
  supportsSnapshotSequenceState: Schema.optional(Schema.Boolean),
  // Snapshots carry only the history a client this bounded keeps; older servers ignore it.
  maxHistoryBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  // Incremental attach cursor; older servers ignore these and return a full snapshot.
  afterSequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  sessionGeneration: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(128))),
});
export type TerminalObserveInput = typeof TerminalObserveInput.Encoded;

export const TerminalAttachInput = Schema.Struct({
  ...TerminalObserveInput.fields,
  cwd: Schema.optional(NonBlankString),
  worktreePath: Schema.optional(Schema.NullOr(NonBlankString)),
  cols: Schema.optional(TerminalColsSchema),
  rows: Schema.optional(TerminalRowsSchema),
  env: Schema.optional(TerminalEnvSchema),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  stopOnSettle: Schema.optional(Schema.Boolean),
  restartIfNotRunning: Schema.optional(Schema.Boolean),
  // Resubscriptions preserve stopped terminals; unknown IDs recover after a server restart.
  resume: Schema.optional(Schema.Boolean),
});
export type TerminalAttachInput = typeof TerminalAttachInput.Type;

/** Longest `data` one `terminal.write` carries, in UTF-16 code units. */
export const TERMINAL_WRITE_MAX_LENGTH = 65_536;

export const TERMINAL_BRACKETED_PASTE_START = "\x1b[200~";
export const TERMINAL_BRACKETED_PASTE_END = "\x1b[201~";

export const TerminalWriteInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  data: Schema.String.check(Schema.isMaxLength(TERMINAL_WRITE_MAX_LENGTH)),
  // Older servers ignore the phase and still receive the bracket markers in data.
  bracketedPaste: Schema.optionalKey(Schema.Literals(["start", "continue", "end", "abort"])),
  plainWrite: Schema.optionalKey(Schema.Literals(["start", "continue", "end", "abort"])),
  // `data` holds one byte per UTF-16 code unit; older servers write it as UTF-8 text.
  binary: Schema.optionalKey(Schema.Boolean),
  // A renderer's answer to a terminal query (DA, DSR, DECRQM). Every attached renderer
  // answers, so the server passes on one viewer's replies; older servers ignore it.
  reply: Schema.optionalKey(Schema.Boolean),
  // Reject the write if the process that owns the paste has gone.
  expectedPid: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
}).check(
  Schema.makeFilter(({ data, plainWrite }) => (plainWrite === "abort") === (data.length === 0)),
);
export type TerminalWriteInput = typeof TerminalWriteInput.Encoded;

/** Splits input into writes that fit `TerminalWriteInput`, never between a surrogate pair. */
export function chunkTerminalWrite(data: string): ReadonlyArray<string> {
  const chunks: string[] = [];
  let start = 0;
  while (start < data.length) {
    let end = Math.min(start + TERMINAL_WRITE_MAX_LENGTH, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
    chunks.push(data.slice(start, end));
    start = end;
  }
  return chunks;
}

export function terminalWritePhase(index: number, count: number) {
  if (count <= 1) return undefined;
  return index === 0 ? "start" : index === count - 1 ? "end" : "continue";
}

export const TerminalResizeInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  cols: TerminalColsSchema,
  rows: TerminalRowsSchema,
});
export type TerminalResizeInput = typeof TerminalResizeInput.Encoded;

export const TerminalClearInput = TerminalSessionInput;
export type TerminalClearInput = typeof TerminalClearInput.Encoded;

export const TerminalCloseInput = Schema.Struct({
  ...TerminalThreadInput.fields,
  terminalId: Schema.optional(TerminalIdSchema),
  deleteHistory: Schema.optional(Schema.Boolean),
});
export type TerminalCloseInput = typeof TerminalCloseInput.Type;

export const TerminalSessionStatus = Schema.Literals(["starting", "running", "exited", "error"]);
export type TerminalSessionStatus = typeof TerminalSessionStatus.Type;

export const TerminalSessionSnapshot = Schema.Struct({
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
  cwd: Schema.String.check(Schema.isNonEmpty()),
  worktreePath: Schema.NullOr(NonBlankString),
  status: TerminalSessionStatus,
  pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  supportsConditionalWrites: Schema.optional(Schema.Boolean),
  history: Schema.String,
  // Parser state of an unfinished prefix omitted after the replayable history.
  historySequenceState: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: (0xdbff << 3) | SEQUENCE_OSC })),
  ),
  exitCode: Schema.NullOr(Schema.Int),
  exitSignal: Schema.NullOr(Schema.Int),
  label: Schema.String.check(Schema.isMaxLength(128)),
  updatedAt: Schema.String,
  sequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  // Rotates on restart or clear so stale incremental attach cursors fall back to a full snapshot.
  sessionGeneration: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(128))),
  // True when `history` holds only output after the caller's `afterSequence`.
  incremental: Schema.optional(Schema.Boolean),
  // The PTY grid every renderer of this terminal should draw; absent from older servers.
  cols: Schema.optional(TerminalColsSchema),
  rows: Schema.optional(TerminalRowsSchema),
  // Why the shell failed to start, kept so later attachments can show it.
  error: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
});
export type TerminalSessionSnapshot = typeof TerminalSessionSnapshot.Type;

export const TerminalSummary = Schema.Struct({
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
  cwd: Schema.String.check(Schema.isNonEmpty()),
  worktreePath: Schema.NullOr(NonBlankString),
  status: TerminalSessionStatus,
  pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  exitCode: Schema.NullOr(Schema.Int),
  exitSignal: Schema.NullOr(Schema.Int),
  hasRunningSubprocess: Schema.Boolean,
  label: Schema.String.check(Schema.isMaxLength(128)),
  updatedAt: Schema.String,
});
export type TerminalSummary = typeof TerminalSummary.Type;

const TerminalMetadataSnapshotEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  terminals: Schema.Array(TerminalSummary),
  managerId: Schema.optional(Schema.String),
});

const TerminalMetadataUpsertEvent = Schema.Struct({
  type: Schema.Literal("upsert"),
  terminal: TerminalSummary,
});

const TerminalMetadataRemoveEvent = Schema.Struct({
  type: Schema.Literal("remove"),
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
});

export const TerminalMetadataStreamEvent = Schema.Union([
  TerminalMetadataSnapshotEvent,
  TerminalMetadataUpsertEvent,
  TerminalMetadataRemoveEvent,
]);
export type TerminalMetadataStreamEvent = typeof TerminalMetadataStreamEvent.Type;

const TerminalEventBaseSchema = Schema.Struct({
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
  sequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

const TerminalStartedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("started"),
  snapshot: TerminalSessionSnapshot,
});

const TerminalOutputEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("output"),
  data: Schema.String,
});

const TerminalExitedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("exited"),
  exitCode: Schema.NullOr(Schema.Int),
  exitSignal: Schema.NullOr(Schema.Int),
});

const TerminalClosedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("closed"),
});

const TerminalErrorEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("error"),
  message: Schema.String.check(Schema.isNonEmpty()),
});

const TerminalClearedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("cleared"),
  pendingControlSequence: Schema.optionalKey(Schema.String),
});

const TerminalRestartedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("restarted"),
  snapshot: TerminalSessionSnapshot,
});

const TerminalActivityEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("activity"),
  hasRunningSubprocess: Schema.Boolean,
  label: Schema.String.check(Schema.isMaxLength(128)),
  // Shared PTY grid changes ride on activity because older clients reject unknown event types.
  cols: Schema.optional(TerminalColsSchema),
  rows: Schema.optional(TerminalRowsSchema),
});

export const TerminalEvent = Schema.Union([
  TerminalStartedEvent,
  TerminalOutputEvent,
  TerminalExitedEvent,
  TerminalClosedEvent,
  TerminalErrorEvent,
  TerminalClearedEvent,
  TerminalRestartedEvent,
  TerminalActivityEvent,
]);
export type TerminalEvent = typeof TerminalEvent.Type;

const TerminalAttachSnapshotEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  snapshot: TerminalSessionSnapshot,
});

export const TerminalAttachStreamEvent = Schema.Union([
  TerminalAttachSnapshotEvent,
  TerminalOutputEvent,
  TerminalExitedEvent,
  TerminalClosedEvent,
  TerminalErrorEvent,
  TerminalClearedEvent,
  TerminalRestartedEvent,
  TerminalActivityEvent,
]);
export type TerminalAttachStreamEvent = typeof TerminalAttachStreamEvent.Type;

export class TerminalCwdNotFoundError extends Schema.TaggedError<TerminalCwdNotFoundError>()(
  "TerminalCwdNotFoundError",
  {
    cwd: Schema.String,
  },
) {
  override get message() {
    return `Terminal folder does not exist: ${this.cwd}. Restore the folder at this path before retrying.`;
  }
}

export class TerminalCwdNotDirectoryError extends Schema.TaggedError<TerminalCwdNotDirectoryError>()(
  "TerminalCwdNotDirectoryError",
  {
    cwd: Schema.String,
  },
) {
  override get message() {
    return `Terminal cwd is not a directory: ${this.cwd}`;
  }
}

export class TerminalCwdStatError extends Schema.TaggedError<TerminalCwdStatError>()(
  "TerminalCwdStatError",
  {
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to access terminal cwd: ${this.cwd}`;
  }
}

export const TerminalCwdError = Schema.Union([
  TerminalCwdNotFoundError,
  TerminalCwdNotDirectoryError,
  TerminalCwdStatError,
]);
export type TerminalCwdError = typeof TerminalCwdError.Type;

export class TerminalHistoryError extends Schema.TaggedError<TerminalHistoryError>()(
  "TerminalHistoryError",
  {
    operation: Schema.Literals(["read", "truncate", "migrate"]),
    threadId: Schema.String,
    terminalId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Failed to ${this.operation} terminal history for thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

export class TerminalSessionLookupError extends Schema.TaggedError<TerminalSessionLookupError>()(
  "TerminalSessionLookupError",
  {
    threadId: Schema.String,
    terminalId: Schema.String,
  },
) {
  override get message() {
    return `Unknown terminal thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

export class TerminalProviderInstanceNotFoundError extends Schema.TaggedError<TerminalProviderInstanceNotFoundError>()(
  "TerminalProviderInstanceNotFoundError",
  {
    providerInstanceId: ProviderInstanceId,
  },
) {
  override get message() {
    return `Provider instance is not available: ${this.providerInstanceId}`;
  }
}

export class TerminalProviderEnvironmentError extends Schema.TaggedError<TerminalProviderEnvironmentError>()(
  "TerminalProviderEnvironmentError",
  {
    providerInstanceId: ProviderInstanceId,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not prepare the terminal environment for provider instance: ${this.providerInstanceId}`;
  }
}

export class TerminalNotRunningError extends Schema.TaggedError<TerminalNotRunningError>()(
  "TerminalNotRunningError",
  {
    threadId: Schema.String,
    terminalId: Schema.String,
  },
) {
  override get message() {
    return `Terminal is not running for thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

export class TerminalWriteError extends Schema.TaggedError<TerminalWriteError>()(
  "TerminalWriteError",
  {
    threadId: Schema.String,
    terminalId: Schema.String,
    terminalPid: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to write to terminal for thread: ${this.threadId}, terminal: ${this.terminalId}, PID: ${this.terminalPid}`;
  }
}

export class TerminalResizeError extends Schema.TaggedError<TerminalResizeError>()(
  "TerminalResizeError",
  {
    threadId: Schema.String,
    terminalId: Schema.String,
    terminalPid: Schema.Number,
    cols: TerminalColsSchema,
    rows: TerminalRowsSchema,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to resize terminal for thread: ${this.threadId}, terminal: ${this.terminalId}, PID: ${this.terminalPid} to ${this.cols}x${this.rows}`;
  }
}

export class TerminalProcessChangedError extends Schema.TaggedError<TerminalProcessChangedError>()(
  "TerminalProcessChangedError",
  {},
) {}

export const TerminalError = Schema.Union([
  TerminalCwdError,
  TerminalHistoryError,
  TerminalSessionLookupError,
  TerminalProviderInstanceNotFoundError,
  TerminalProviderEnvironmentError,
  TerminalNotRunningError,
  TerminalProcessChangedError,
  TerminalWriteError,
  TerminalResizeError,
]);
export type TerminalError = typeof TerminalError.Type;
