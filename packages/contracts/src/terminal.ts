import * as Schema from "effect/Schema";
import { NonBlankString, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const DEFAULT_TERMINAL_ID = "term-1";
export const DEFAULT_MAX_TERMINAL_BUFFER_BYTES = 512 * 1024;
export const MAX_TERMINAL_COLS = 1000;
export const MAX_TERMINAL_ROWS = 500;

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

// Only input modes and the screen they belong to survive history eviction.
const SCREEN_MODES = [47, 1047, 1049] as const;
const MOUSE_TRACKING = [9, 1000, 1002, 1003] as const;
const MOUSE_ENCODING = [1005, 1006, 1015, 1016] as const;
const MODE_GROUPS: readonly (readonly number[])[] = [SCREEN_MODES, MOUSE_TRACKING, MOUSE_ENCODING];
const REPLAY_MODES = [
  1,
  66,
  1004,
  2004,
  ...SCREEN_MODES,
  ...MOUSE_TRACKING,
  ...MOUSE_ENCODING,
] as const;
type TerminalMode = (typeof REPLAY_MODES)[number];
type TerminalModes = readonly TerminalMode[];
type ModeAction = "h" | "l" | "s" | "r";

export interface TerminalReplayState {
  readonly sequenceState: number;
  readonly modes: TerminalModes;
  // Ghostty saves individual mode bits, even when another member of a group is active.
  readonly flags: TerminalModes;
  readonly savedModes: TerminalModes;
  // A cut can split a private mode command before its final byte.
  readonly modePrefix?: string | undefined;
}

export const INITIAL_TERMINAL_REPLAY_STATE: TerminalReplayState = {
  sequenceState: TERMINAL_SEQUENCE_GROUND,
  modes: [],
  flags: [],
  savedModes: [],
};

function modeCommand(modes: TerminalModes, action: ModeAction): string {
  if (modes.length === 0) return "";
  return "\u001b[?" + modes.join(";") + action;
}

// A fresh replay can set, save and reset bits, then select the active modes and reset groups.
const MAX_TERMINAL_MODE_BYTES = 5 * modeCommand(REPLAY_MODES, "h").length;

function setModeBit(bits: TerminalModes, mode: TerminalMode, enabled: boolean) {
  if (bits.includes(mode) === enabled) return bits;
  return enabled ? [...bits, mode] : bits.filter((bit) => bit !== mode);
}

function setTerminalMode(modes: readonly TerminalMode[], mode: TerminalMode, enabled: boolean) {
  // Ghostty treats these as selectors. Resetting any variant leaves the group.
  const group = MODE_GROUPS.find((variants) => variants.includes(mode));
  const index = modes.findIndex((active) => group?.includes(active) ?? active === mode);
  if (index < 0) return enabled ? [...modes, mode] : modes;
  if (!enabled) return modes.filter((_, position) => position !== index);
  // Entering alternate screen twice preserves the original cursor-save behavior.
  if (group === SCREEN_MODES || modes[index] === mode) return modes;
  return modes.map((previous, position) => (position === index ? mode : previous));
}

/** Rebuild the saved bits before selecting the live modes. Clear starts from an attached viewer. */
export function terminalModeSequence(
  state: TerminalReplayState,
  before = INITIAL_TERMINAL_REPLAY_STATE,
): string {
  if (
    state.modes === before.modes &&
    state.flags === before.flags &&
    state.savedModes === before.savedModes
  ) {
    return "";
  }
  const saveOn = state.savedModes.filter((mode) => !before.savedModes.includes(mode));
  const saveOff = before.savedModes.filter((mode) => !state.savedModes.includes(mode));
  const inactive = state.flags.filter((mode) => !state.modes.includes(mode));
  if (
    !saveOn.length &&
    !saveOff.length &&
    !inactive.length &&
    before.flags.length === before.modes.length
  ) {
    return (
      modeCommand(
        before.modes.filter((mode) => !state.modes.includes(mode)),
        "l",
      ) +
      modeCommand(
        state.modes.filter((mode) => !before.modes.includes(mode)),
        "h",
      )
    );
  }

  // The first screen selector wins, but the last mouse selector wins. When a group
  // is off with a bit still set, reset a different member after setting that bit.
  const screen = (mode: TerminalMode) => SCREEN_MODES.some((value) => value === mode);
  const enabled = [
    ...state.modes.filter(screen),
    ...inactive,
    ...state.modes.filter((mode) => !screen(mode)),
  ];
  const resets: TerminalMode[] = [];
  for (const group of MODE_GROUPS) {
    if (
      inactive.some((mode) => group.includes(mode)) &&
      !state.modes.some((mode) => group.includes(mode))
    ) {
      const off = REPLAY_MODES.find((mode) => group.includes(mode) && !state.flags.includes(mode));
      if (off !== undefined) resets.push(off);
    }
  }
  return (
    modeCommand(before.flags, "l") +
    modeCommand(saveOff, "s") +
    modeCommand(saveOn, "h") +
    modeCommand(saveOn, "s") +
    modeCommand(saveOn, "l") +
    modeCommand(enabled, "h") +
    modeCommand(resets, "l")
  );
}

/** Resume a mode command without repeating controls the terminal already executed. */
export function unfinishedTerminalModeSequence(state: TerminalReplayState): string {
  if (state.sequenceState === SEQUENCE_ESCAPE) return "\u001b";
  return state.modePrefix === undefined ? "" : "\u001b[" + state.modePrefix;
}

const MAX_MODE_PREFIX = 128;

function nextModePrefix(prefix: string, unit: number): string | undefined {
  if (unit < 0x20 || unit === 0x7f) return prefix;
  if (prefix.length >= MAX_MODE_PREFIX) return undefined;
  if (prefix === "") return unit === 0x3f || unit === 0x21 ? String.fromCharCode(unit) : undefined;
  if (prefix === "!" || (unit !== 0x3b && (unit < 0x30 || unit > 0x39))) return undefined;
  return prefix + String.fromCharCode(unit);
}

function modeChange(
  prefix: string,
  final: number,
): { modes: TerminalModes; action: ModeAction } | undefined {
  // DECSTR resets cursor and keypad input without leaving the alternate screen.
  if (prefix === "!" && final === 0x70) {
    return {
      modes: [1, 66] as const,
      action: "l",
    };
  }
  if (!prefix.startsWith("?")) return undefined;
  const action = String.fromCharCode(final);
  if (action !== "h" && action !== "l" && action !== "s" && action !== "r") return undefined;
  const modes = prefix
    .slice(1)
    .split(";")
    .flatMap((parameter) => {
      const value = Number(parameter);
      const mode = REPLAY_MODES.find((candidate) => candidate === value);
      return mode === undefined ? [] : [mode];
    });
  return { modes, action };
}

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

/** What follows `ESC [` in a command that changes a mode a replay restores. */
export const TERMINAL_MODE_PARAMETERS = String.raw`\?(?:[\d;]*;)?0*(?:${REPLAY_MODES.join("|")})[;hlsr]`;

// A control inside the sequence could hide a mode number, so any of those counts.
const TERMINAL_MODE_CHANGE = new RegExp(
  String.raw`\x1b(?:[=>c\0-\x1a\x1c-\x1f\x7f]|\[(?:!|${TERMINAL_MODE_PARAMETERS}|[\x20-\x3f]*[\0-\x1a\x1c-\x1f\x7f]))`,
  "g",
);

/** False only when whole sequences in `text` leave every mode a replay restores as it was. */
export function mayChangeTerminalModes(text: string): boolean {
  return text.search(TERMINAL_MODE_CHANGE) >= 0;
}

/** Carry only the state needed before the next character, never discarded terminal text. */
export function terminalReplayStateAfter(
  initial: TerminalReplayState,
  text: string,
  start = 0,
  end = text.length,
): TerminalReplayState {
  let { sequenceState, modes, flags, savedModes, modePrefix } = initial;
  if (end < text.length) text = text.slice(0, end);
  for (let index = start; index < end; index += 1) {
    if (sequenceState === TERMINAL_SEQUENCE_GROUND) {
      // ESC restarts the parser from every state, so between mode changes only the last
      // one matters, for a sequence that `text` leaves unfinished.
      TERMINAL_MODE_CHANGE.lastIndex = index;
      const next = TERMINAL_MODE_CHANGE.exec(text)?.index ?? text.lastIndexOf("\u001b");
      if (next < index) break;
      index = next;
    }
    const unit = text.charCodeAt(index);
    const previous = sequenceState;
    sequenceState = nextTerminalSequenceState(previous, unit);
    if (previous === SEQUENCE_ESCAPE) {
      if (unit === 0x63) {
        modes = [];
        flags = [];
        savedModes = [];
      }
      if (unit === 0x3d || unit === 0x3e) {
        modes = setModeBit(modes, 66, unit === 0x3d);
        flags = setModeBit(flags, 66, unit === 0x3d);
      }
      modePrefix = unit === 0x5b ? "" : undefined;
    } else if (modePrefix !== undefined && sequenceState === SEQUENCE_CSI) {
      modePrefix = nextModePrefix(modePrefix, unit);
    } else if (modePrefix !== undefined) {
      const change = modeChange(modePrefix, unit);
      if (change) {
        for (const mode of change.modes) {
          if (change.action === "s") {
            savedModes = setModeBit(savedModes, mode, flags.includes(mode));
            continue;
          }
          const enabled = change.action === "r" ? savedModes.includes(mode) : change.action === "h";
          flags = setModeBit(flags, mode, enabled);
          modes = setTerminalMode(modes, mode, enabled);
        }
      }
      modePrefix = undefined;
    }
  }
  if (
    sequenceState === initial.sequenceState &&
    modes === initial.modes &&
    flags === initial.flags &&
    savedModes === initial.savedModes &&
    modePrefix === initial.modePrefix
  ) {
    return initial;
  }
  return {
    sequenceState,
    modes,
    flags,
    savedModes,
    modePrefix,
  };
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

function scanSnapshotContinuation(state: number, data: string, limit: number, modePrefix?: string) {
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
    if (modePrefix !== undefined && state !== TERMINAL_SEQUENCE_GROUND) {
      modePrefix = state === SEQUENCE_CSI ? nextModePrefix(modePrefix, unit) : undefined;
    }
    end += 1;
  }
  return {
    state,
    end,
    control: executed + control,
    replacementCount,
    modePrefix,
  };
}

/** Skip the continuation of an omitted snapshot prefix, retaining any new escape sequence. */
export function skipTerminalSnapshotContinuation(state: number, data: string, modePrefix?: string) {
  if (data.length === 0 || state === TERMINAL_SEQUENCE_GROUND) {
    return {
      state,
      data,
      modePrefix,
    };
  }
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
    modePrefix: prefix,
  } = scanSnapshotContinuation(state, data, escape < 0 ? data.length : escape, modePrefix);
  if (next === TERMINAL_SEQUENCE_GROUND || end === data.length) {
    const change =
      prefix !== undefined && next === TERMINAL_SEQUENCE_GROUND
        ? modeChange(prefix, data.charCodeAt(end - 1))
        : undefined;
    const completed = change ? modeCommand(change.modes, change.action) : "";
    return {
      state: next,
      data: control + completed + "\ufffd".repeat(replacementCount) + data.slice(end),
      modePrefix: next === SEQUENCE_CSI ? prefix : undefined,
    };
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
function cutTerminalHistory(history: string, maxBytes: number, initialState: TerminalReplayState) {
  if (maxBytes <= 0) {
    return {
      history: "",
      prefix: terminalReplayStateAfter(initialState, history),
    };
  }

  // Each UTF-16 unit encodes to at least one UTF-8 byte; +1 ensures a split leading surrogate falls outside maxBytes.
  const suffix = history.length > maxBytes + 1 ? history.slice(-(maxBytes + 1)) : history;
  const encoded = historyEncoder.encode(suffix);
  if (
    initialState.sequenceState === TERMINAL_SEQUENCE_GROUND &&
    suffix.length === history.length &&
    encoded.byteLength <= maxBytes
  ) {
    return {
      history,
      prefix: initialState,
    };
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
  const prefix = terminalReplayStateAfter(
    initialState,
    history,
    0,
    history.length - retained.length,
  );
  if (prefix.sequenceState === TERMINAL_SEQUENCE_GROUND) {
    return {
      history: retained,
      prefix,
    };
  }
  const escape = retained.indexOf("\u001b");
  const {
    state: next,
    end,
    control,
    replacementCount,
  } = scanSnapshotContinuation(
    prefix.sequenceState,
    retained,
    escape < 0 ? retained.length : escape,
  );
  const after = terminalReplayStateAfter(prefix, retained, 0, end);
  const tail = retained.slice(
    next !== TERMINAL_SEQUENCE_GROUND && retained[end + 1] === "\\" ? end + 2 : end,
  );
  if (replacementCount === 0) {
    return {
      history: control + tail,
      prefix: after,
    };
  }
  // The two-byte ESC form fits where the consumed code point did. Each replacement
  // glyph takes three bytes, so keep only as many as fit alongside the control and tail.
  const available = maxBytes - historyEncoder.encode(tail).byteLength - control.length;
  return {
    history:
      control + "\ufffd".repeat(Math.min(replacementCount, Math.floor(available / 3))) + tail,
    prefix: after,
  };
}

export function retainedTerminalHistory(
  history: string,
  maxBytes: number,
  initialState = TERMINAL_SEQUENCE_GROUND,
): string {
  return cutTerminalHistory(history, maxBytes, {
    ...INITIAL_TERMINAL_REPLAY_STATE,
    sequenceState: initialState,
  }).history;
}

type TerminalModeSnapshot = Pick<
  TerminalSessionSnapshot,
  "historyModes" | "historyModeFlags" | "historySavedModes"
>;

export function terminalModeSnapshot(state: TerminalReplayState): TerminalModeSnapshot {
  return {
    ...(state.modes.length > 0 ? { historyModes: state.modes } : {}),
    ...(state.flags.length !== state.modes.length ? { historyModeFlags: state.flags } : {}),
    ...(state.savedModes.length > 0 ? { historySavedModes: state.savedModes } : {}),
  };
}

export function terminalSnapshotState(snapshot: TerminalModeSnapshot): TerminalReplayState {
  const modes = snapshot.historyModes ?? [];
  return {
    sequenceState: TERMINAL_SEQUENCE_GROUND,
    modes,
    flags: snapshot.historyModeFlags ?? modes,
    savedModes: snapshot.historySavedModes ?? [],
  };
}

/** Keep a whole unfinished prefix when possible, or skip its continuation during replay. */
export function retainTerminalSnapshotHistory(
  history: string,
  maxBytes: number,
  initialState: number | TerminalReplayState = INITIAL_TERMINAL_REPLAY_STATE,
): TerminalModeSnapshot &
  Pick<TerminalSessionSnapshot, "history" | "historySequenceState" | "historyModePrefix"> {
  const initial =
    typeof initialState === "number"
      ? {
          ...INITIAL_TERMINAL_REPLAY_STATE,
          sequenceState: initialState,
        }
      : initialState;
  const { history: retained, prefix } = cutTerminalHistory(history, maxBytes, initial);
  const snapshot = {
    history: retained,
    ...terminalModeSnapshot(prefix),
  };
  // A retained ESC starts its own sequence, independently of the discarded prefix.
  if (prefix.sequenceState === TERMINAL_SEQUENCE_GROUND || retained.includes("\u001b")) {
    return snapshot;
  }
  const state = terminalSequenceStateAfter(initial.sequenceState, history);
  if (state === TERMINAL_SEQUENCE_GROUND) return snapshot;
  return {
    ...snapshot,
    historySequenceState: state,
    ...(prefix.modePrefix !== undefined ? { historyModePrefix: prefix.modePrefix } : {}),
  };
}

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
const TerminalColsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
  Schema.isLessThanOrEqualTo(MAX_TERMINAL_COLS),
);
const TerminalRowsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
  Schema.isLessThanOrEqualTo(MAX_TERMINAL_ROWS),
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
  // The viewer joins `snapshotPart` events; without it a snapshot is always one message.
  supportsSnapshotParts: Schema.optional(Schema.Boolean),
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

const TerminalModesSchema = Schema.optional(
  Schema.Array(Schema.Literals(REPLAY_MODES)).check(Schema.isMaxLength(REPLAY_MODES.length)),
);

export const TerminalSessionSnapshot = Schema.Struct({
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
  cwd: Schema.String.check(Schema.isNonEmpty()),
  worktreePath: Schema.NullOr(NonBlankString),
  status: TerminalSessionStatus,
  pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  supportsConditionalWrites: Schema.optional(Schema.Boolean),
  history: Schema.String,
  historyModes: TerminalModesSchema,
  historyModeFlags: TerminalModesSchema,
  historySavedModes: TerminalModesSchema,
  historyModePrefix: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_MODE_PREFIX), Schema.isPattern(/^(?:\?[\d;]*|!|)$/)),
  ),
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
  modeChanges: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(2 * MAX_TERMINAL_MODE_BYTES)),
  ),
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

// The start of the next snapshot's history, sent ahead of it so that one large message does not
// hold up the connection.
const TerminalAttachSnapshotPartEvent = Schema.Struct({
  type: Schema.Literal("snapshotPart"),
  history: Schema.String,
});

export const TerminalAttachStreamEvent = Schema.Union([
  TerminalAttachSnapshotEvent,
  TerminalAttachSnapshotPartEvent,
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
