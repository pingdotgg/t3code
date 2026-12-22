export const WITHHELD = "[withheld]";
export const WEBHOOK_URL_TOKEN =
  /(\/(?:v1\\*\/hooks\\*\/[0-9a-f]{16}|api\\*\/hooks)\\*\/[^/\s"'\\]+\\*\/)((?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+)/g;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Tool output can contain JSON-escaped slashes and percent-encoded token bytes.
 */
export const withoutWebhookUrlToken = (text: string) =>
  // Most text has no webhook URL. Every one that matches holds this word, however it is escaped.
  text.includes("hooks") ? text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`) : text;
