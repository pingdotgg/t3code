import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

type Json = unknown;
type JsonObject = { [key: string]: Json };

const isNullSchema = (value: Json) =>
  Predicate.isObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

// Gemini rejects function declarations whose enums hold anything but strings.
const isNonStringEnum = (key: string, value: Json) =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagOf = (branch: JsonObject, key: string): Json => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  return Predicate.isObject(property) && Array.isArray(property.enum) && property.enum.length === 1
    ? property.enum[0]
    : undefined;
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0]!.properties).find((key) => {
    const values = objects.map((object) => tagOf(object, key));
    return values.every((value) => value !== undefined) && new Set(values).size === values.length;
  });
  if (tag === undefined) return undefined;
  // The merged object has no branch of its own, so the tag carries what each branch says it does.
  const branchDescriptions = objects.flatMap((object) =>
    typeof object.description === "string"
      ? [`'${String(tagOf(object, tag))}': ${object.description}`]
      : [],
  );
  const properties: JsonObject = {
    [tag]: {
      type: "string",
      enum: objects.map((object) => tagOf(object, tag)),
      ...(branchDescriptions.length > 0 ? { description: branchDescriptions.join(" ") } : {}),
    },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = Predicate.isObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }
  const requiredBy = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = Object.keys(properties).filter(
    (name) => name !== tag && requiredBy.every((required) => required.includes(name)),
  );
  // `required` can only list keys every branch needs, so say which branches need the others.
  for (const name of Object.keys(properties)) {
    if (name === tag || requiredByAll.includes(name)) continue;
    const values = objects
      .filter((_, index) => requiredBy[index]!.includes(name))
      .map((object) => `'${String(tagOf(object, tag))}'`);
    if (values.length === 0) continue;
    const property = properties[name];
    const note = `Required when ${tag} is ${values.join(" or ")}.`;
    properties[name] = Predicate.isObject(property)
      ? {
          ...property,
          description:
            typeof property.description === "string" ? `${property.description} ${note}` : note,
        }
      : property;
  }
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const isReadOnly = (value: Json) =>
  Predicate.isObject(value) &&
  (value.readOnly === true ||
    (Array.isArray(value.allOf) &&
      value.allOf.some((part) => Predicate.isObject(part) && part.readOnly === true)));

type JsonStringForms = "drop" | "keep";

const compact = (schema: Json, optional: boolean, jsonStrings: JsonStringForms): Json => {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, false, jsonStrings));
  if (!Predicate.isObject(schema)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  let result: JsonObject = {};
  let jsonTextForms: Array<Json> = [];
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === true) continue;
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (isNonStringEnum(key, value)) continue;
    result[key] =
      key === "properties" && Predicate.isObject(value)
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([name, property]) => required.has(name) || !isReadOnly(property))
              .map(([name, property]) => [
                name,
                compact(property, !required.has(name), jsonStrings),
              ]),
          )
        : compact(value, false, jsonStrings);
  }
  if (Array.isArray(result.anyOf)) {
    const all = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !(optional && isNullSchema(branch)));
    jsonTextForms = all.filter(isJsonStringSchema);
    const branches = all.filter((branch) => !isJsonStringSchema(branch));
    const { anyOf: _anyOf, ...rest } = result;
    const only = branches.length === 1 ? branches[0] : mergeTaggedObjects(branches);
    if (Predicate.isObject(only)) result = { ...only, ...rest };
    else if (
      branches.length &&
      branches.every(
        (b) => Predicate.isObject(b) && typeof b.type === "string" && Object.keys(b).length === 1,
      )
    )
      result = { ...rest, type: branches.map((b) => b.type) };
    else result = { ...rest, anyOf: branches };
  }
  if (
    Array.isArray(result.prefixItems) &&
    result.items !== undefined &&
    result.prefixItems.every((item) => JSON.stringify(item) === JSON.stringify(result.items))
  ) {
    delete result.prefixItems;
  }
  if (optional && Array.isArray(result.type)) {
    const types = result.type.filter((type) => type !== "null");
    if (types.length) result.type = types.length === 1 ? types[0] : types;
  }
  if (
    ["string", "number", "boolean"].includes(String(result.type)) &&
    Array.isArray(result.enum) &&
    result.enum.length > 0 &&
    result.enum.every((value) => typeof value === result.type)
  ) {
    delete result.type;
  }
  return jsonStrings === "keep" && jsonTextForms.length > 0
    ? { anyOf: [result, ...jsonTextForms] }
    : result;
};

