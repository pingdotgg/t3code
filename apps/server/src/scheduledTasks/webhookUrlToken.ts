export const WITHHELD = "[withheld]";
const WEBHOOK_URL_TOKEN =
  /(\/(?:v1\\*\/hooks\\*\/[0-9a-f]{16}|api\\*\/hooks)\\*\/[^/\s"'\\]+\\*\/)((?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+)/g;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Tool output can contain JSON-escaped slashes and percent-encoded token bytes.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, (match, prefix: string, token: string, offset: number) => {
    const end = offset + match.length;
    if (
      prefix.startsWith("/api/hooks/") &&
      token.length < 32 &&
      !token.includes("%") &&
      /^\.[a-zA-Z]/.test(text.slice(end, end + 2))
    ) {
      return match;
    }
    return `${prefix}${WITHHELD}`;
  });
