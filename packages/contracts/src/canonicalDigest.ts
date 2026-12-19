import * as Duration from "effect/Duration";

const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Duration.isDuration(value)) {
    return JSON.stringify(Duration.toMillis(value)) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`).join(",")}}`;
}

/** Deterministic 64-bit FNV-1a hex digest of canonical JSON, safe across Node, web, and Hermes. */
export function canonicalJsonDigest(value: unknown): string {
  const canonical = canonicalizeJson(value);
  let hash = FNV1A_64_OFFSET_BASIS;
  for (let index = 0; index < canonical.length; index += 1) {
    const code = canonical.charCodeAt(index);
    hash ^= BigInt(code & 0xff);
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
    hash ^= BigInt((code >>> 8) & 0xff);
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}