/**
 * The input schema T3 advertises: no `additionalProperties: true`, safe-integer bounds, nested
 * `anyOf`, JSON-string fallbacks, or `null` branches of optional properties. A tagged union of
 * objects becomes one object whose properties name the tags that require them; decoding still
 * applies each tag's own schema.
 */
export const advertisedJsonSchema = (tool: Tool.Any) =>
  compact(Tool.getJsonSchema(tool), false, "drop") as ReturnType<typeof Tool.getJsonSchema>;

/**
 * The advertised schema with each JSON-string form beside the shape it encodes, so
 * `unknownArgumentDetails` reads the keys inside an argument sent as JSON text.
 */
export const inputCheckSchema = (tool: Tool.Any) =>
  compact(Tool.getJsonSchema(tool), false, "keep") as ReturnType<typeof Tool.getJsonSchema>;

/** The shapes a value may take: each `anyOf` or `oneOf` branch, `true` as a shape that takes anything. */
const alternatives = (schema: Json): ReadonlyArray<JsonObject> => {
  if (schema === true) return [{}];
  if (!Predicate.isObject(schema)) return [];
  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  return branches === undefined || "properties" in schema
    ? [schema]
    : branches.flatMap(alternatives);
};

const takes = (shape: JsonObject, type: string) =>
  shape.type === undefined
    ? !Array.isArray(shape.enum) || shape.enum.some((value) => typeof value === type)
    : shape.type === type || (Array.isArray(shape.type) && shape.type.includes(type));

const OPEN_KEYWORDS = ["patternProperties", "propertyNames", "allOf", "anyOf", "oneOf", "$ref"];

/**
 * A struct's properties, the only keys it keeps; none for a shape that may keep others. A struct
 * advertises `additionalProperties: true` or nothing and drops other keys; a record or a struct
 * with a rest keeps them.
 */
const closedProperties = (shape: JsonObject): JsonObject | undefined => {
  if (OPEN_KEYWORDS.some((keyword) => keyword in shape)) return undefined;
  if (shape.additionalProperties === false && shape.properties === undefined) return {};
  return Predicate.isObject(shape.properties) &&
    (shape.additionalProperties === undefined || typeof shape.additionalProperties === "boolean")
    ? shape.properties
    : undefined;
};

/** One step into an argument: a property name, or an index into an array. */
type PathStep = string | number;

/** `steps` as messages name an argument, such as `rounds[0].participants[1].targets`. */
export const formatArgumentPath = (steps: ReadonlyArray<PathStep>) =>
  steps.reduce<string>(
    (path, step) =>
      typeof step === "number" ? `${path}[${step}]` : path === "" ? step : `${path}.${step}`,
    "",
  );

export interface UnknownArgument {
  readonly path: string;
  /** The key the schema does not take there, the last step of `path`. */
  readonly key: string;
  readonly parent: ReadonlyArray<PathStep>;
  readonly parentPath: string;
  readonly accepted: ReadonlyArray<string>;
}

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * The value inside `text` and the schemas of the JSON-string forms that take it, when `schema`
 * takes a string only as JSON text. Text that is not JSON gets none: decoding refuses it.
 */
const jsonTextContent = (schema: Json, text: string) => {
  const shapes = alternatives(schema);
  const contents = shapes.flatMap((shape) =>
    isJsonStringSchema(shape) && shape.contentSchema !== undefined ? [shape.contentSchema] : [],
  );
  if (
    contents.length === 0 ||
    shapes.some((shape) => !isJsonStringSchema(shape) && takes(shape, "string"))
  ) {
    return Option.none();
  }
  return Option.map(decodeJsonText(text), (value) => ({ schema: { anyOf: contents }, value }));
};

