import {
  GitRefName,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DynamicToolInput } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

/** Returns the decoded JSON value, or undefined when only the codec can tell. */
type Read = (value: unknown) => unknown;

const isVisibleAscii = (code: number) => code > 0x20 && code < 0x7f;

const readTrimmed: Read = (value) =>
  typeof value === "string" &&
  isVisibleAscii(value.charCodeAt(0)) &&
  isVisibleAscii(value.charCodeAt(value.length - 1))
    ? value
    : undefined;

const readInt =
  (minimum: number): Read =>
  (value) =>
    Number.isSafeInteger(value) && Number(value) >= minimum ? value : undefined;

const EncodedUtc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const readUtc: Read = (value) => {
  if (typeof value !== "string" || !EncodedUtc.test(value)) return undefined;
  const epochMillis = Date.parse(value);
  return Number.isNaN(epochMillis) ? undefined : DateTime.makeUnsafe(epochMillis);
};

// Rows of a thread mostly repeat one driver, so only a change of driver needs the schema's check.
let lastDriver: unknown;
const readDriver: Read = (value) => {
  if (value !== lastDriver) {
    if (!isProviderDriverKind(value)) return undefined;
    lastDriver = value;
  }
  return value;
};

// The leaves whose check or transformation the AST alone does not describe.
const leaves: ReadonlyArray<readonly [Schema.Top, Read]> = [
  // A brand keeps its schema's AST, so this also reads every entity id.
  [TrimmedNonEmptyString, readTrimmed],
  [NonBlankString, readTrimmed],
  [GitRefName, readTrimmed],
  [ProviderDriverKind, readDriver],
  [
    Schema.NonEmptyString,
    (value) => (typeof value === "string" && value !== "" ? value : undefined),
  ],
  [Schema.Int, readInt(Number.MIN_SAFE_INTEGER)],
  [NonNegativeInt, readInt(0)],
  [PositiveInt, readInt(1)],
  [Schema.DateTimeUtcFromString, readUtc],
  // Only a missing key needs the codec's default.
  [OrchestrationV2DynamicToolInput, (value) => value],
];
// `optionalKey` returns the same copy of an AST each time. These transform only a value that is
// there, so a missing key stays missing.
const optionalLeaves = new Map<SchemaAST.AST, SchemaAST.AST>(
  [TrimmedNonEmptyString, NonBlankString, GitRefName, Schema.DateTimeUtcFromString].map(
    (schema) => [Schema.optionalKey(schema).ast, schema.ast] as const,
  ),
);

const readers = new Map<SchemaAST.AST, Read | undefined>(
  leaves.map(([schema, read]) => [schema.ast, read]),
);
for (const [optional, leaf] of optionalLeaves) readers.set(optional, readers.get(leaf));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function structReader(
  ast: SchemaAST.Objects,
  fieldReaders?: Readonly<Record<string, Read>>,
): Read | undefined {
  if (ast.indexSignatures.length > 0) return undefined;
  const readFields = () =>
    ast.propertySignatures.map(({ name, type }) => ({
      name: String(name),
      // A key with an encoding can have a decoding default, which only the codec fills in.
      optional:
        type.context?.isOptional === true &&
        (type.encoding === undefined || optionalLeaves.has(type)),
      read: fieldReaders?.[String(name)] ?? readerFor(type),
    }));
  // Built on first use, so startup does not pay for item types no cached thread holds.
  let fields: ReturnType<typeof readFields> | undefined;
  return (value) => {
    if (!isRecord(value)) return undefined;
    fields ??= readFields();
    // Cloning keeps the row's shape; adding each key to an empty object costs more than reading it.
    const decoded: Record<string, unknown> = { ...value };
    let count = 0;
    for (const { name, optional, read } of fields) {
      const encoded = value[name];
      if (encoded === undefined) {
        if (optional) continue;
        return undefined;
      }
      const field = read?.(encoded);
      if (field === undefined) return undefined;
      if (field !== encoded) decoded[name] = field;
      count++;
    }
    // The codec decides what to do with keys the schema does not name.
    return count === Object.keys(value).length ? decoded : undefined;
  };
}

function arrayReader(ast: SchemaAST.Arrays): Read | undefined {
  const [element, ...others] = ast.rest;
  if (element === undefined || others.length > 0 || ast.elements.length > 0) return undefined;
  const read = readerFor(element);
  return (value) => {
    if (!Array.isArray(value)) return undefined;
    const decoded: Array<unknown> = [];
    for (const encoded of value) {
      const item = read?.(encoded);
      if (item === undefined) return undefined;
      decoded.push(item);
    }
    return decoded;
  };
}

