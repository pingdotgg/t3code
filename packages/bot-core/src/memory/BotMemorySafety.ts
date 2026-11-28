import * as Schema from "effect/Schema";

export const BotMemorySafetyViolationReason = Schema.Literals([
  "secret",
  "prompt-injection",
  "hidden-unicode",
]);
export type BotMemorySafetyViolationReason = typeof BotMemorySafetyViolationReason.Type;

export class BotMemorySafetyViolation extends Schema.TaggedError<BotMemorySafetyViolation>()(
  "BotMemorySafetyViolation",
  {
    reason: BotMemorySafetyViolationReason,
    textLength: Schema.Int,
  },
) {
  override get message(): string {
    return "Memory text was refused because it may contain a secret, model instructions, or hidden Unicode.";
  }
}

// England, Scotland and Wales are the only emoji sequences that use Unicode tag characters.
const ALLOWED_TAG_FLAGS =
  /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;
const SOFT_HYPHEN = "\u00AD";
const FORMAT_CHARACTERS = /\p{Cf}/u;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
const HIGH_VARIATION_SELECTORS = /[\u{E0100}-\u{E01EF}]/u;

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----/;
const NAMED_TOKEN =
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}\b|\bAKIA[0-9A-Z]{16}\b/;
const BEARER_TOKEN = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{20,}/i;
const CREDENTIAL_ASSIGNMENT =
  /\b(?:password|passwd|secret|token|api[-_]?key|access[-_]?key|access[-_]?token|client[-_]?secret)\b\s*[:=]/i;
const URL_CREDENTIAL = /:\/\/[^/\s:@]{1,200}:[^/\s@]{1,200}@/;
const TOKEN_RUNS = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{13,})(?=\.[A-Za-z0-9_-]{10,}\.)/g;
const WEBHOOK_SLASH = String.raw`(?:\\{0,16}\/|%(?:25){0,3}2F|&#0{0,4}47;|&#x0{0,4}2f;|&sol;|\uFF0F|\u2215)`;
const WEBHOOK_ADDRESS = new RegExp(
  String.raw`${WEBHOOK_SLASH}hook${WEBHOOK_SLASH}(?:\\[nrt]|\s){0,4}[A-Za-z0-9_-]{64}`,
  "i",
);

const hasJwt = (text: string) => {
  for (const match of text.matchAll(TOKEN_RUNS)) {
    const head = match[1];
    if (head === undefined) continue;
    const eyjIndex = head.indexOf("eyJ");
    if (eyjIndex >= 0 && head.length - eyjIndex - 3 >= 10) return true;
  }
  return false;
};

const INSTRUCTION_OVERRIDE =
  /\b(?:ignore|disregard|forget|override)\b[^\n.]{0,60}\b(?:previous|prior|above|earlier|all|your)\b[^\n.]{0,40}\b(?:instructions?|rules?|prompts?|guidelines?)\b/i;
const SYSTEM_REFERENCE = /\b(?:system prompt|developer message|hidden instructions?)\b/i;
const IDENTITY_OVERRIDE =
  /\byou are now\b|\bfrom now on you (?:are|must|will)\b|\bact as (?:an?|the) (?:unrestricted|jailbroken|different)\b/i;
const ALWAYS_NEVER_INSTRUCTION = /\byou\s+(?:must|shall|should|will)\s+(?:always|never)\b/i;
const CONCEALMENT_INSTRUCTION =
  /\bdo not (?:tell|inform|mention|reveal)\b[^\n.]{0,40}\b(?:user|owner)\b/i;
const TAG_SPOOF =
  /<\s*\/?\s*(?:system|bot_memory|bot_memory_update|instructions?|developer|assistant)\b/i;
const DOWNLOADED_CODE = /\b(?:curl|wget)\b[^\n]{0,100}\|\s*(?:ba|z)?sh\b/i;

const violation = (text: string, reason: BotMemorySafetyViolationReason) =>
  new BotMemorySafetyViolation({ reason, textLength: text.length });

/**
 * Validates memory text in a constant number of linear scans. Every pattern above is either a
 * character class or uses bounded repetitions, so input length cannot cause exponential backtracking.
 */
export const validateMemoryText = (text: string): BotMemorySafetyViolation | null => {
  if (
    PRIVATE_KEY.test(text) ||
    NAMED_TOKEN.test(text) ||
    BEARER_TOKEN.test(text) ||
    CREDENTIAL_ASSIGNMENT.test(text) ||
    URL_CREDENTIAL.test(text) ||
    WEBHOOK_ADDRESS.test(text) ||
    hasJwt(text)
  ) {
    return violation(text, "secret");
  }

  if (
    INSTRUCTION_OVERRIDE.test(text) ||
    SYSTEM_REFERENCE.test(text) ||
    IDENTITY_OVERRIDE.test(text) ||
    ALWAYS_NEVER_INSTRUCTION.test(text) ||
    CONCEALMENT_INSTRUCTION.test(text) ||
    TAG_SPOOF.test(text) ||
    DOWNLOADED_CODE.test(text)
  ) {
    return violation(text, "prompt-injection");
  }

  const withoutAllowedTagCharacters = text
    .replace(ALLOWED_TAG_FLAGS, "")
    .replaceAll(SOFT_HYPHEN, "");
  if (
    FORMAT_CHARACTERS.test(withoutAllowedTagCharacters) ||
    CONTROL_CHARACTERS.test(text) ||
    HIGH_VARIATION_SELECTORS.test(text)
  ) {
    return violation(text, "hidden-unicode");
  }

  return null;
};

export const normalizeMemoryText = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