const unknownAt = (
  schema: Json,
  value: unknown,
  at: ReadonlyArray<PathStep>,
): Array<UnknownArgument> => {
  if (typeof value === "string") {
    return Option.match(jsonTextContent(schema, value), {
      onNone: () => [],
      onSome: (content) => unknownAt(content.schema, content.value, at),
    });
  }
  if (Array.isArray(value)) {
    const items = alternatives(schema)
      .filter((shape) => takes(shape, "array"))
      .map((shape) => shape.items);
    if (items.length === 0 || !items.every(Predicate.isObject)) return [];
    return value.flatMap((item, index) => unknownAt({ anyOf: items }, item, [...at, index]));
  }
  if (!Predicate.isObject(value)) return [];
  const shapes = alternatives(schema)
    .filter((shape) => takes(shape, "object"))
    .map(closedProperties);
  if (shapes.length === 0 || shapes.includes(undefined)) return [];
  const accepted = [
    ...new Set(shapes.flatMap((kept) => (kept === undefined ? [] : Object.keys(kept)))),
  ];
  return Object.entries(value).flatMap(([key, item]) => {
    if (item === undefined) return [];
    const properties = shapes.flatMap((kept) =>
      kept !== undefined && Object.hasOwn(kept, key) ? [kept[key]] : [],
    );
    return properties.length === 0
      ? [
          {
            path: formatArgumentPath([...at, key]),
            key,
            parent: at,
            parentPath: formatArgumentPath(at),
            accepted,
          },
        ]
      : unknownAt({ anyOf: properties }, item, [...at, key]);
  });
};

/**
 * The paths in `value` that `schema`, an advertised input schema, has no property for, along with
 * their parent path and the keys accepted there. Keys inside an argument sent as JSON text count
 * where the schema keeps its JSON-string form (`inputCheckSchema`). Nothing is reported under a
 * shape that may keep other keys or that this cannot read.
 */
export const unknownArgumentDetails = (schema: Json, value: unknown): Array<UnknownArgument> =>
  unknownAt(schema, value, []);

// Served tools have a few hundred positions; this bounds the search in any other schema.
const MAX_LOCATION_POSITIONS = 4_096;

/** How many first steps `location`, whose array steps are any index, shares with `parent`. */
const sharedSteps = (location: ReadonlyArray<PathStep>, parent: ReadonlyArray<PathStep>) => {
  let shared = 0;
  while (
    shared < location.length &&
    shared < parent.length &&
    (location[shared] === parent[shared] ||
      (typeof location[shared] === "number" && typeof parent[shared] === "number"))
  ) {
    shared++;
  }
  return shared;
};

/**
 * The object in `schema`, an advertised input schema, that takes `key` nearest to `parent`, where
 * an argument named `key` was refused: the one sharing the most steps with `parent`, then the
 * shallowest, with `parent`'s indexes where they share them. None when only `parent` itself or
 * objects unrelated to it take `key`.
 */
export const argumentLocation = (
  schema: Json,
  key: string,
  parent: ReadonlyArray<PathStep>,
): ReadonlyArray<PathStep> | undefined => {
  let best: { readonly at: ReadonlyArray<PathStep>; readonly shared: number } | undefined;
  const queue: Array<{ readonly schema: Json; readonly at: ReadonlyArray<PathStep> }> = [
    { schema, at: [] },
  ];
  for (let index = 0; index < queue.length && index < MAX_LOCATION_POSITIONS; index++) {
    const { schema: node, at } = queue[index]!;
    for (const shape of alternatives(node)) {
      if (takes(shape, "array") && Predicate.isObject(shape.items)) {
        queue.push({ schema: shape.items, at: [...at, 0] });
      }
      if (!Predicate.isObject(shape.properties)) continue;
      const shared = sharedSteps(at, parent);
      if (
        Object.hasOwn(shape.properties, key) &&
        (shared > 0 || at.length === 0 || parent.length === 0) &&
        (shared < parent.length || at.length > parent.length) &&
        (best === undefined || shared > best.shared)
      ) {
        best = { at, shared };
      }
      for (const [name, property] of Object.entries(shape.properties)) {
        queue.push({ schema: property, at: [...at, name] });
      }
    }
  }
  const found = best;
  return found?.at.map((step, index) => (index < found.shared ? parent[index]! : step));
};
