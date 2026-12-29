import ghosttyWasmUrl from "./vendor/ghostty-vt.wasm?url";
import ghosttyWritePtyWasmUrl from "./vendor/ghostty-write-pty.wasm?url&no-inline";

type WasmFunction = (...args: Array<number | bigint>) => number;

interface TypeField {
  readonly offset: number;
  readonly size: number;
  readonly type: string;
}

interface TypeLayout {
  readonly kind: "struct" | "union" | "enum";
  readonly size: number;
  readonly align: number;
  readonly fields: Readonly<Record<string, TypeField>>;
}

type TypeLayouts = Readonly<Record<string, TypeLayout>>;

const TERMINAL_OPT_USERDATA = 1;
const TERMINAL_OPT_WRITE_PTY = 2;
// The answer to the modifyOtherKeys query (CSI ? 4 m). Terminal history keeps that query, so an
// answer would be typed into the shell each time the history is replayed. Sent to no program,
// as before libghostty-vt 1.1.0, which is the first version to answer it.
const MODIFY_OTHER_KEYS_REPORT = "\u001b[>4;";

const textDecoder = new TextDecoder();

// core.ts decodes plain cells and repeated style runs from GhosttyCellsView with these packed bit
// positions. Any other build keeps the per-cell iterator.
function supportsRawRowCells(types: unknown, exports: WebAssembly.Exports): boolean {
  const at = (...path: string[]) =>
    path.reduce<unknown>(
      (value, key) =>
        typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined,
      types,
    );
  const bits = (path: readonly string[], lsb: number, width: number) =>
    at(...path, "lsb") === lsb && at(...path, "width") === width;
  const cell = ["GhosttyCell", "bits"];
  return (
    typeof exports.ghostty_render_state_row_cells_select === "function" &&
    at("GhosttyCell", "kind") === "packed" &&
    at("GhosttyCell", "size") === 8 &&
    at("GhosttyCell", "underlying") === "u64" &&
    bits([...cell, "content_tag"], 0, 2) &&
    at(...cell, "content_tag", "type") === "GhosttyCellContentTag" &&
    at("GhosttyCellContentTag", "values", "CODEPOINT") === 0 &&
    at("GhosttyCellContentTag", "values", "CODEPOINT_GRAPHEME") === 1 &&
    bits([...cell, "content"], 2, 24) &&
    at(...cell, "content", "tag") === "content_tag" &&
    bits([...cell, "content", "arms", "CODEPOINT", "bits", "codepoint"], 0, 21) &&
    bits([...cell, "style_id"], 26, 16) &&
    at(...cell, "style_id", "type") === "GhosttyStyleId" &&
    at("GhosttyCellsView", "fields", "ptr", "offset") === 0 &&
    at("GhosttyCellsView", "fields", "len", "offset") === 4 &&
    at("GhosttyRenderStateRowSelection", "size") === 8 &&
    at("GhosttyRenderStateRowSelection", "fields", "size", "offset") === 0
  );
}

// Every instance comes from the same module, so the layouts are parsed once.
let typeLayouts: TypeLayouts | null = null;

export class GhosttyRuntime {
  readonly memory: WebAssembly.Memory;
  readonly layouts: TypeLayouts;
  /** Whether rows can be read in bulk through GHOSTTY_RENDER_STATE_ROW_DATA_CELLS_RAW. */
  readonly rawRowCells: boolean;
  private readonly exports: WebAssembly.Exports;
  private memoryView: DataView;
  private memoryU8: Uint8Array;
  private readonly ptyWriters = new Map<number, (data: string) => void>();
  private nextPtyWriterId = 1;
  private writePtyFunctionIndex = 0;

  private constructor(instance: WebAssembly.Instance) {
    this.exports = instance.exports;
    const memory = instance.exports.memory;
    if (!(memory instanceof WebAssembly.Memory)) {
      throw new Error("libghostty-vt did not export WebAssembly memory");
    }
    this.memory = memory;
    this.memoryView = new DataView(memory.buffer);
    this.memoryU8 = new Uint8Array(memory.buffer);
    this.layouts = typeLayouts ??= this.readTypeLayouts();
    this.rawRowCells = supportsRawRowCells(this.layouts, instance.exports);
  }

