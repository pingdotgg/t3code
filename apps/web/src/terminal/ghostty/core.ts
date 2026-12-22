import { ghosttyConsumedMods, ghosttyKeyForEvent, ghosttyUnshiftedCodepoint } from "./keyCodes";
import { getKeyboardLayoutMap } from "../../keyboardLayout";
import { GhosttyRuntime, loadGhosttyRuntime } from "./runtime";

const GHOSTTY_SUCCESS = 0;
const GHOSTTY_OUT_OF_SPACE = -3;
// The pinned ABI measures max_scrollback in bytes despite its header saying lines.
// Match Ghostty's default scrollback-limit.
const MAX_SCROLLBACK_BYTES = 10_000_000;
// wasm32 GhosttyTerminalSelectionFormatOptions layout at the pinned libghostty-vt revision.
const SELECTION_FORMAT_OPTIONS_SIZE = 16;
const PALETTE_BYTES = 256 * 3;
// wasm32 size_t.
const USIZE_BYTES = 4;
const SCRATCH_BYTES = 16;
const WRITE_BUFFER_BYTES = 4096;

const RENDER_DATA = {
  cols: 1,
  rows: 2,
  dirty: 3,
  rowIterator: 4,
  background: 5,
  foreground: 6,
  cursor: 7,
  cursorHasValue: 8,
  palette: 9,
  cursorStyle: 10,
  cursorVisible: 11,
  cursorBlinking: 12,
  cursorInViewport: 14,
  cursorX: 15,
  cursorY: 16,
} as const;

const ROW_DATA = {
  dirty: 1,
  raw: 2,
  cells: 3,
} as const;

const CELL_DATA = {
  raw: 1,
  style: 2,
  graphemesLength: 3,
  graphemes: 4,
  background: 5,
  foreground: 6,
  selected: 7,
} as const;

// Optional row_cells_get_multi colors must come last; an unset color stops the query.
const CELL_QUERY = {
  keys: 0,
  values: 20,
  graphemesLength: 40,
  selected: 44,
  background: 48,
  foreground: 52,
  written: 56,
  size: 60,
} as const;

const STYLE_COLOR_TAG = {
  palette: 1,
  rgb: 2,
} as const;

const RAW_CELL_DATA = {
  wide: 3,
} as const;

export const GHOSTTY_CELL_WIDE = {
  narrow: 0,
  wide: 1,
  spacerTail: 2,
  spacerHead: 3,
} as const;

export interface GhosttyColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface GhosttyTheme {
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly cursor: GhosttyColor;
  readonly palette?: readonly GhosttyColor[];
  readonly selectionBackground?: string;
}

export interface GhosttyCell {
  readonly text: string;
  readonly wide: number;
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly invisible: boolean;
  readonly strikethrough: boolean;
  readonly overline: boolean;
  readonly underline: boolean;
  /** Set by SGR 58; underlines otherwise use the foreground. */
  readonly underlineColor?: GhosttyColor;
  readonly selected: boolean;
}

export interface GhosttyRow {
  readonly cells: readonly GhosttyCell[];
  readonly text: string;
  readonly isWrapContinuation: boolean;
  readonly wrapsToNext: boolean;
}

export interface GhosttySnapshot {
  readonly cols: number;
  readonly rows: number;
  readonly foreground: GhosttyColor;
  readonly background: GhosttyColor;
  readonly cursor: GhosttyColor;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorVisible: boolean;
  readonly cursorBlinking: boolean;
  readonly cursorStyle: number;
  readonly dirtyRows: ReadonlySet<number>;
  readonly rowData: readonly GhosttyRow[];
}

export interface GhosttySelectionRange {
  readonly viewport: {
    readonly start: { readonly x: number; readonly y: number };
    readonly end: { readonly x: number; readonly y: number };
  };
  readonly screen: {
    readonly start: { readonly x: number; readonly y: number };
    readonly end: { readonly x: number; readonly y: number };
  };
}

export interface GhosttyScrollbar {
  readonly total: number;
  readonly offset: number;
  readonly len: number;
}

export interface GhosttyPointInput {
  readonly x: number;
  readonly y: number;
  readonly tag?: 1 | 2;
}

export interface GhosttyMouseInput {
  readonly action: "press" | "release" | "motion";
  readonly button: number | null;
  readonly mods: number;
  readonly x: number;
  readonly y: number;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly cols: number;
  readonly rows: number;
  readonly paddingLeft: number;
  readonly paddingRight: number;
  readonly paddingTop: number;
  readonly paddingBottom: number;
  readonly anyButtonPressed: boolean;
}

