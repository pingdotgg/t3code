export const WITHHELD = "[withheld]";
// The host's own route, T3 Connect's module route (`hookRouteUrl` in
// SpacetimeRelay.ts), and the Worker relay's, still in older threads.
const WEBHOOK_URL_TOKEN =
  /(\/(?:api\/hooks|route\/hooks\?t3=[0-9a-f]{32}|v1\/hooks\/[0-9a-f]{16})\/[^/\s"'\\]+\/)[A-Za-z0-9_-]+/g;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Matches the URL as the server prints it, not an escaped or split one.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);
