/**
 * Opt-in wire form: every array of records in a payload travels as columns, which compress
 * better than rows. The payload stays JSON and carries `columns: true`. Both peers must apply
 * this exact rule; changing it needs a new opt-in (`columns=2`, or a new `accept*` key over WS).
 */
type JsonObject = { [key: string]: unknown };

// Rows that share one key list: `[ROWS, keys, ...columns]`.
const ROWS = "~c";
// Rows of mixed shapes: `[MIXED_ROWS, keys, shapes, rowShapes, ...columns]`. A shape lists key
// indexes in row order, and a column holds the values of the rows that have its key.
const MIXED_ROWS = "~s";
// Safe integers, each as the difference from the one before: `[INTEGERS, ...deltas]`.
const INTEGERS = "~d";
// ISO instants as millisecond differences: `[INSTANTS, ...deltas]`.
const INSTANTS = "~t";
// Any other array is itself, except that a leading string starting with "~" gains one more.
const TILDE = 126;

// Measured on real payloads: shorter arrays compress no better as columns.
const MIN_LENGTH = 4;

const ISO_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
// oxlint-disable-next-line effecttsgo/global-date -- Formats instants in a pure codec; no clock is read.
const scratchDate = new Date(0);

/** NaN unless `value` is exactly what `toISOString` prints for its instant. */
function instantMillis(value: unknown): number {
  if (typeof value !== "string" || value.length !== 24 || !ISO_INSTANT.test(value)) return NaN;
  const millis = Date.parse(value);
  if (Number.isNaN(millis)) return NaN;
  scratchDate.setTime(millis);
  return scratchDate.toISOString() === value ? millis : NaN;
}

function packIntegers(array: ReadonlyArray<unknown>): Array<unknown> | undefined {
  const out = new Array<unknown>(array.length + 1);
  out[0] = INTEGERS;
  let previous = 0;
  for (let i = 0; i < array.length; i++) {
    const value = array[i];
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
    const delta = value - previous;
    if (!Number.isSafeInteger(delta)) return undefined;
    out[i + 1] = delta;
    previous = value;
  }
  return out;
}

function packInstants(array: ReadonlyArray<unknown>): Array<unknown> | undefined {
  const out = new Array<unknown>(array.length + 1);
  out[0] = INSTANTS;
  let previous = 0;
  for (let i = 0; i < array.length; i++) {
    const millis = instantMillis(array[i]);
    if (Number.isNaN(millis)) return undefined;
    out[i + 1] = millis - previous;
    previous = millis;
  }
  return out;
}

function packRows(rows: ReadonlyArray<JsonObject>): Array<unknown> | undefined {
  const count = rows.length;
  const first = rows[0]!;
  const firstKeys: Array<string> = [];
  // `JSON.stringify` drops an undefined member, so it is not part of a row's shape.
  for (const key in first) if (first[key] !== undefined) firstKeys.push(key);
  const width = firstKeys.length;
  let uniform = width > 0;
  for (let i = 1; uniform && i < count; i++) {
    const row = rows[i]!;
    let position = 0;
    for (const key in row) {
      if (row[key] === undefined) continue;
      if (key !== firstKeys[position]) {
        uniform = false;
        break;
      }
      position++;
    }
    if (position !== width) uniform = false;
  }
  if (uniform) {
    // Assigning `__proto__` while rebuilding a row would set its prototype, not a key.
    if (firstKeys.includes("__proto__")) return undefined;
    const out = new Array<unknown>(width + 2);
    out[0] = ROWS;
    out[1] = firstKeys;
    for (let j = 0; j < width; j++) {
      const key = firstKeys[j]!;
      const column = new Array<unknown>(count);
      for (let i = 0; i < count; i++) column[i] = rows[i]![key];
      out[j + 2] = packArray(column);
    }
    return out;
  }

  const keyIndexes = new Map<string, number>();
  const keys: Array<string> = [];
  const columns: Array<Array<unknown>> = [];
  const shapeIndexes = new Map<string, number>();
  const shapes: Array<Array<number>> = [];
  const rowShapes = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const row = rows[i]!;
    const shape: Array<number> = [];
    let signature = "";
    for (const key in row) {
      const value = row[key];
      if (value === undefined) continue;
      let keyIndex = keyIndexes.get(key);
      if (keyIndex === undefined) {
        keyIndex = keys.length;
        keyIndexes.set(key, keyIndex);
        keys.push(key);
        columns.push([]);
      }
      columns[keyIndex]!.push(value);
      shape.push(keyIndex);
      signature += `${keyIndex},`;
    }
    let shapeIndex = shapeIndexes.get(signature);
    if (shapeIndex === undefined) {
      shapeIndex = shapes.length;
      shapeIndexes.set(signature, shapeIndex);
      shapes.push(shape);
    }
    rowShapes[i] = shapeIndex;
  }
  // Rows that mostly differ are not a table: the shape list would outweigh the columns.
  if (shapes.length * 2 > count || keyIndexes.has("__proto__")) return undefined;
  const out: Array<unknown> = [MIXED_ROWS, keys, shapes, rowShapes];
  for (const column of columns) out.push(packArray(column));
  return out;
}

