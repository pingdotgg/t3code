// oxlint-disable effecttsgo/node-builtin-import -- also runs in Better Auth endpoints, outside Effect.
/** Time-based one-time passwords (RFC 6238) as authenticator apps expect them, and backup codes. */
import * as NodeCrypto from "node:crypto";

const STEP_SECONDS = 30;
const DIGITS = 6;
/** Of the device's clock, in steps either way. */
const SKEW_STEPS = 1;
const ISSUER = "CabriCode";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const base32Encode = (bytes: Uint8Array): string => {
  let text = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += BASE32[(value >>> bits) & 31];
    }
  }
  return bits > 0 ? text + BASE32[(value << (5 - bits)) & 31] : text;
};

export const base32Decode = (text: string): Buffer => {
  const bytes: Array<number> = [];
  let bits = 0;
  let value = 0;
  for (const letter of text.toUpperCase().replace(/[\s=]/g, "")) {
    const index = BASE32.indexOf(letter);
    if (index < 0) throw new Error("Not base32");
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  return Buffer.from(bytes);
};

/** As long as the hash, which RFC 4226 recommends. */
export const generateTotpSecret = () => base32Encode(NodeCrypto.randomBytes(20));

export const totpStepAt = (epochMilliseconds: number) =>
  Math.floor(epochMilliseconds / 1_000 / STEP_SECONDS);

export const totpCode = (secret: string, step: number): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = NodeCrypto.createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = hash.at(-1)! & 15;
  const number = (hash.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(number).padStart(DIGITS, "0");
};

/**
 * The step whose code this is, or null. Neither the code of `lastUsedStep` nor an older one counts,
 * so that whoever saw a code being typed cannot use it again.
 */
export const matchTotp = (input: {
  readonly secret: string;
  readonly code: string;
  readonly now: number;
  readonly lastUsedStep: number | null;
}): number | null => {
  const given = Buffer.from(input.code.replace(/\s/g, ""));
  if (given.length !== DIGITS) return null;
  const current = totpStepAt(input.now);
  let matched: number | null = null;
  // All of them, whichever matches: how long it takes says nothing.
  for (let step = current - SKEW_STEPS; step <= current + SKEW_STEPS; step++) {
    const expected = Buffer.from(totpCode(input.secret, step));
    if (NodeCrypto.timingSafeEqual(given, expected) && step > (input.lastUsedStep ?? -1)) {
      matched = step;
    }
  }
  return matched;
};

export const otpauthUri = (email: string, secret: string) =>
  `otpauth://totp/${ISSUER}:${encodeURIComponent(email)}?${new URLSearchParams({
    secret,
    issuer: ISSUER,
    algorithm: "SHA1",
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  })}`;

/** Without I, L, O and U, which are easily misread. */
const BACKUP_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BACKUP_CODE_COUNT = 10;

export const generateBackupCodes = (): ReadonlyArray<string> =>
  Array.from({ length: BACKUP_CODE_COUNT }, () => {
    const code = Array.from(NodeCrypto.randomBytes(8), (byte) => BACKUP_ALPHABET[byte & 31]).join(
      "",
    );
    return `${code.slice(0, 4)}-${code.slice(4)}`;
  });

/** People leave out the hyphen, and type lowercase. */
export const hashBackupCode = (code: string) =>
  NodeCrypto.createHash("sha256")
    .update(code.toUpperCase().replace(/[^0-9A-Z]/g, ""))
    .digest("hex");
