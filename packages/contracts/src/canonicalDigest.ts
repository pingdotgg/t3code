function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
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
  // 64-bit state as two uint32 halves: BigInt math is several times slower, worst on Hermes, and
  // whole ServerConfig snapshots are hashed on every reconnect. Prime is 2^40 + 0x1b3.
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let index = 0; index < canonical.length * 2; index += 1) {
    const code = canonical.charCodeAt(index >>> 1);
    lo = (lo ^ ((index & 1) === 0 ? code & 0xff : code >>> 8)) >>> 0;
    const low = lo * 0x1b3;
    hi = (Math.imul(hi, 0x1b3) + Math.floor(low / 0x1_0000_0000) + (lo << 8)) >>> 0;
    lo = low >>> 0;
  }
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}