function packArray(array: ReadonlyArray<unknown>): ReadonlyArray<unknown> {
  const length = array.length;
  let records = 0;
  let arrays = 0;
  for (let i = 0; i < length; i++) {
    const value = array[i];
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) arrays++;
    else records++;
  }
  if (length >= MIN_LENGTH) {
    const head = array[0];
    const packed =
      records === length
        ? packRows(array as ReadonlyArray<JsonObject>)
        : records + arrays > 0
          ? undefined
          : typeof head === "number"
            ? packIntegers(array)
            : typeof head === "string"
              ? packInstants(array)
              : undefined;
    if (packed !== undefined) return packed;
  }
  let out: Array<unknown> | undefined;
  if (records + arrays > 0) {
    for (let i = 0; i < length; i++) {
      const value = array[i];
      if (typeof value !== "object" || value === null) continue;
      const packed = Array.isArray(value) ? packArray(value) : packObject(value as JsonObject);
      if (packed !== value) (out ??= array.slice())[i] = packed;
    }
  }
  const head = array[0];
  if (typeof head === "string" && head.charCodeAt(0) === TILDE) {
    (out ??= array.slice())[0] = `~${head}`;
  }
  return out ?? array;
}

function packObject(object: JsonObject): JsonObject {
  let out: JsonObject | undefined;
  for (const key in object) {
    const value = object[key];
    if (typeof value !== "object" || value === null) continue;
    const packed = Array.isArray(value) ? packArray(value) : packObject(value as JsonObject);
    // The spread copies an own `__proto__` key as a key, so assigning over it stays a key.
    if (packed !== value) (out ??= { ...object })[key] = packed;
  }
  return out ?? object;
}

/** Leaves `payload` untouched and shares whatever it does not reshape. */
export const packColumns = (payload: JsonObject): JsonObject => ({
  ...packObject(payload),
  columns: true,
});

function unpackRows(array: Array<unknown>): Array<unknown> {
  const keys = array[1] as ReadonlyArray<string>;
  // The encoder never sends this key, and a row built from it would inherit attacker data.
  if (keys.includes("__proto__")) return array;
  const width = keys.length;
  const columns = new Array<Array<unknown>>(width);
  for (let j = 0; j < width; j++) columns[j] = unpackArray(array[j + 2] as Array<unknown>);
  const count = columns[0]!.length;
  const rows = new Array<unknown>(count);
  for (let i = 0; i < count; i++) {
    const row: JsonObject = {};
    for (let j = 0; j < width; j++) row[keys[j]!] = columns[j]![i];
    rows[i] = row;
  }
  return rows;
}

function unpackMixedRows(array: Array<unknown>): Array<unknown> {
  const keys = array[1] as ReadonlyArray<string>;
  if (keys.includes("__proto__")) return array;
  const shapes = array[2] as ReadonlyArray<ReadonlyArray<number>>;
  const rowShapes = array[3] as ReadonlyArray<number>;
  const width = keys.length;
  const columns = new Array<Array<unknown>>(width);
  for (let j = 0; j < width; j++) columns[j] = unpackArray(array[j + 4] as Array<unknown>);
  const cursors = new Array<number>(width).fill(0);
  const count = rowShapes.length;
  const rows = new Array<unknown>(count);
  for (let i = 0; i < count; i++) {
    const shape = shapes[rowShapes[i]!]!;
    const row: JsonObject = {};
    for (let j = 0; j < shape.length; j++) {
      const column = shape[j]!;
      row[keys[column]!] = columns[column]![cursors[column]!++];
    }
    rows[i] = row;
  }
  return rows;
}

function unpackDeltas(array: Array<unknown>, instants: boolean): Array<unknown> {
  const count = array.length - 1;
  let value = 0;
  for (let i = 0; i < count; i++) {
    value += array[i + 1] as number;
    if (instants) {
      scratchDate.setTime(value);
      array[i] = scratchDate.toISOString();
    } else {
      array[i] = value;
    }
  }
  array.length = count;
  return array;
}

function unpackArray(array: Array<unknown>): Array<unknown> {
  const head = array[0];
  if (typeof head === "string" && head.charCodeAt(0) === TILDE) {
    if (head === ROWS) return unpackRows(array);
    if (head === MIXED_ROWS) return unpackMixedRows(array);
    if (head === INTEGERS) return unpackDeltas(array, false);
    if (head === INSTANTS) return unpackDeltas(array, true);
    array[0] = head.slice(1);
  }
  for (let i = 0; i < array.length; i++) {
    const value = array[i];
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) {
      const unpacked = unpackArray(value);
      if (unpacked !== value) array[i] = unpacked;
    } else {
      unpackObject(value as JsonObject);
    }
  }
  return array;
}

function unpackObject(object: JsonObject): void {
  for (const key in object) {
    const value = object[key];
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) {
      const unpacked = unpackArray(value);
      if (unpacked !== value) object[key] = unpacked;
    } else {
      unpackObject(value as JsonObject);
    }
  }
}

/**
 * Restores rows in freshly parsed JSON, in place, before anything reads the payload. A payload
 * without the marker (an older server, or no opt-in) is left alone.
 */
export function unpackColumns(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
  const object = payload as JsonObject;
  if (object.columns !== true) return;
  delete object.columns;
  try {
    unpackObject(object);
  } catch {
    // Only a malformed payload gets here. It stays as it is, and schema decoding rejects it.
  }
}