  private readTypeLayouts(): TypeLayouts {
    const jsonPointer = this.call("ghostty_type_json");
    const bytes = this.memoryBytes();
    const end = bytes.indexOf(0, jsonPointer);
    const schema = JSON.parse(textDecoder.decode(bytes.subarray(jsonPointer, end))) as {
      readonly types: TypeLayouts;
    };
    return schema.types;
  }

  static async load(): Promise<GhosttyRuntime> {
    const modules = await loadGhosttyModules();
    let instance: WebAssembly.Instance | undefined;
    const imports = {
      env: {
        log: (pointer: number, length: number) => {
          if (!instance) return;
          const memory = instance.exports.memory;
          if (!(memory instanceof WebAssembly.Memory)) return;
          const message = textDecoder.decode(new Uint8Array(memory.buffer, pointer, length));
          console.debug("[libghostty-vt]", message);
        },
      },
    };
    instance = await WebAssembly.instantiate(modules.vt, imports);
    const runtime = new GhosttyRuntime(instance);
    await runtime.installWritePtyTrampoline(modules.writePty);
    return runtime;
  }

  call(name: string, ...args: Array<number | bigint>): number {
    return this.fn(name)(...args);
  }

  fn(name: string): WasmFunction {
    const fn = this.exports[name];
    if (typeof fn !== "function") {
      throw new Error(`libghostty-vt export is unavailable: ${name}`);
    }
    return fn as WasmFunction;
  }

  layout(name: string): TypeLayout {
    const layout = this.layouts[name];
    if (!layout) throw new Error(`libghostty-vt type layout is unavailable: ${name}`);
    return layout;
  }

  alloc(size: number): number {
    const pointer = this.call("ghostty_wasm_alloc", size);
    if (pointer === 0) throw new Error(`libghostty-vt failed to allocate ${size} bytes`);
    new Uint8Array(this.memory.buffer, pointer, size).fill(0);
    return pointer;
  }

  free(pointer: number, size: number): void {
    if (pointer !== 0) this.call("ghostty_wasm_free", pointer, size);
  }

  allocOpaque(): number {
    const pointer = this.call("ghostty_wasm_alloc_opaque");
    if (pointer === 0) throw new Error("libghostty-vt failed to allocate an opaque pointer");
    // Zero before *_new so partial-initialization cleanup cannot free a garbage pointer.
    new DataView(this.memory.buffer).setUint32(pointer, 0, true);
    return pointer;
  }

  freeOpaque(pointer: number): void {
    if (pointer !== 0) this.call("ghostty_wasm_free_opaque", pointer);
  }

  readPointer(slot: number): number {
    return this.memoryDataView().getUint32(slot, true);
  }

  attachPtyWriter(terminal: number, writer: (data: string) => void): number {
    if (this.writePtyFunctionIndex === 0) {
      throw new Error("libghostty-vt PTY callback trampoline is unavailable");
    }
    const id = this.nextPtyWriterId++;
    this.ptyWriters.set(id, writer);
    this.call("ghostty_terminal_set", terminal, TERMINAL_OPT_USERDATA, id);
    this.call("ghostty_terminal_set", terminal, TERMINAL_OPT_WRITE_PTY, this.writePtyFunctionIndex);
    return id;
  }

  detachPtyWriter(terminal: number, id: number): void {
    this.call("ghostty_terminal_set", terminal, TERMINAL_OPT_WRITE_PTY, 0);
    this.call("ghostty_terminal_set", terminal, TERMINAL_OPT_USERDATA, 0);
    this.ptyWriters.delete(id);
  }

  view(pointer: number, size?: number): DataView {
    return new DataView(this.memoryDataView().buffer, pointer, size);
  }

  bytes(pointer: number, size: number): Uint8Array {
    return new Uint8Array(this.memoryDataView().buffer, pointer, size);
  }

  memoryDataView(): DataView {
    this.refreshMemoryViews();
    return this.memoryView;
  }

