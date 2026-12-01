// A small JSON Schema subset that is both the MCP `inputSchema` Conn advertises and the runtime
// validator for tool arguments, so the two cannot drift.

export type JsonSchema = { readonly [key: string]: unknown };

export class ToolArgumentError extends Error {
  override name = "ToolArgumentError";
}

/** `T` is what the handler receives, `I` what a caller may send. They differ only by defaults. */
export interface Schema<T, I = T> {
  readonly json: JsonSchema;
  /** May be omitted by the caller. `null` is never treated as omitted. */
  readonly optional: boolean;
  /** Filled in when omitted, so the handler always sees a value. */
  readonly hasDefault: boolean;
  parse(value: unknown, path: string): T;
  /** Type-only marker for the caller-side type. */
  readonly _input?: I;
}

export type Infer<S> = S extends Schema<infer T, unknown> ? T : never;
export type InferInput<S> = S extends Schema<unknown, infer I> ? I : never;

interface Common {
  readonly description?: string;
}

function schema<T, I = T>(
  json: JsonSchema,
  parse: (value: unknown, path: string) => T,
): Schema<T, I> {
  return { json, optional: false, hasDefault: false, parse };
}

function clean(json: Record<string, unknown>): JsonSchema {
  return Object.fromEntries(Object.entries(json).filter(([, value]) => value !== undefined));
}

function fail(path: string, message: string): never {
  throw new ToolArgumentError(`${path} ${message}`);
}

// JSON Schema measures string length in Unicode code points, not UTF-16 units.
const codePoints = (value: string) => [...value].length;

function string(
  options: Common & { minLength?: number; maxLength?: number; nonBlank?: boolean } = {},
) {
  const { nonBlank, ...rest } = options;
  return schema<string>(
    clean({ type: "string", ...rest, pattern: nonBlank ? "\\S" : undefined }),
    (value, path) => {
      if (typeof value !== "string") fail(path, "must be a string");
      const length = codePoints(value);
      if (options.minLength !== undefined && length < options.minLength) {
        fail(
          path,
          options.minLength === 1
            ? "must not be empty"
            : `must be at least ${options.minLength} characters`,
        );
      }
      if (options.maxLength !== undefined && length > options.maxLength) {
        fail(path, `must be at most ${options.maxLength} characters`);
      }
      if (nonBlank && !/\S/u.test(value)) fail(path, "must not be blank");
      return value;
    },
  );
}

function number(options: Common & { integer?: boolean; minimum?: number; maximum?: number } = {}) {
  const { integer, ...rest } = options;
  return schema<number>(clean({ type: integer ? "integer" : "number", ...rest }), (value, path) => {
    if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "must be a number");
    if (integer && !Number.isInteger(value)) fail(path, "must be an integer");
    if (options.minimum !== undefined && value < options.minimum) {
      fail(path, `must be >= ${options.minimum}`);
    }
    if (options.maximum !== undefined && value > options.maximum) {
      fail(path, `must be <= ${options.maximum}`);
    }
    return value;
  });
}

function boolean(options: Common = {}) {
  return schema<boolean>(clean({ type: "boolean", ...options }), (value, path) => {
    if (typeof value !== "boolean") fail(path, "must be a boolean");
    return value;
  });
}

function literalUnion<const V extends readonly [string, ...string[]]>(
  values: V,
  options: Common = {},
) {
  return schema<V[number]>(clean({ type: "string", enum: values, ...options }), (value, path) => {
    if (typeof value !== "string" || !values.includes(value)) {
      fail(path, `must be one of ${values.map((v) => JSON.stringify(v)).join(", ")}`);
    }
    return value;
  });
}

