import type { ScheduledTaskWebhookEndpoint } from "@t3tools/contracts/scheduledTask";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export interface WebhookAddress {
  readonly address: string;
  readonly copyable: boolean;
  readonly note: string | null;
}

export function webhookAddress(
  endpoint: ScheduledTaskWebhookEndpoint,
  httpBaseUrl: string | null,
  resolve: M = mSource,
): WebhookAddress {
  if (endpoint.url !== null) {
    return { address: endpoint.url, copyable: true, note: null };
  }
  if (httpBaseUrl === null) {
    return {
      address: endpoint.path,
      copyable: false,
      note: resolve(msg("Link this environment to Pipeline Connect for a public URL.")),
    };
  }
  const url = new URL(endpoint.path, httpBaseUrl);
  return {
    address: url.href,
    copyable: true,
    note: isLocalLoopbackHost(url.hostname)
      ? resolve(
          msg("Only this computer can call this address. Link Pipeline Connect for a public URL."),
        )
      : resolve(
          msg(
            "Works wherever this environment's address is reachable, for example over Tailscale or your own proxy. Link Pipeline Connect for a public URL.",
          ),
        ),
  };
}
