import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Predicate from "effect/Predicate";

/**
 * Deterministic JSON serialization with sorted object keys so semantically
 * identical payloads always produce the same SHA-256 payload hash.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (!Predicate.isObject(value)) {
    return JSON.stringify(value) ?? "null";
  }
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
    .join(",")}}`;
}

export const computePayloadHash = Effect.fn("PolicyKernel.computePayloadHash")(function* (
  value: unknown,
) {
  const digester = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = yield* digester.digest(Digest.sha256, bytes).pipe(Effect.orDie);
  return Hex.encode(digest);
});
