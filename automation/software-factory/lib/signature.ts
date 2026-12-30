// TruSphere signs `${t}.${rawBody}` (webhookSignature.ts) and its own verifier allows 5 minutes.
// The relay holds deliveries while this server is offline, so a genuine one can be days old:
// accept up to 7 days and leave replays to the run keys (one per event id and one per item).
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a plain helper the workflow wraps; Effect's crypto has no HMAC.
import * as NodeCrypto from "node:crypto";

export const SIGNATURE_HEADER = "x-trusphere-signature";
export const MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

const parse = (header: string) => {
  const parts = new Map<string, Array<string>>();
  for (const piece of header.split(",")) {
    const index = piece.indexOf("=");
    if (index <= 0) continue;
    const key = piece.slice(0, index).trim();
    parts.set(key, [...(parts.get(key) ?? []), piece.slice(index + 1).trim()]);
  }
  return parts;
};

export type SignatureVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export const verifySignature = (
  secret: string,
  rawBody: string,
  header: string | undefined,
  options: { readonly now: number; readonly maxAgeSeconds?: number },
): SignatureVerdict => {
  if (header === undefined || header.trim() === "") return { ok: false, reason: "no signature" };
  const parts = parse(header);
  const timestamp = Number(parts.get("t")?.[0]);
  if (!Number.isSafeInteger(timestamp)) return { ok: false, reason: "no signature timestamp" };
  const age = options.now - timestamp;
  // A little clock skew forward is fine; a timestamp from the future beyond that is not.
  if (age < -300) return { ok: false, reason: "signature timestamp is in the future" };
  if (age > (options.maxAgeSeconds ?? MAX_AGE_SECONDS)) {
    return { ok: false, reason: "signature is older than 7 days" };
  }
  const expected = NodeCrypto.createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest();
  const matches = (parts.get("v1") ?? []).some((candidate) => {
    if (!/^[0-9a-f]+$/i.test(candidate)) return false;
    const actual = Buffer.from(candidate, "hex");
    return actual.length === expected.length && NodeCrypto.timingSafeEqual(actual, expected);
  });
  return matches ? { ok: true } : { ok: false, reason: "signature does not match" };
};

/** What TruSphere sends, for tests and for anyone replaying a delivery by hand. */
export const signatureHeader = (secret: string, rawBody: string, timestamp: number) =>
  `t=${timestamp},v1=${NodeCrypto.createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex")}`;
