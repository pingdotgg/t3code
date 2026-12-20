import type { ScheduledTaskWebhookEndpoint } from "@t3tools/contracts";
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
  if (httpBaseUrl === null || !/^https?:\/\//i.test(httpBaseUrl)) {
    return {
      address: endpoint.path,
      copyable: false,
      note: resolve(msg("Link this environment to T3 Connect for a public URL.")),
    };
  }
  const parsedBase = URL.parse(httpBaseUrl);
  if (
    parsedBase === null ||
    parsedBase.hostname.endsWith(".invalid") ||
    parsedBase.pathname.includes("/api/ssh-bridge/")
  ) {
    return {
      address: endpoint.path,
      copyable: false,
      note: resolve(msg("Link this environment to T3 Connect for a public URL.")),
    };
  }
  const url = new URL(endpoint.path, httpBaseUrl);
  return {
    address: url.href,
    copyable: true,
    note: isLocalLoopbackHost(url.hostname)
      ? resolve(msg("Only this computer can call this address. Link T3 Connect for a public URL."))
      : resolve(
          msg(
            "Works wherever this environment's address is reachable, for example over Tailscale or your own proxy. Link T3 Connect for a public URL.",
          ),
        ),
  };
}
