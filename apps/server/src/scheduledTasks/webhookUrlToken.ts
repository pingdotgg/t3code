export const WITHHELD = "[withheld]";
// A slash can be JSON-escaped, or percent-encoded in a URL that is itself a query parameter.
export const WEBHOOK_URL_TOKEN =
  /((?:\/|%2f)(?:v1(?:\\*\/|%2f)hooks(?:\\*\/|%2f)[0-9a-f]{16}|api(?:\\*\/|%2f)hooks)(?:\\*\/|%2f)(?:(?!%2f)[^/\s"'\\])+(?:\\*\/|%2f))((?:[a-z0-9_-]|%[\da-f]{2})+)/gi;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Tool output can contain JSON-escaped slashes and percent-encoded token bytes.
 */
export const withoutWebhookUrlToken = (text: string) =>
  // Most text has no webhook URL. Every one that matches holds this word, however it is escaped.
  text.includes("hooks") ? text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`) : text;
