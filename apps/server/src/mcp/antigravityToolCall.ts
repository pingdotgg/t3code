import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

// TypeScript's lib does not yet type JSON.rawJSON or the reviver's source-text context (Node 22+).
const RawJson = JSON as unknown as {
  rawJSON(text: string): object;
  isRawJSON(value: unknown): boolean;
};
// Doubles would round 64-bit IDs; numbers go upstream with the digits they came with.
const keepNumberText = (_key: string, value: unknown, context?: { source?: string }) =>
  typeof value === "number" && context?.source !== undefined
    ? RawJson.rawJSON(context.source)
    : value;

export const parseKeepingNumbers = (text: string): unknown => JSON.parse(text, keepNumberText);
export const isJsonObject = (value: unknown): value is { readonly [key: string]: unknown } =>
  Predicate.isReadonlyObject(value) && !Array.isArray(value) && !RawJson.isRawJSON(value);

const decodeQuotedKey = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));
const unwrapKey = (key: string) =>
  key.startsWith('"') && key.endsWith('"')
    ? Option.getOrElse(decodeQuotedKey(key), () => key)
    : key;

const unwrapKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(unwrapKeys);
  if (!isJsonObject(value)) return value;
  const entries = Object.entries(value).map(([key, entry]) => [key, unwrapKeys(entry)] as const);
  const unwrapped = entries.map(([key, entry]) => [unwrapKey(key), entry] as const);
  // Two keys that would become one stay as sent, so no value is lost.
  return Object.fromEntries(
    new Set(unwrapped.map(([key]) => key)).size === entries.length ? unwrapped : entries,
  );
};

const rewrite = Option.liftThrowable((text: string) => {
  const message = parseKeepingNumbers(text);
  if (!isJsonObject(message) || message.method !== "tools/call") return undefined;
  const { params } = message;
  if (!Predicate.isReadonlyObject(params)) return undefined;
  return new TextEncoder().encode(
    JSON.stringify({
      ...message,
      params: { ...params, arguments: unwrapKeys(params.arguments) },
    }),
  );
});

/** Whether a body holds a string that starts with a quote, as every wrapped key does. */
export const mayHoldQuotedKeys = (body: Uint8Array) =>
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).includes('"\\"');

/**
 * Antigravity sends some argument keys as JSON string literals: `a@b` arrives as `"a@b"`, and a key
 * that really is `"a"` as `"\"a\""`. Decoding a key once gives the name the agent was given.
 */
export const unwrapQuotedArgumentKeys = (body: Uint8Array): Uint8Array =>
  Option.getOrUndefined(rewrite(new TextDecoder().decode(body))) ?? body;