function array<T, I>(
  items: Schema<T, I>,
  options: Common & { minItems?: number; maxItems?: number } = {},
) {
  return schema<T[], I[]>(
    clean({ type: "array", items: items.json, ...options }),
    (value, path) => {
      if (!Array.isArray(value)) fail(path, "must be an array");
      if (options.minItems !== undefined && value.length < options.minItems) {
        fail(path, `must have at least ${options.minItems} items`);
      }
      if (options.maxItems !== undefined && value.length > options.maxItems) {
        fail(path, `must have at most ${options.maxItems} items`);
      }
      return value.map((item, index) => items.parse(item, `${path}[${index}]`));
    },
  );
}

type Shape = Record<string, Schema<unknown, unknown>>;
type KeysWhere<S extends Shape, Flag extends "optional" | "hasDefault"> = {
  [K in keyof S]: S[K][Flag] extends true ? K : never;
}[keyof S];
type Simplify<T> = { [K in keyof T]: T[K] };

/** What the handler receives: defaulted fields are always present, at every depth. */
export type InferShape<S extends Shape> = Simplify<
  {
    [K in Exclude<keyof S, Exclude<KeysWhere<S, "optional">, KeysWhere<S, "hasDefault">>>]: Infer<
      S[K]
    >;
  } & {
    [K in Exclude<KeysWhere<S, "optional">, KeysWhere<S, "hasDefault">>]?: Infer<S[K]>;
  }
>;

/** What a caller may send: every optional or defaulted field may be left out, at every depth. */
export type InferShapeInput<S extends Shape> = Simplify<
  { [K in Exclude<keyof S, KeysWhere<S, "optional">>]: InferInput<S[K]> } & {
    [K in KeysWhere<S, "optional">]?: InferInput<S[K]>;
  }
>;

export interface ObjectSchema<S extends Shape> extends Schema<InferShape<S>, InferShapeInput<S>> {
  readonly shape: S;
}

/** Unknown keys are rejected so a typo in an agent's call fails loudly instead of being ignored. */
function object<S extends Shape>(shape: S, options: Common = {}): ObjectSchema<S> {
  const required = Object.entries(shape)
    .filter(([, field]) => !field.optional)
    .map(([key]) => key);
  const json = clean({
    type: "object",
    ...options,
    properties: Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, field.json])),
    required: required.length > 0 ? required : undefined,
    additionalProperties: false,
  });
  const parse = (value: unknown, path: string): InferShape<S> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      fail(path, "must be an object");
    }
    const input = value as Record<string, unknown>;
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(shape, key)) fail(`${path}.${key}`, "is not a known argument");
    }
    const output: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(shape)) {
      const raw = Object.hasOwn(input, key) ? input[key] : undefined;
      if (raw === undefined) {
        if (field.hasDefault) output[key] = field.parse(undefined, `${path}.${key}`);
        else if (!field.optional) fail(`${path}.${key}`, "is required");
        continue;
      }
      output[key] = field.parse(raw, `${path}.${key}`);
    }
    return output as InferShape<S>;
  };
  return { json, optional: false, hasDefault: false, parse, shape };
}

function optional<T, I>(inner: Schema<T, I>): Schema<T, I> & { readonly optional: true } {
  return { ...inner, optional: true };
}

/**
 * The default is a caller-side value: it is validated once here and parsed afresh on every
 * call, so it always satisfies the schema and handlers cannot mutate a shared default.
 */
function withDefault<T, I>(
  inner: Schema<T, I>,
  defaultValue: I,
): Schema<T, I> & { readonly optional: true; readonly hasDefault: true } {
  const snapshot = JSON.stringify(defaultValue);
  if (snapshot === undefined) throw new Error("A default must be JSON-serializable");
  inner.parse(JSON.parse(snapshot), "default");
  return {
    ...inner,
    json: { ...inner.json, default: JSON.parse(snapshot) },
    optional: true,
    hasDefault: true,
    parse: (value, path) => inner.parse(value === undefined ? JSON.parse(snapshot) : value, path),
  };
}

export const t = {
  string,
  number,
  boolean,
  enum: literalUnion,
  array,
  object,
  optional,
  default: withDefault,
};