// Ghostty sends modified F3 as CSI 13;m ~ to stay clear of cursor position reports, but the PTY
// advertises xterm-256color, whose kf15/kf27/... are CSI 1;m R. Terminfo keys only apply in
// keypad-transmit mode (smkx), so that mode marks a terminfo reader; raw parsers never set it.
const MODIFIED_F3 = /^\x1b\[13;(\d+)~$/;
// Ghostty's legacy fixterms encoder sends these chords as CSI-u, which plain shells do not parse.
// Match xterm's control bytes unless an app enabled the Kitty keyboard protocol.
const LEGACY_CTRL_CSI_U = new Map([
  ["\x1b[96;5u", "\x00"], // Ctrl+`
  ["\x1b[64;5u", "\x00"], // Ctrl+@ (Ctrl+Shift+2)
  ["\x1b[105;5u", "\t"], // Ctrl+I
  ["\x1b[73;5u", "\t"], // Ctrl+CapsLock+I
  ["\x1b[109;5u", "\r"], // Ctrl+M
  ["\x1b[77;5u", "\r"], // Ctrl+CapsLock+M
  ["\x1b[91;5u", "\x1b"], // Ctrl+[
]);
/** Mouse report input: UTF-8 text, or one UTF-16 code unit per byte when `binary`. */
interface GhosttyMouseReport {
  readonly data: string;
  readonly binary: boolean;
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

// Legacy X10 reports can contain bytes above 0x7f that are not valid UTF-8.
function mouseReport(bytes: Uint8Array): GhosttyMouseReport {
  try {
    return { data: strictDecoder.decode(bytes), binary: false };
  } catch {
    return { data: String.fromCharCode(...bytes), binary: true };
  }
}

// The encoder only takes whole-pixel cells, so cell reports rescale the pointer onto that grid.
function encoderAxis(
  position: number,
  screen: number,
  cell: number,
  cells: number,
  paddingStart: number,
  paddingEnd: number,
  pixelReports: boolean,
) {
  const wholeCell = Math.max(1, Math.round(cell));
  if (pixelReports) {
    return { position, screen, cell: wholeCell, paddingStart, paddingEnd };
  }
  const scale = wholeCell / cell;
  const start = Math.round(paddingStart);
  // Use the known cell count: deriving it from padding arithmetic can drop the last cell.
  const grid = Math.min(cells, Math.floor((screen - paddingStart - paddingEnd) / cell)) * wholeCell;
  // Space past the grid (a narrower shared PTY) is padding, so clicks there clamp to the edge.
  const end = Math.max(Math.round(paddingEnd), Math.ceil((screen - paddingStart) * scale) - grid);
  return {
    position: Math.max(0, start + (position - paddingStart) * scale),
    screen: start + grid + end,
    cell: wholeCell,
    paddingStart: start,
    paddingEnd: end,
  };
}

function blend(foreground: GhosttyColor, background: GhosttyColor): GhosttyColor {
  const channel = (front: number, back: number) => Math.floor((front * 155 + back * 100) / 255);
  return {
    r: channel(foreground.r, background.r),
    g: channel(foreground.g, background.g),
    b: channel(foreground.b, background.b),
  };
}

function sameColor(left: GhosttyColor, right: GhosttyColor): boolean {
  return left.r === right.r && left.g === right.g && left.b === right.b;
}

/** Bounds String.fromCodePoint arguments for cells with enormous combining-mark sequences. */
export function ghosttyCellText(
  codepointView: DataView,
  graphemeLength: number,
  byteOffset = 0,
): string {
  if (graphemeLength === 1) return String.fromCodePoint(codepointView.getUint32(byteOffset, true));
  const CHUNK_SIZE = 4_096;
  let text = "";
  for (let start = 0; start < graphemeLength; start += CHUNK_SIZE) {
    const count = Math.min(CHUNK_SIZE, graphemeLength - start);
    const codes = new Array<number>(count);
    for (let index = 0; index < count; index += 1) {
      codes[index] = codepointView.getUint32(byteOffset + (start + index) * 4, true);
    }
    text += String.fromCodePoint(...codes);
  }
  return text;
}

// While a synchronized frame is open, observe Ghostty before any escape
// that could reopen it. Plain SGR, CUP, EL and CHA only change color or
// cursor/cell state. An incomplete or unfamiliar escape keeps the old check.
function nextSynchronizedBoundary(bytes: Uint8Array, start: number): number {
  let escape = bytes.indexOf(0x1b, start);
  while (escape !== -1 && bytes[escape + 1] === 0x5b) {
    let index = escape + 2;
    while (index < bytes.length) {
      const byte = bytes[index]!;
      if ((byte < 0x30 || byte > 0x39) && byte !== 0x3b) break;
      index += 1;
    }
    const final = bytes[index];
    if (final !== 0x6d && final !== 0x48 && final !== 0x4b && final !== 0x47) break;
    escape = bytes.indexOf(0x1b, index + 1);
  }
  return escape;
}

export class GhosttyTerminalCore {
  private readonly runtime: GhosttyRuntime;
  private terminalSlot = 0;
  private terminal = 0;
  private renderStateSlot = 0;
  private renderState = 0;
  private rowIteratorSlot = 0;
  private rowCellsSlot = 0;
  private keyEncoderSlot = 0;
  private keyEncoder = 0;
  private keyEventSlot = 0;
  private keyEvent = 0;
  private mouseEncoderSlot = 0;
  private mouseEncoder = 0;
  private mouseEventSlot = 0;
  private mouseEvent = 0;
  private writeBuffer = 0;
  private ptyWriterId = 0;
  private ptyWriter: ((data: string) => void) | null = null;
  private selectionBuffer = 0;
  private scratch = 0;
  private graphemes = 0;
  private graphemeCapacity = 0;
  private style = 0;
  private pointStorage = 0;
  private cellQuery = 0;
  private scrollRequest = 0;
  private scrollbar = 0;
  private rows: GhosttyRow[] = [];
  // Read at most once per snapshot, only when a dirty cell names a palette underline color.
  private palette: Uint8Array | null = null;
  // Defaults the cached rows resolved; Ghostty marks no row dirty when OSC 10/11 change them.
  private rowColors: Pick<GhosttySnapshot, "foreground" | "background"> | null = null;
  private disposed = false;

  private constructor(runtime: GhosttyRuntime) {
    this.runtime = runtime;
  }

  static async create(
    cols: number,
    rows: number,
    cellWidth: number,
    cellHeight: number,
    theme: GhosttyTheme,
    onPtyData: (data: string) => void,
  ): Promise<GhosttyTerminalCore> {
    const core = new GhosttyTerminalCore(await loadGhosttyRuntime());
    try {
      core.initialize(cols, rows, cellWidth, cellHeight, theme, onPtyData);
      return core;
    } catch (error) {
      core.dispose();
      throw error;
    }
  }

  private initialize(
    cols: number,
    rows: number,
    cellWidth: number,
    cellHeight: number,
    theme: GhosttyTheme,
    onPtyData: (data: string) => void,
  ): void {
    const optionsSize = this.runtime.layout("GhosttyTerminalOptions").size;
    const options = this.runtime.alloc(optionsSize);
    this.runtime.setField(options, "GhosttyTerminalOptions", "cols", cols);
    this.runtime.setField(options, "GhosttyTerminalOptions", "rows", rows);
    this.runtime.setField(
      options,
      "GhosttyTerminalOptions",
      "max_scrollback",
      MAX_SCROLLBACK_BYTES,
    );
    this.terminalSlot = this.runtime.allocOpaque();
    const terminalResult = this.runtime.call("ghostty_terminal_new", 0, this.terminalSlot, options);
    this.runtime.free(options, optionsSize);
    this.assertSuccess("ghostty_terminal_new", terminalResult);
    this.terminal = this.runtime.readPointer(this.terminalSlot);
    this.applyDefaultCursorBlink();
    this.ptyWriter = onPtyData;
    this.ptyWriterId = this.runtime.attachPtyWriter(this.terminal, onPtyData);

    this.renderStateSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_render_state_new",
      this.runtime.call("ghostty_render_state_new", 0, this.renderStateSlot),
    );
    this.renderState = this.runtime.readPointer(this.renderStateSlot);

    this.rowIteratorSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_render_state_row_iterator_new",
      this.runtime.call("ghostty_render_state_row_iterator_new", 0, this.rowIteratorSlot),
    );
    this.rowCellsSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_render_state_row_cells_new",
      this.runtime.call("ghostty_render_state_row_cells_new", 0, this.rowCellsSlot),
    );

    this.keyEncoderSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_key_encoder_new",
      this.runtime.call("ghostty_key_encoder_new", 0, this.keyEncoderSlot),
    );
    this.keyEncoder = this.runtime.readPointer(this.keyEncoderSlot);
    this.keyEventSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_key_event_new",
      this.runtime.call("ghostty_key_event_new", 0, this.keyEventSlot),
    );
    this.keyEvent = this.runtime.readPointer(this.keyEventSlot);

    this.mouseEncoderSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_mouse_encoder_new",
      this.runtime.call("ghostty_mouse_encoder_new", 0, this.mouseEncoderSlot),
    );
    this.mouseEncoder = this.runtime.readPointer(this.mouseEncoderSlot);
    this.mouseEventSlot = this.runtime.allocOpaque();
    this.assertSuccess(
      "ghostty_mouse_event_new",
      this.runtime.call("ghostty_mouse_event_new", 0, this.mouseEventSlot),
    );
    this.mouseEvent = this.runtime.readPointer(this.mouseEventSlot);

    this.scratch = this.runtime.alloc(SCRATCH_BYTES);
    this.pointStorage = this.runtime.alloc(this.runtime.layout("GhosttyPoint").size);
    const styleSize = this.runtime.layout("GhosttyStyle").size;
    this.style = this.runtime.alloc(styleSize);
    this.runtime.setField(this.style, "GhosttyStyle", "size", styleSize);
    this.cellQuery = this.runtime.alloc(CELL_QUERY.size);
    const queryView = this.runtime.memoryDataView();
    const cellFields = [
      [CELL_DATA.style, this.style],
      [CELL_DATA.graphemesLength, this.cellQuery + CELL_QUERY.graphemesLength],
      [CELL_DATA.selected, this.cellQuery + CELL_QUERY.selected],
      [CELL_DATA.background, this.cellQuery + CELL_QUERY.background],
      [CELL_DATA.foreground, this.cellQuery + CELL_QUERY.foreground],
    ] as const;
    for (const [index, [key, pointer]] of cellFields.entries()) {
      queryView.setUint32(this.cellQuery + CELL_QUERY.keys + index * 4, key, true);
      queryView.setUint32(this.cellQuery + CELL_QUERY.values + index * 4, pointer, true);
    }
    this.scrollbar = this.runtime.alloc(this.runtime.layout("GhosttyTerminalScrollbar").size);
    this.setTheme(theme);
    this.resize(cols, rows, cellWidth, cellHeight);
  }

  write(data: string | Uint8Array, onSynchronizedOutputEnd?: () => void): void {
    this.ensureActive();
    // At most three UTF-8 bytes per UTF-16 unit. Keep split synchronized
    // writes on the path whose source cannot detach during WASM memory growth.
    if (
      typeof data === "string" &&
      !onSynchronizedOutputEnd &&
      data.length * 3 <= WRITE_BUFFER_BYTES
    ) {
      if (!data.length) return;
      const pointer = this.writeBuffer || this.runtime.alloc(WRITE_BUFFER_BYTES);
      this.writeBuffer = 0; // A PTY reply may reenter write or dispose the core.
      try {
        const target = this.runtime.bytes(pointer, WRITE_BUFFER_BYTES);
        const { written } = encoder.encodeInto(data, target);
        this.runtime.call("ghostty_terminal_vt_write", this.terminal, pointer, written);
      } finally {
        if (this.disposed || this.writeBuffer) this.runtime.free(pointer, WRITE_BUFFER_BYTES);
        else this.writeBuffer = pointer;
      }
      return;
    }
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    if (bytes.length === 0) return;
    const pointer = this.runtime.alloc(bytes.length);
    this.runtime.bytes(pointer, bytes.length).set(bytes);
    // An existing render deadline belongs to one group. Observe Ghostty before
    // the next escape can reopen it; Ghostty still parses OSC/DCS and split VT
    // sequences itself. Once that group ends, the remaining bytes can be batched.
    let synchronized = onSynchronizedOutputEnd !== undefined && this.isSynchronizedOutput();
    try {
      for (let start = 0; start < bytes.length;) {
        const nextEscape = synchronized ? nextSynchronizedBoundary(bytes, start + 1) : -1;
        const end = nextEscape === -1 ? bytes.length : nextEscape;
        this.runtime.call("ghostty_terminal_vt_write", this.terminal, pointer + start, end - start);
        start = end;
        if (synchronized && !this.isSynchronizedOutput()) {
          synchronized = false;
          onSynchronizedOutputEnd?.();
        }
      }
    } finally {
      this.runtime.free(pointer, bytes.length);
    }
  }

  resetAndWrite(data: string): void {
    this.ensureActive();
    this.runtime.call("ghostty_terminal_reset", this.terminal);
    // RIS restores the built-in steady cursor; reapply the embedder default before replay.
    this.applyDefaultCursorBlink();
    this.rows = [];
    if (data.length === 0) return;
    const writer = this.ptyWriter;
    if (this.ptyWriterId !== 0) {
      this.runtime.detachPtyWriter(this.terminal, this.ptyWriterId);
      this.ptyWriterId = 0;
    }
    try {
      this.write(data);
    } finally {
      if (writer !== null && !this.disposed) {
        this.ptyWriterId = this.runtime.attachPtyWriter(this.terminal, writer);
      }
    }
  }

  resize(cols: number, rows: number, cellWidth: number, cellHeight: number): void {
    this.ensureActive();
    this.assertSuccess(
      "ghostty_terminal_resize",
      this.runtime.call(
        "ghostty_terminal_resize",
        this.terminal,
        Math.max(1, Math.min(65_535, cols)),
        Math.max(1, Math.min(65_535, rows)),
        Math.max(1, Math.round(cellWidth)),
        Math.max(1, Math.round(cellHeight)),
      ),
    );
  }

  // Option 23 sets blink on startup and DECSCUSR reset; explicit DECSCUSR or DEC mode 12 still wins.
  private applyDefaultCursorBlink(): void {
    const blink = this.runtime.alloc(1);
    this.runtime.bytes(blink, 1)[0] = 1;
    this.runtime.call("ghostty_terminal_set", this.terminal, 23, blink);
    this.runtime.free(blink, 1);
  }

  setTheme(theme: GhosttyTheme): void {
    this.ensureActive();
    const color = this.runtime.alloc(3);
    for (const [option, value] of [
      [11, theme.foreground],
      [12, theme.background],
      [13, theme.cursor],
    ] as const) {
      this.runtime.bytes(color, 3).set([value.r, value.g, value.b]);
      this.runtime.call("ghostty_terminal_set", this.terminal, option, color);
    }
    this.runtime.free(color, 3);
    if (theme.palette) this.setPalette(theme.palette);
  }

  private setPalette(colors: readonly GhosttyColor[]): void {
    const palette = this.runtime.alloc(PALETTE_BYTES);
    this.runtime.call("ghostty_terminal_get", this.terminal, 25, palette);
    const bytes = this.runtime.bytes(palette, PALETTE_BYTES);
    colors.slice(0, 16).forEach((color, index) => {
      bytes.set([color.r, color.g, color.b], index * 3);
    });
    this.runtime.call("ghostty_terminal_set", this.terminal, 14, palette);
    this.runtime.free(palette, PALETTE_BYTES);
  }

  scroll(deltaRows: number): void {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttyTerminalScrollViewport");
    const scroll = (this.scrollRequest ||= this.runtime.alloc(layout.size));
    this.runtime.setField(scroll, "GhosttyTerminalScrollViewport", "tag", 2);
    const value = layout.fields.value!;
    this.runtime.memoryDataView().setInt32(scroll + value.offset, deltaRows, true);
    this.runtime.call("ghostty_terminal_scroll_viewport", this.terminal, scroll);
  }

  scrollToBottom(): void {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttyTerminalScrollViewport");
    const scroll = (this.scrollRequest ||= this.runtime.alloc(layout.size));
    this.runtime.setField(scroll, "GhosttyTerminalScrollViewport", "tag", 1);
    this.runtime.call("ghostty_terminal_scroll_viewport", this.terminal, scroll);
  }

  isViewportActive(): boolean {
    this.ensureActive();
    this.runtime.bytes(this.scratch, 1)[0] = 0;
    return (
      this.runtime.call("ghostty_terminal_get", this.terminal, 32, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.bytes(this.scratch, 1)[0] !== 0
    );
  }

  scrollbarState(): GhosttyScrollbar | null {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttyTerminalScrollbar");
    this.runtime.bytes(this.scrollbar, layout.size).fill(0);
    if (
      this.runtime.call("ghostty_terminal_get", this.terminal, 9, this.scrollbar) !==
      GHOSTTY_SUCCESS
    ) {
      return null;
    }
    return {
      total: this.runtime.readField(this.scrollbar, "GhosttyTerminalScrollbar", "total"),
      offset: this.runtime.readField(this.scrollbar, "GhosttyTerminalScrollbar", "offset"),
      len: this.runtime.readField(this.scrollbar, "GhosttyTerminalScrollbar", "len"),
    };
  }

  isMouseTracking(): boolean {
    this.ensureActive();
    this.runtime.bytes(this.scratch, 1)[0] = 0;
    return (
      this.runtime.call("ghostty_terminal_get", this.terminal, 11, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.bytes(this.scratch, 1)[0] !== 0
    );
  }

  isMouseAnyEventTracking(): boolean {
    this.ensureActive();
    return this.modeEnabled(1003);
  }

  isSynchronizedOutput(): boolean {
    this.ensureActive();
    return this.modeEnabled(2026);
  }

  endSynchronizedOutput(): void {
    this.ensureActive();
    this.assertSuccess(
      "ghostty_terminal_mode_set",
      this.runtime.call("ghostty_terminal_mode_set", this.terminal, 2026, 0),
    );
  }

  isAlternateScreen(): boolean {
    this.ensureActive();
    this.runtime.bytes(this.scratch, 4).fill(0);
    return (
      this.runtime.call("ghostty_terminal_get", this.terminal, 6, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.view(this.scratch, 4).getUint32(0, true) === 1
    );
  }

  isApplicationCursorKeys(): boolean {
    this.ensureActive();
    return this.modeEnabled(1);
  }

  encodeKey(event: KeyboardEvent, action: "press" | "release" = "press"): string {
    this.ensureActive();
    // Only Kitty's report-event-types flag enables release reports. Read it
    // on every keyup so a program can change modes between press and release.
    if (action === "release" && (this.kittyKeyboardFlags() & 2) === 0) return "";
    this.runtime.call("ghostty_key_encoder_setopt_from_terminal", this.keyEncoder, this.terminal);
    this.runtime.call(
      "ghostty_key_event_set_action",
      this.keyEvent,
      action === "release" ? 0 : event.repeat ? 2 : 1,
    );
    this.runtime.call("ghostty_key_event_set_key", this.keyEvent, ghosttyKeyForEvent(event));
    const mods =
      (event.shiftKey ? 1 : 0) |
      (event.ctrlKey ? 1 << 1 : 0) |
      (event.altKey ? 1 << 2 : 0) |
      (event.metaKey ? 1 << 3 : 0) |
      (event.getModifierState("CapsLock") ? 1 << 4 : 0) |
      (event.getModifierState("NumLock") ? 1 << 5 : 0);
    this.runtime.call("ghostty_key_event_set_mods", this.keyEvent, mods);
    this.runtime.call(
      "ghostty_key_event_set_consumed_mods",
      this.keyEvent,
      ghosttyConsumedMods(event),
    );
    this.runtime.call("ghostty_key_event_set_composing", this.keyEvent, event.isComposing ? 1 : 0);
    this.runtime.call(
      "ghostty_key_event_set_unshifted_codepoint",
      this.keyEvent,
      ghosttyUnshiftedCodepoint(event, getKeyboardLayoutMap()),
    );

    const text = [...event.key].length === 1 ? event.key : "";
    // Scratch holds up to four UTF-8 bytes for a single Unicode code point
    // and the wasm32 byte count until encode returns.
    const textPointer = this.scratch;
    const length = text ? encoder.encodeInto(text, this.runtime.bytes(textPointer, 4)).written : 0;
    this.runtime.call(
      "ghostty_key_event_set_utf8",
      this.keyEvent,
      length ? textPointer : 0,
      length,
    );
    const written = this.scratch + 12;
    this.runtime.memoryDataView().setUint32(written, 0, true);
    const encoded = decoder.decode(
      this.encodeOutput(written, (output, outputSize) =>
        this.runtime.call(
          "ghostty_key_encoder_encode",
          this.keyEncoder,
          this.keyEvent,
          output,
          outputSize,
          written,
        ),
      ),
    );
    // With Caps Lock on, Ghostty can report Ctrl+Shift+I and Ctrl+Shift+M without the Shift modifier.
    const legacy = LEGACY_CTRL_CSI_U.get(encoded);
    if (
      legacy !== undefined &&
      !event.metaKey &&
      !(event.shiftKey && /^[im]$/i.test(event.key)) &&
      this.kittyKeyboardFlags() === 0
    )
      return legacy;
    return MODIFIED_F3.test(encoded) && this.modeEnabled(66) && this.kittyKeyboardFlags() === 0
      ? encoded.replace(MODIFIED_F3, "\x1b[1;$1R")
      : encoded;
  }

  encodePaste(data: string): string {
    this.ensureActive();
    // Windows clipboards hold CRLF; Ghostty maps each \r and \n to Enter, doubling every line break.
    const input = encoder.encode(data.replace(/\r\n/g, "\n"));
    if (input.length === 0) return "";
    const inputPointer = this.runtime.alloc(input.length);
    this.runtime.bytes(inputPointer, input.length).set(input);
    const bracketed = this.modeEnabled(2004);
    const written = this.runtime.call("ghostty_wasm_alloc_usize");
    // A normal paste fits in its UTF-8 byte length plus the two bracket
    // markers. Keep the ABI's size retry for any larger encoding.
    const capacity = input.length + (bracketed ? 12 : 0);
    const buffer = this.runtime.alloc(capacity);
    const sizeResult = this.runtime.call(
      "ghostty_paste_encode",
      inputPointer,
      input.length,
      bracketed ? 1 : 0,
      buffer,
      capacity,
      written,
    );
    const outputSize = this.runtime.readPointer(written);
    let encoded =
      sizeResult === GHOSTTY_SUCCESS ? decoder.decode(this.runtime.bytes(buffer, outputSize)) : "";
    this.runtime.free(buffer, capacity);
    if (sizeResult === GHOSTTY_OUT_OF_SPACE && outputSize > 0) {
      const output = this.runtime.alloc(outputSize);
      const result = this.runtime.call(
        "ghostty_paste_encode",
        inputPointer,
        input.length,
        bracketed ? 1 : 0,
        output,
        outputSize,
        written,
      );
      const outputLength = this.runtime.view(written, 4).getUint32(0, true);
      encoded =
        result === GHOSTTY_SUCCESS ? decoder.decode(this.runtime.bytes(output, outputLength)) : "";
      this.runtime.free(output, outputSize);
    }
    this.runtime.call("ghostty_wasm_free_usize", written);
    this.runtime.free(inputPointer, input.length);
    return encoded;
  }

  /** Empty unless the program enabled DEC 1004 focus reporting. */
  encodeFocus(focused: boolean): string {
    this.ensureActive();
    if (!this.modeEnabled(1004)) return "";
    // Focus reports are fixed three-byte CSI sequences. Reserve the end
    // of scratch for the wasm32 length and let Ghostty encode directly.
    const capacity = SCRATCH_BYTES - USIZE_BYTES;
    const written = this.scratch + capacity;
    const result = this.runtime.call(
      "ghostty_focus_encode",
      focused ? 0 : 1,
      this.scratch,
      capacity,
      written,
    );
    return result === GHOSTTY_SUCCESS
      ? decoder.decode(this.runtime.bytes(this.scratch, this.runtime.readPointer(written)))
      : "";
  }

  encodeMouse(input: GhosttyMouseInput): GhosttyMouseReport {
    this.ensureActive();
    this.runtime.call(
      "ghostty_mouse_encoder_setopt_from_terminal",
      this.mouseEncoder,
      this.terminal,
    );

    // SGR pixel reports (DEC 1016) must name surface pixels, so they skip the rescale.
    const pixelReports = this.modeEnabled(1016);
    const x = encoderAxis(
      input.x,
      input.screenWidth,
      input.cellWidth,
      input.cols,
      input.paddingLeft,
      input.paddingRight,
      pixelReports,
    );
    const y = encoderAxis(
      input.y,
      input.screenHeight,
      input.cellHeight,
      input.rows,
      input.paddingTop,
      input.paddingBottom,
      pixelReports,
    );

    const sizeLayout = this.runtime.layout("GhosttyMouseEncoderSize");
    const size = this.runtime.alloc(sizeLayout.size);
    for (const [field, value] of [
      ["size", sizeLayout.size],
      ["screen_width", x.screen],
      ["screen_height", y.screen],
      ["cell_width", x.cell],
      ["cell_height", y.cell],
      ["padding_top", y.paddingStart],
      ["padding_bottom", y.paddingEnd],
      ["padding_right", x.paddingEnd],
      ["padding_left", x.paddingStart],
    ] as const) {
      this.runtime.setField(size, "GhosttyMouseEncoderSize", field, Math.max(0, Math.round(value)));
    }
    this.runtime.call("ghostty_mouse_encoder_setopt", this.mouseEncoder, 2, size);
    this.runtime.free(size, sizeLayout.size);

    this.runtime.bytes(this.scratch, 1)[0] = input.anyButtonPressed ? 1 : 0;
    this.runtime.call("ghostty_mouse_encoder_setopt", this.mouseEncoder, 3, this.scratch);
    this.runtime.bytes(this.scratch, 1)[0] = 1;
    this.runtime.call("ghostty_mouse_encoder_setopt", this.mouseEncoder, 4, this.scratch);

    this.runtime.call(
      "ghostty_mouse_event_set_action",
      this.mouseEvent,
      input.action === "press" ? 0 : input.action === "release" ? 1 : 2,
    );
    if (input.button === null) {
      this.runtime.call("ghostty_mouse_event_clear_button", this.mouseEvent);
    } else {
      this.runtime.call("ghostty_mouse_event_set_button", this.mouseEvent, input.button);
    }
    this.runtime.call("ghostty_mouse_event_set_mods", this.mouseEvent, input.mods);
    const positionLayout = this.runtime.layout("GhosttyMousePosition");
    // GhosttyMousePosition is two floats. Keep the wasm32 output length in the final word.
    const position = this.scratch;
    const positionView = this.runtime.view(position, positionLayout.size);
    positionView.setFloat32(positionLayout.fields.x!.offset, x.position, true);
    positionView.setFloat32(positionLayout.fields.y!.offset, y.position, true);
    this.runtime.call("ghostty_mouse_event_set_position", this.mouseEvent, position);

    const written = this.scratch + 12;
    this.runtime.memoryDataView().setUint32(written, 0, true);
    const encoded = this.encodeOutput(written, (output, outputSize) =>
      this.runtime.call(
        "ghostty_mouse_encoder_encode",
        this.mouseEncoder,
        this.mouseEvent,
        output,
        outputSize,
        written,
      ),
    );
    return mouseReport(encoded);
  }

  setSelection(anchor: GhosttyPointInput, end: GhosttyPointInput): void {
    this.ensureActive();
    const selectionLayout = this.runtime.layout("GhosttySelection");
    const gridRefSize = this.runtime.layout("GhosttyGridRef").size;
    const selection = this.runtime.alloc(selectionLayout.size);
    let start = 0;
    let endRef = 0;
    try {
      this.runtime.setField(selection, "GhosttySelection", "size", selectionLayout.size);
      start = this.gridRef(anchor.x, anchor.y, anchor.tag ?? 1);
      endRef = this.gridRef(end.x, end.y, end.tag ?? 1);
      const startField = selectionLayout.fields.start!;
      const endField = selectionLayout.fields.end!;
      this.runtime
        .bytes(selection + startField.offset, startField.size)
        .set(this.runtime.bytes(start, startField.size));
      this.runtime
        .bytes(selection + endField.offset, endField.size)
        .set(this.runtime.bytes(endRef, endField.size));
      this.runtime.call("ghostty_terminal_set", this.terminal, 21, selection);
    } finally {
      this.runtime.free(start, gridRefSize);
      this.runtime.free(endRef, gridRefSize);
      this.runtime.free(selection, selectionLayout.size);
    }
  }

  selectAll(): GhosttySelectionRange["screen"] | null {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttySelection");
    const selection = this.runtime.alloc(layout.size);
    try {
      this.runtime.setField(selection, "GhosttySelection", "size", layout.size);
      if (
        this.runtime.call("ghostty_terminal_select_all", this.terminal, selection) !==
        GHOSTTY_SUCCESS
      ) {
        return null;
      }
      const start = this.pointFromGridRef(selection + layout.fields.start!.offset, 2);
      const end = this.pointFromGridRef(selection + layout.fields.end!.offset, 2);
      if (!start || !end) return null;
      this.runtime.call("ghostty_terminal_set", this.terminal, 21, selection);
      return { start, end };
    } finally {
      this.runtime.free(selection, layout.size);
    }
  }

  selectionRange(): GhosttySelectionRange["screen"] | null {
    this.ensureActive();
    const layout = this.runtime.layout("GhosttySelection");
    const selection = this.selectionBuffer || this.runtime.alloc(layout.size);
    this.selectionBuffer = 0;
    try {
      this.runtime.setField(selection, "GhosttySelection", "size", layout.size);
      if (
        this.runtime.call("ghostty_terminal_get", this.terminal, 31, selection) !== GHOSTTY_SUCCESS
      ) {
        return null;
      }
      const start = this.pointFromGridRef(selection + layout.fields.start!.offset, 2);
      const end = this.pointFromGridRef(selection + layout.fields.end!.offset, 2);
      return start && end ? { start, end } : null;
    } finally {
      if (this.disposed || this.selectionBuffer) this.runtime.free(selection, layout.size);
      else this.selectionBuffer = selection;
    }
  }

  selectWord(col: number, row: number): GhosttySelectionRange | null {
    return this.selectAt(
      "GhosttyTerminalSelectWordOptions",
      "ghostty_terminal_select_word",
      col,
      row,
    );
  }

  selectLine(col: number, row: number): GhosttySelectionRange | null {
    return this.selectAt(
      "GhosttyTerminalSelectLineOptions",
      "ghostty_terminal_select_line",
      col,
      row,
    );
  }

  hyperlinkAt(col: number, row: number): string | null {
    this.ensureActive();
    const ref = this.gridRef(col, row);
    const written = this.runtime.call("ghostty_wasm_alloc_usize");
    const sizeResult = this.runtime.call("ghostty_grid_ref_hyperlink_uri", ref, 0, 0, written);
    const outputSize = this.runtime.view(written, 4).getUint32(0, true);
    let hyperlink: string | null = null;
    if (sizeResult === GHOSTTY_OUT_OF_SPACE && outputSize > 0) {
      const output = this.runtime.alloc(outputSize);
      const result = this.runtime.call(
        "ghostty_grid_ref_hyperlink_uri",
        ref,
        output,
        outputSize,
        written,
      );
      const outputLength = this.runtime.view(written, 4).getUint32(0, true);
      if (result === GHOSTTY_SUCCESS && outputLength > 0) {
        hyperlink = decoder.decode(this.runtime.bytes(output, outputLength));
      }
      this.runtime.free(output, outputSize);
    }
    this.runtime.call("ghostty_wasm_free_usize", written);
    this.runtime.free(ref, this.runtime.layout("GhosttyGridRef").size);
    return hyperlink;
  }

  clearSelection(): void {
    this.ensureActive();
    this.runtime.call("ghostty_terminal_set", this.terminal, 21, 0);
  }

  snapshot(): GhosttySnapshot {
    this.ensureActive();
    this.assertSuccess(
      "ghostty_render_state_update",
      this.runtime.call("ghostty_render_state_update", this.renderState, this.terminal),
    );
    const cols = this.getU16(RENDER_DATA.cols);
    const rowCount = this.getU16(RENDER_DATA.rows);
    const foreground = this.getColor(RENDER_DATA.foreground, { r: 229, g: 231, b: 235 });
    const background = this.getColor(RENDER_DATA.background, { r: 0, g: 0, b: 0 });
    const colorsChanged =
      this.rowColors !== null &&
      (!sameColor(this.rowColors.foreground, foreground) ||
        !sameColor(this.rowColors.background, background));
    this.rowColors = { foreground, background };
    const dirty = colorsChanged ? 2 : this.getU32(RENDER_DATA.dirty);
    const cursorHasValue = this.getBool(RENDER_DATA.cursorHasValue);
    const cursor = cursorHasValue ? this.getColor(RENDER_DATA.cursor, foreground) : foreground;
    const cursorInViewport = this.getBool(RENDER_DATA.cursorInViewport);
    const cursorVisible = this.getBool(RENDER_DATA.cursorVisible) && cursorInViewport;
    const cursorX = cursorInViewport ? this.getU16(RENDER_DATA.cursorX) : -1;
    const cursorY = cursorInViewport ? this.getU16(RENDER_DATA.cursorY) : -1;

    if (dirty === 2 && (this.rows.length !== rowCount || this.rows[0]?.cells.length !== cols)) {
      // Every row will be replaced below. Avoid constructing a throwaway
      // empty cell for every position on initial paint and resize.
      this.rows = [];
    } else if (
      this.rows.length !== rowCount ||
      this.rows.some((row) => row.cells.length !== cols)
    ) {
      this.rows = Array.from({ length: rowCount }, () => ({
        cells: Array.from({ length: cols }, () => this.emptyCell(foreground, background)),
        text: "",
        isWrapContinuation: false,
        wrapsToNext: false,
      }));
    }

    const dirtyRows = new Set<number>();
    this.palette = null;
    if (dirty !== 0) {
      this.assertSuccess(
        "ghostty_render_state_get(row iterator)",
        this.runtime.call(
          "ghostty_render_state_get",
          this.renderState,
          RENDER_DATA.rowIterator,
          this.rowIteratorSlot,
        ),
      );
      const iterator = this.runtime.readPointer(this.rowIteratorSlot);
      let rowIndex = 0;
      while (
        rowIndex < rowCount &&
        this.runtime.call("ghostty_render_state_row_iterator_next", iterator) !== 0
      ) {
        const rowDirty = dirty === 2 || this.getRowBool(iterator, ROW_DATA.dirty);
        if (rowDirty) {
          this.rows[rowIndex] = this.readRow(iterator, cols, foreground, background);
          dirtyRows.add(rowIndex);
          this.runtime.memoryBytes()[this.scratch] = 0;
          this.runtime.call("ghostty_render_state_row_set", iterator, 0, this.scratch);
        }
        rowIndex += 1;
      }
      while (this.rows.length < rowCount) {
        this.rows.push({
          cells: Array.from({ length: cols }, () => this.emptyCell(foreground, background)),
          text: "",
          isWrapContinuation: false,
          wrapsToNext: false,
        });
      }
      this.runtime.memoryDataView().setUint32(this.scratch, 0, true);
      this.runtime.call("ghostty_render_state_set", this.renderState, 0, this.scratch);
    }

    return {
      cols,
      rows: rowCount,
      foreground,
      background,
      cursor,
      cursorX,
      cursorY,
      cursorVisible,
      cursorBlinking: this.getBool(RENDER_DATA.cursorBlinking),
      cursorStyle: this.getU32(RENDER_DATA.cursorStyle),
      dirtyRows,
      rowData: this.rows,
    };
  }

  /** With `unwrap` off, each soft-wrapped row is its own line. */
  selectionText({ unwrap = true }: { unwrap?: boolean } = {}): string {
    this.ensureActive();
    const options = this.runtime.alloc(SELECTION_FORMAT_OPTIONS_SIZE);
    const optionsView = this.runtime.view(options, SELECTION_FORMAT_OPTIONS_SIZE);
    optionsView.setUint32(0, SELECTION_FORMAT_OPTIONS_SIZE, true);
    optionsView.setUint32(4, 0, true);
    optionsView.setUint8(8, unwrap ? 1 : 0);
    optionsView.setUint8(9, 1);
    optionsView.setUint32(12, 0, true);
    const written = this.runtime.call("ghostty_wasm_alloc_usize");
    try {
      // Let Ghostty grow the output as it formats instead of walking the
      // entire selection once to size it and a second time to fill it.
      const result = this.runtime.call(
        "ghostty_terminal_selection_format_alloc",
        this.terminal,
        0,
        options,
        this.scratch,
        written,
      );
      if (result !== GHOSTTY_SUCCESS) return "";
      const output = this.runtime.readPointer(this.scratch);
      const length = this.runtime.readPointer(written);
      if (output === 0) return "";
      try {
        return decoder.decode(this.runtime.bytes(output, length));
      } finally {
        this.runtime.call("ghostty_free", 0, output, length);
      }
    } finally {
      this.runtime.call("ghostty_wasm_free_usize", written);
      this.runtime.free(options, SELECTION_FORMAT_OPTIONS_SIZE);
    }
  }

  viewportPointToScreen(col: number, row: number): { x: number; y: number } | null {
    return this.convertPoint(col, row, 1, 2);
  }

  screenPointToViewport(col: number, row: number): { x: number; y: number } | null {
    return this.convertPoint(col, row, 2, 1);
  }

  private convertPoint(
    col: number,
    row: number,
    fromTag: 1 | 2,
    toTag: 1 | 2,
  ): { x: number; y: number } | null {
    this.ensureActive();
    const ref = this.gridRef(col, row, fromTag);
    const point = this.pointFromGridRef(ref, toTag);
    this.runtime.free(ref, this.runtime.layout("GhosttyGridRef").size);
    return point;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.writeBuffer) this.runtime.free(this.writeBuffer, WRITE_BUFFER_BYTES);
    if (this.mouseEvent) this.runtime.call("ghostty_mouse_event_free", this.mouseEvent);
    if (this.mouseEncoder) this.runtime.call("ghostty_mouse_encoder_free", this.mouseEncoder);
    if (this.keyEvent) this.runtime.call("ghostty_key_event_free", this.keyEvent);
    if (this.keyEncoder) this.runtime.call("ghostty_key_encoder_free", this.keyEncoder);
    if (this.rowCellsSlot) {
      const cells = this.runtime.readPointer(this.rowCellsSlot);
      if (cells) this.runtime.call("ghostty_render_state_row_cells_free", cells);
    }
    if (this.rowIteratorSlot) {
      const iterator = this.runtime.readPointer(this.rowIteratorSlot);
      if (iterator) this.runtime.call("ghostty_render_state_row_iterator_free", iterator);
    }
    if (this.pointStorage)
      this.runtime.free(this.pointStorage, this.runtime.layout("GhosttyPoint").size);
    if (this.renderState) this.runtime.call("ghostty_render_state_free", this.renderState);
    if (this.terminal) {
      if (this.ptyWriterId) this.runtime.detachPtyWriter(this.terminal, this.ptyWriterId);
      this.runtime.call("ghostty_terminal_free", this.terminal);
    }
    if (this.style) this.runtime.free(this.style, this.runtime.layout("GhosttyStyle").size);
    if (this.cellQuery) this.runtime.free(this.cellQuery, CELL_QUERY.size);
    if (this.scrollbar) {
      this.runtime.free(this.scrollbar, this.runtime.layout("GhosttyTerminalScrollbar").size);
    }
    if (this.scrollRequest) {
      this.runtime.free(
        this.scrollRequest,
        this.runtime.layout("GhosttyTerminalScrollViewport").size,
      );
    }
    if (this.selectionBuffer)
      this.runtime.free(this.selectionBuffer, this.runtime.layout("GhosttySelection").size);
    if (this.scratch) this.runtime.free(this.scratch, SCRATCH_BYTES);
    if (this.graphemes) this.runtime.free(this.graphemes, this.graphemeCapacity);
    for (const slot of [
      this.mouseEventSlot,
      this.mouseEncoderSlot,
      this.keyEventSlot,
      this.keyEncoderSlot,
      this.rowCellsSlot,
      this.rowIteratorSlot,
      this.renderStateSlot,
      this.terminalSlot,
    ]) {
      this.runtime.freeOpaque(slot);
    }
  }

  private kittyKeyboardFlags(): number {
    this.runtime.bytes(this.scratch, 1)[0] = 0;
    this.runtime.call("ghostty_terminal_get", this.terminal, 8, this.scratch);
    return this.runtime.bytes(this.scratch, 1)[0]!;
  }

  /** Reads a DEC private mode; an unknown mode reads as off. */
  private modeEnabled(mode: number): boolean {
    this.runtime.bytes(this.scratch, 1)[0] = 0;
    return (
      this.runtime.call("ghostty_terminal_mode_get", this.terminal, mode, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.bytes(this.scratch, 1)[0] !== 0
    );
  }

  private encodeOutput(
    written: number,
    encode: (output: number, outputSize: number) => number,
  ): Uint8Array {
    const sizeResult = encode(0, 0);
    const outputSize = this.runtime.view(written, 4).getUint32(0, true);
    if (sizeResult === GHOSTTY_SUCCESS && outputSize === 0) return new Uint8Array();
    if (sizeResult !== GHOSTTY_OUT_OF_SPACE || outputSize === 0) return new Uint8Array();

    const output = this.runtime.alloc(outputSize);
    const result = encode(output, outputSize);
    const outputLength = this.runtime.view(written, 4).getUint32(0, true);
    const encoded =
      result === GHOSTTY_SUCCESS
        ? this.runtime.bytes(output, outputLength).slice()
        : new Uint8Array();
    this.runtime.free(output, outputSize);
    return encoded;
  }

  private readRow(
    iterator: number,
    cols: number,
    defaultForeground: GhosttyColor,
    defaultBackground: GhosttyColor,
  ): GhosttyRow {
    this.assertSuccess(
      "ghostty_render_state_row_get(raw)",
      this.runtime.call("ghostty_render_state_row_get", iterator, ROW_DATA.raw, this.scratch),
    );
    const rawRow = this.runtime.memoryDataView().getBigUint64(this.scratch, true);
    this.runtime.memoryBytes()[this.scratch + 8] = 0;
    this.assertSuccess(
      "ghostty_row_get(wrap continuation)",
      this.runtime.call("ghostty_row_get", rawRow, 2, this.scratch + 8),
    );
    const isWrapContinuation = this.runtime.memoryBytes()[this.scratch + 8] !== 0;
    this.runtime.memoryBytes()[this.scratch + 8] = 0;
    this.assertSuccess(
      "ghostty_row_get(wrap)",
      this.runtime.call("ghostty_row_get", rawRow, 1, this.scratch + 8),
    );
    const wrapsToNext = this.runtime.memoryBytes()[this.scratch + 8] !== 0;

    this.assertSuccess(
      "ghostty_render_state_row_get(cells)",
      this.runtime.call(
        "ghostty_render_state_row_get",
        iterator,
        ROW_DATA.cells,
        this.rowCellsSlot,
      ),
    );
    const cellsIterator = this.runtime.readPointer(this.rowCellsSlot);
    const { size: styleSize, fields: styleFields } = this.runtime.layout("GhosttyStyle");
    const cellsNext = this.runtime.fn("ghostty_render_state_row_cells_next");
    const cellsGetMulti = this.runtime.fn("ghostty_render_state_row_cells_get_multi");
    const cellsGet = this.runtime.fn("ghostty_render_state_row_cells_get");
    const cells: GhosttyCell[] = [];
    while (cells.length < cols && cellsNext(cellsIterator) !== 0) {
      this.runtime.memoryBytes().fill(0, this.style, this.style + styleSize);
      this.runtime.setField(this.style, "GhosttyStyle", "size", styleSize);
      const result = cellsGetMulti(
        cellsIterator,
        5,
        this.cellQuery + CELL_QUERY.keys,
        this.cellQuery + CELL_QUERY.values,
        this.cellQuery + CELL_QUERY.written,
      );
      const queryView = this.runtime.memoryDataView();
      const written = queryView.getUint32(this.cellQuery + CELL_QUERY.written, true);
      if (written < 3) this.assertSuccess("ghostty_render_state_row_cells_get_multi", result);
      const graphemeLength = queryView.getUint32(this.cellQuery + CELL_QUERY.graphemesLength, true);
      const selected = queryView.getUint8(this.cellQuery + CELL_QUERY.selected) !== 0;
      let background =
        written >= 4 ? this.readColor(this.cellQuery + CELL_QUERY.background) : defaultBackground;
      let foreground =
        written === 5
          ? this.readColor(this.cellQuery + CELL_QUERY.foreground)
          : written === 3
            ? this.getCellColor(cellsGet, cellsIterator, CELL_DATA.foreground, defaultForeground)
            : defaultForeground;
      let text = "";
      if (graphemeLength > 0) {
        const bufferSize = graphemeLength * 4;
        if (bufferSize > this.graphemeCapacity) {
          const capacity = Math.max(bufferSize, this.graphemeCapacity * 2);
          const buffer = this.runtime.alloc(capacity);
          this.runtime.free(this.graphemes, this.graphemeCapacity);
          this.graphemes = buffer;
          this.graphemeCapacity = capacity;
        }
        if (cellsGet(cellsIterator, CELL_DATA.graphemes, this.graphemes) === GHOSTTY_SUCCESS) {
          // Byte allocations need not be 4-byte aligned; use DataView instead of Uint32Array.
          text = ghosttyCellText(this.runtime.memoryDataView(), graphemeLength, this.graphemes);
        }
      }
      let wide = 0;
      // A wrap spacer in the final column can follow a spacer tail.
      if (text.length === 0 && (cells.at(-1)?.text.length || cells.length === cols - 1)) {
        this.assertSuccess(
          "ghostty_render_state_row_cells_get(raw)",
          cellsGet(cellsIterator, CELL_DATA.raw, this.scratch),
        );
        const rawCell = this.runtime.memoryDataView().getBigUint64(this.scratch, true);
        this.runtime.memoryDataView().setUint32(this.scratch + 8, 0, true);
        this.assertSuccess(
          "ghostty_cell_get(wide)",
          this.runtime.call("ghostty_cell_get", rawCell, RAW_CELL_DATA.wide, this.scratch + 8),
        );
        wide = this.runtime.memoryDataView().getUint32(this.scratch + 8, true);
      }
      // Read the style after allocation and ABI calls, which can grow WASM memory.
      const styleView = this.runtime.memoryDataView();
      if (styleView.getUint8(this.style + styleFields.inverse!.offset) !== 0) {
        [foreground, background] = [background, foreground];
      }
      if (styleView.getUint8(this.style + styleFields.faint!.offset) !== 0) {
        foreground = blend(foreground, background);
      }
      const bold = styleView.getUint8(this.style + styleFields.bold!.offset) !== 0;
      const italic = styleView.getUint8(this.style + styleFields.italic!.offset) !== 0;
      const invisible = styleView.getUint8(this.style + styleFields.invisible!.offset) !== 0;
      const strikethrough =
        styleView.getUint8(this.style + styleFields.strikethrough!.offset) !== 0;
      const overline = styleView.getUint8(this.style + styleFields.overline!.offset) !== 0;
      const underline = styleView.getInt32(this.style + styleFields.underline!.offset, true) !== 0;
      // styleColor can allocate and grow WASM memory, detaching styleView.
      const underlineColor = underline
        ? this.styleColor(this.style + styleFields.underline_color!.offset)
        : undefined;
      cells.push({
        text,
        wide,
        foreground,
        background,
        bold,
        italic,
        invisible,
        strikethrough,
        overline,
        underline,
        ...(underlineColor && { underlineColor }),
        selected,
      });
    }
    while (cells.length < cols) cells.push(this.emptyCell(defaultForeground, defaultBackground));
    return {
      cells,
      text: cells
        .map((cell) => cell.text || " ")
        .join("")
        .trimEnd(),
      isWrapContinuation,
      wrapsToNext,
    };
  }

  private gridRef(col: number, row: number, tag: 1 | 2 = 1): number {
    const pointLayout = this.runtime.layout("GhosttyPoint");
    // Only the resulting grid reference escapes the synchronous lookup.
    const point = this.pointStorage;
    this.runtime.setField(point, "GhosttyPoint", "tag", tag);
    const pointValue = pointLayout.fields.value!;
    const valueOffset = pointValue.offset;
    const view = this.runtime.memoryDataView();
    view.setUint16(point + valueOffset, Math.max(0, col), true);
    view.setUint32(point + valueOffset + 4, Math.max(0, row), true);
    const gridRefSize = this.runtime.layout("GhosttyGridRef").size;
    const gridRef = this.runtime.alloc(gridRefSize);
    this.runtime.setField(gridRef, "GhosttyGridRef", "size", gridRefSize);
    const result = this.runtime.call("ghostty_terminal_grid_ref", this.terminal, point, gridRef);
    if (result !== GHOSTTY_SUCCESS) {
      this.runtime.free(gridRef, gridRefSize);
      this.assertSuccess("ghostty_terminal_grid_ref", result);
    }
    return gridRef;
  }

  private selectAt(
    optionsName: "GhosttyTerminalSelectWordOptions" | "GhosttyTerminalSelectLineOptions",
    operation: "ghostty_terminal_select_word" | "ghostty_terminal_select_line",
    col: number,
    row: number,
  ): GhosttySelectionRange | null {
    this.ensureActive();
    const optionsLayout = this.runtime.layout(optionsName);
    const selectionLayout = this.runtime.layout("GhosttySelection");
    const options = this.runtime.alloc(optionsLayout.size);
    let ref = 0;
    let selection = 0;
    let range: GhosttySelectionRange | null = null;
    try {
      this.runtime.setField(options, optionsName, "size", optionsLayout.size);
      ref = this.gridRef(col, row);
      const refField = optionsLayout.fields.ref!;
      this.runtime
        .bytes(options + refField.offset, refField.size)
        .set(this.runtime.bytes(ref, refField.size));
      selection = this.runtime.alloc(selectionLayout.size);
      this.runtime.setField(selection, "GhosttySelection", "size", selectionLayout.size);
      const result = this.runtime.call(operation, this.terminal, options, selection);
      if (result === GHOSTTY_SUCCESS) {
        const start = selection + selectionLayout.fields.start!.offset;
        const end = selection + selectionLayout.fields.end!.offset;
        const viewportStart = this.pointFromGridRef(start, 1);
        const viewportEnd = this.pointFromGridRef(end, 1);
        const screenStart = this.pointFromGridRef(start, 2);
        const screenEnd = this.pointFromGridRef(end, 2);
        if (viewportStart && viewportEnd && screenStart && screenEnd) {
          range = {
            viewport: { start: viewportStart, end: viewportEnd },
            screen: { start: screenStart, end: screenEnd },
          };
        }
        this.runtime.call("ghostty_terminal_set", this.terminal, 21, selection);
      }
    } finally {
      this.runtime.free(selection, selectionLayout.size);
      this.runtime.free(ref, this.runtime.layout("GhosttyGridRef").size);
      this.runtime.free(options, optionsLayout.size);
    }
    return range;
  }

  private pointFromGridRef(ref: number, tag: 1 | 2): { x: number; y: number } | null {
    // GhosttyPointCoordinate is the value inside GhosttyPoint.
    const coordinate = this.pointStorage;
    const result = this.runtime.call(
      "ghostty_terminal_point_from_grid_ref",
      this.terminal,
      ref,
      tag,
      coordinate,
    );
    const point =
      result === GHOSTTY_SUCCESS
        ? {
            x: this.runtime.readField(coordinate, "GhosttyPointCoordinate", "x"),
            y: this.runtime.readField(coordinate, "GhosttyPointCoordinate", "y"),
          }
        : null;
    return point;
  }

  private getU16(data: number): number {
    this.runtime.memoryDataView().setUint16(this.scratch, 0, true);
    this.assertSuccess(
      "ghostty_render_state_get",
      this.runtime.call("ghostty_render_state_get", this.renderState, data, this.scratch),
    );
    return this.runtime.memoryDataView().getUint16(this.scratch, true);
  }

  private getU32(data: number): number {
    this.runtime.memoryDataView().setUint32(this.scratch, 0, true);
    this.assertSuccess(
      "ghostty_render_state_get",
      this.runtime.call("ghostty_render_state_get", this.renderState, data, this.scratch),
    );
    return this.runtime.memoryDataView().getUint32(this.scratch, true);
  }

  private getBool(data: number): boolean {
    this.runtime.memoryBytes()[this.scratch] = 0;
    this.assertSuccess(
      "ghostty_render_state_get",
      this.runtime.call("ghostty_render_state_get", this.renderState, data, this.scratch),
    );
    return this.runtime.memoryBytes()[this.scratch] !== 0;
  }

  private getColor(data: number, fallback: GhosttyColor): GhosttyColor {
    this.runtime.memoryBytes().fill(0, this.scratch, this.scratch + 3);
    const result = this.runtime.call(
      "ghostty_render_state_get",
      this.renderState,
      data,
      this.scratch,
    );
    return result === GHOSTTY_SUCCESS ? this.readColor(this.scratch) : fallback;
  }

  private getRowBool(iterator: number, data: number): boolean {
    this.runtime.memoryBytes()[this.scratch] = 0;
    return (
      this.runtime.call("ghostty_render_state_row_get", iterator, data, this.scratch) ===
        GHOSTTY_SUCCESS && this.runtime.memoryBytes()[this.scratch] !== 0
    );
  }

  private getCellColor(
    cellsGet: ReturnType<GhosttyRuntime["fn"]>,
    iterator: number,
    data: number,
    fallback: GhosttyColor,
  ): GhosttyColor {
    this.runtime.memoryBytes().fill(0, this.scratch, this.scratch + 3);
    const result = cellsGet(iterator, data, this.scratch);
    return result === GHOSTTY_SUCCESS ? this.readColor(this.scratch) : fallback;
  }

  /** Resolves a GhosttyStyleColor; NONE yields undefined. */
  private styleColor(pointer: number): GhosttyColor | undefined {
    const { fields } = this.runtime.layout("GhosttyStyleColor");
    const tag = this.runtime.readField(pointer, "GhosttyStyleColor", "tag");
    const valuePointer = pointer + fields.value!.offset;
    if (tag === STYLE_COLOR_TAG.rgb) return this.readColor(valuePointer);
    if (tag !== STYLE_COLOR_TAG.palette) return undefined;
    const index = this.runtime.memoryDataView().getUint8(valuePointer);
    if (this.palette === null) {
      const palette = this.runtime.alloc(PALETTE_BYTES);
      const result = this.runtime.call(
        "ghostty_render_state_get",
        this.renderState,
        RENDER_DATA.palette,
        palette,
      );
      this.palette =
        result === GHOSTTY_SUCCESS ? this.runtime.bytes(palette, PALETTE_BYTES).slice() : null;
      this.runtime.free(palette, PALETTE_BYTES);
      if (this.palette === null) return undefined;
    }
    const [r = 0, g = 0, b = 0] = this.palette.subarray(index * 3, index * 3 + 3);
    return { r, g, b };
  }

  private readColor(pointer: number): GhosttyColor {
    const view = this.runtime.memoryDataView();
    return {
      r: view.getUint8(pointer),
      g: view.getUint8(pointer + 1),
      b: view.getUint8(pointer + 2),
    };
  }

  private emptyCell(foreground: GhosttyColor, background: GhosttyColor): GhosttyCell {
    return {
      text: "",
      wide: 0,
      foreground,
      background,
      bold: false,
      italic: false,
      invisible: false,
      strikethrough: false,
      overline: false,
      underline: false,
      selected: false,
    };
  }

  private assertSuccess(operation: string, result: number): void {
    if (result !== GHOSTTY_SUCCESS) throw new Error(`${operation} failed with result ${result}`);
  }

  private ensureActive(): void {
    if (this.disposed) throw new Error("libghostty-vt terminal has been disposed");
  }
}

export function ghosttyColorsEqual(left: GhosttyColor, right: GhosttyColor): boolean {
  return sameColor(left, right);
}