  memoryBytes(): Uint8Array {
    this.refreshMemoryViews();
    return this.memoryU8;
  }

  private refreshMemoryViews(): void {
    // Growing memory detaches the old buffer. Reading `memory.buffer` costs far more than this check.
    if (this.memoryU8.byteLength === 0) {
      this.memoryView = new DataView(this.memory.buffer);
      this.memoryU8 = new Uint8Array(this.memory.buffer);
    }
  }

  // Enum-typed fields name their enum; every libghostty-vt enum is a 32-bit integer.
  private scalarType(structName: string, fieldName: string): { offset: number; type: string } {
    const field = this.layout(structName).fields[fieldName];
    if (!field) throw new Error(`libghostty-vt field is unavailable: ${structName}.${fieldName}`);
    const type = this.layouts[field.type]?.kind === "enum" ? "u32" : field.type;
    return { offset: field.offset, type };
  }

  setField(pointer: number, structName: string, fieldName: string, value: number): void {
    const field = this.scalarType(structName, fieldName);
    const view = this.memoryDataView();
    const offset = pointer + field.offset;
    switch (field.type) {
      case "bool":
      case "u8":
        view.setUint8(offset, value);
        return;
      case "u16":
        view.setUint16(offset, value, true);
        return;
      case "i32":
        view.setInt32(offset, value, true);
        return;
      case "u32":
      case "enum":
        view.setUint32(offset, value, true);
        return;
      case "u64":
        view.setBigUint64(offset, BigInt(value), true);
        return;
      default:
        throw new Error(`Unsupported libghostty-vt field type: ${field.type}`);
    }
  }

  readField(pointer: number, structName: string, fieldName: string): number {
    const field = this.scalarType(structName, fieldName);
    const view = this.memoryDataView();
    const offset = pointer + field.offset;
    switch (field.type) {
      case "bool":
      case "u8":
        return view.getUint8(offset);
      case "u16":
        return view.getUint16(offset, true);
      case "i32":
        return view.getInt32(offset, true);
      case "u32":
      case "enum":
        return view.getUint32(offset, true);
      case "u64":
        return Number(view.getBigUint64(offset, true));
      default:
        throw new Error(`Unsupported libghostty-vt field type: ${field.type}`);
    }
  }

  private async installWritePtyTrampoline(module: WebAssembly.Module): Promise<void> {
    const instance = await WebAssembly.instantiate(module, {
      env: {
        t3_write_pty: (_terminal: number, userdata: number, pointer: number, length: number) => {
          const writer = this.ptyWriters.get(userdata);
          if (!writer || length === 0) return;
          const reply = textDecoder.decode(new Uint8Array(this.memory.buffer, pointer, length));
          if (reply.startsWith(MODIFY_OTHER_KEYS_REPORT)) return;
          writer(reply);
        },
      },
    });
    const trampoline = instance.exports.ghostty_write_pty;
    const table = this.exports.__indirect_function_table;
    if (typeof trampoline !== "function" || !(table instanceof WebAssembly.Table)) {
      throw new Error("libghostty-vt did not expose its callback table");
    }
    const index = table.length;
    // WebKit grow(1, fn) stores broken type info and traps on call_indirect; table.set canonicalizes it.
    table.grow(1);
    table.set(index, trampoline);
    this.writePtyFunctionIndex = index;
  }
}

interface GhosttyModules {
  readonly vt: WebAssembly.Module;
  readonly writePty: WebAssembly.Module;
}

async function compileWasm(url: string, name: string): Promise<WebAssembly.Module> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Unable to load ${name} (${response.status})`);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

let modulesPromise: Promise<GhosttyModules> | null = null;

function loadGhosttyModules(): Promise<GhosttyModules> {
  modulesPromise ??= Promise.all([
    compileWasm(ghosttyWasmUrl, "libghostty-vt"),
    compileWasm(ghosttyWritePtyWasmUrl, "the libghostty-vt PTY trampoline"),
  ]).then(
    ([vt, writePty]) => ({ vt, writePty }),
    (error) => {
      modulesPromise = null;
      throw error;
    },
  );
  return modulesPromise;
}