/** Reads literals with at most one other member, or structs told apart by their `type`. */
function unionReader(ast: SchemaAST.Union): Read | undefined {
  const literals = new Set<unknown>();
  const others: Array<SchemaAST.AST> = [];
  for (const member of ast.types) {
    if (member.encoding !== undefined || member.checks !== undefined) others.push(member);
    else if (member._tag === "Null") literals.add(null);
    else if (member._tag === "Literal") literals.add(member.literal);
    // JSON has no undefined, so that member never matches.
    else if (member._tag !== "Undefined") others.push(member);
  }
  const [other] = others;
  if (other === undefined) return (value) => (literals.has(value) ? value : undefined);
  if (others.length === 1) {
    const read = readerFor(other);
    return read && ((value) => (literals.has(value) ? value : read(value)));
  }
  if (literals.size > 0) return undefined;
  const byType = new Map<unknown, Read | undefined>();
  for (const member of others) {
    if (member._tag !== "Objects" || member.encoding !== undefined) return undefined;
    const tag = member.propertySignatures.find(({ name }) => name === "type")?.type;
    if (tag?._tag !== "Literal" || tag.encoding !== undefined || byType.has(tag.literal)) {
      return undefined;
    }
    byType.set(tag.literal, readerFor(member));
  }
  return (value) => (isRecord(value) ? byType.get(value.type)?.(value) : undefined);
}

function readerFor(ast: SchemaAST.AST): Read | undefined {
  if (!readers.has(ast)) readers.set(ast, buildReader(ast));
  return readers.get(ast);
}

function buildReader(ast: SchemaAST.AST): Read | undefined {
  if (ast.encoding !== undefined || ast.checks !== undefined) return undefined;
  switch (ast._tag) {
    case "Unknown":
      return (value) => value;
    case "String":
      return (value) => (typeof value === "string" ? value : undefined);
    case "Boolean":
      return (value) => (typeof value === "boolean" ? value : undefined);
    case "Literal":
      return (value) => (value === ast.literal ? value : undefined);
    case "Union":
      return unionReader(ast);
    case "Arrays":
      return arrayReader(ast);
    case "Objects":
      return structReader(ast);
    default:
      return undefined;
  }
}

/** Far more than one launch reads, and a bound on what the values of old rows take. */
const MAX_KEPT_VALUES = 1_024;

/** `JSON.stringify` writes a number too large for JavaScript, such as `1e400`, as `null`. */
const hasInfinity = (value: unknown): boolean =>
  typeof value === "number"
    ? !Number.isFinite(value)
    : typeof value === "object" && value !== null && Object.values(value).some(hasInfinity);

/** Calls `decode` once for each distinct JSON value, and gives equal ones the same result. */
export function oncePerValue<A>(decode: (value: unknown) => A): (value: unknown) => A {
  const kept = new Map<unknown, A>();
  return (value) => {
    // Most values need no `JSON.stringify` call. Quoted text equals the text of no other value.
    const key =
      typeof value === "string" || (typeof value === "object" && value !== null)
        ? Array.isArray(value) && value.length === 0
          ? "[]"
          : JSON.stringify(value)
        : value;
    if (typeof key === "number" || (typeof key === "string" && key.includes("null"))) {
      if (hasInfinity(value)) return decode(value);
    }
    const held = kept.get(key);
    if (held !== undefined || kept.has(key)) return held as A;
    const decoded = decode(value);
    if (kept.size >= MAX_KEPT_VALUES) kept.clear();
    kept.set(key, decoded);
    return decoded;
  };
}

/** Rows mostly repeat these values, so each distinct one is decoded once per cache read. */
export const memoizeRead = (decode: (value: unknown) => Option.Option<unknown>): Read =>
  oncePerValue((value) => Option.getOrUndefined(decode(value)));

/**
 * Reads parsed JSON that already has the form `schema` encodes, without running its codec. It is
 * built from the schema's own fields, so it follows contract changes. Anything it does not fully
 * recognize, valid or not, returns undefined and needs the codec. `fieldReaders` read the named
 * fields of a struct instead, and must decode like the field's codec or return undefined.
 */
export function makeJsonRowReader<S extends Schema.Top>(
  schema: S,
  fieldReaders?: Readonly<Record<string, Read>>,
): (row: unknown) => S["Type"] | undefined {
  const { ast } = schema;
  const read =
    fieldReaders && ast._tag === "Objects" ? structReader(ast, fieldReaders) : readerFor(ast);
  return (row) => read?.(row) as S["Type"] | undefined;
}
