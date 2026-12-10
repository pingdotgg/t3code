import * as NodeNet from "node:net";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { guardedLookup, isGloballyRoutable, resolveAll } from "../net/publicAddress.ts";

/**
 * Hosts that may receive webhooks although they are private or plain `http:`, for testing
 * against a local receiver. Comma-separated host names or addresses; unset denies them all.
 */
export const ALLOWED_HOSTS_ENV = "T2CODE_MCP_WEBHOOK_ALLOWED_HOSTS";

export const allowedHosts = Config.String(ALLOWED_HOSTS_ENV).pipe(
  Config.withDefault(""),
  Config.map((value) => value.split(",").filter((host) => host.trim() !== "")),
);

export class WebhookAddressRejected extends Schema.TaggedError<WebhookAddressRejected>()(
  "WebhookAddressRejected",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();

/**
 * The webhook address check and the client deliveries go through. The client resolves again
 * as it connects, to the address it checks, so DNS rebinding cannot reach a private address;
 * TLS still sees the host name. Undici's dispatcher never follows redirects.
 */
export const make = (hosts: ReadonlyArray<string>) => {
  const allowed = new Set(hosts.map((host) => host.trim().toLowerCase()));
  const check = Effect.fn("McpWebhookTransport.check")(function* (url: URL) {
    const host = hostOf(url);
    if (allowed.has(host)) return;
    const addresses =
      NodeNet.isIP(host) !== 0
        ? [host]
        : (yield* resolveAll(host).pipe(
            // A subscribe holds its slot while this runs, and a delivery's request timeout
            // does not cover it, so a slow resolver counts as no answer.
            Effect.timeout("5 seconds"),
            Effect.mapError(
              (cause) =>
                new WebhookAddressRejected({ message: `${host} could not be resolved`, cause }),
            ),
          )).map((resolved) => resolved.address);
    if (addresses.length === 0 || !addresses.every(isGloballyRoutable)) {
      return yield* new WebhookAddressRejected({ message: `${host} is not a public address` });
    }
  });
  return {
    check,
    allowsPlaintext: (url: URL) => allowed.has(hostOf(url)),
    // The Undici client statically imports undici, which a single-executable cannot load.
    layerClient: NodeHttpClient.layerNodeHttpOptions({ lookup: guardedLookup(allowed) }),
  };
};
