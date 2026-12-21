/**
 * Secrets pasted into messages. Team Relay and Slack keep messages forever for eDiscovery, so a
 * pasted secret is already exposed: the bot never uses it, and tells the person to rotate it and
 * use The Hub's secret card instead. Matching errs toward known token shapes and labelled values,
 * so ordinary text passes through.
 */

const REMOVED = "[secret removed]";

/** Whole-match patterns: the match itself is the secret. */
const TOKEN_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bglsa_[A-Za-z0-9_]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

/** Labelled patterns: the label stays so the message still reads, the value goes. */
const LABELLED_PATTERNS: ReadonlyArray<RegExp> = [
  /(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /(\b(?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?key|auth[_-]?token|token)\b["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/gi,
];

export interface PastedSecretScan {
  /** The text with each secret replaced. */
  readonly text: string;
  readonly removed: number;
}

export const removePastedSecrets = (text: string): PastedSecretScan => {
  let removed = 0;
  let out = text;
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, () => {
      removed += 1;
      return REMOVED;
    });
  }
  for (const pattern of LABELLED_PATTERNS) {
    out = out.replace(pattern, (_match, label: string) => {
      removed += 1;
      return `${label}${REMOVED}`;
    });
  }
  return { text: out, removed };
};

/** What the bot reads in place of the secret, so it can warn the person. */
export const pastedSecretNotice = (askerName: string) =>
  `[The Hub removed what looks like a secret from this message before you saw it. Messages here are kept forever, so it is exposed. Don't use or repeat any part of it. Tell ${askerName} to rotate it now, and to never paste secrets in messages: you ask for credentials with t3_bot_request_secret, and the owner gives them in The Hub's secret card.]`;
