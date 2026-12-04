// Each step records what it learned in `facts` as it goes, so a failure part
// way still leaves the caller the ids it needs to clean up.
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

import { TIMEOUT, type Http } from "./http.ts";
import { base64 } from "./jwt.ts";

const API_BASE_URL = "https://api.cloudflare.com/client/v4";

const DNS_LABEL_MAX_LENGTH = 63;

/** Lowercase letters, digits and single dashes. */
export const slug = (value: string) =>
  value
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

export const normalizeDomain = (domain: string) =>
  domain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");

export const isDnsName = (name: string) =>
  name.length <= 253 &&
  name
    .split(".")
    .every(
      (label) =>
        label.length <= DNS_LABEL_MAX_LENGTH && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    );

/** The hostname and tunnel name an environment keeps for as long as it has a tunnel. */
export function tunnelNames(namespace: string, baseDomain: string, environmentHex: string) {
  const hash = bytesToHex(sha256(utf8ToBytes(`${namespace}:${environmentHex}`))).slice(0, 16);
  const label = slug(namespace)
    .slice(0, DNS_LABEL_MAX_LENGTH - hash.length - 1)
    .replace(/-+$/g, "");
  return {
    hostname: `${label}-${hash}.${normalizeDomain(baseDomain)}`,
    tunnel_name: `t3coderelay-managedendpoint-${slug(namespace)}-${hash}`,
  };
}

export const endpointUrls = (hostname: string) => ({
  http_base_url: `https://${hostname}/`,
  ws_base_url: `wss://${hostname}/ws`,
});

export type CloudflareConfig = {
  api_token: string;
  account_id: string;
  zone_id: string;
};

export type TunnelTarget = {
  hostname: string;
  tunnel_name: string;
  origin_port: number;
  origin_host: string;
};
export type TunnelFacts = { tunnel_id: string; dns_record_id: string };

class NotFound extends Error {}

// Cloudflare refuses to delete a tunnel that still has connections (1022).
class InUse extends Error {}

// Cloudflare's API limit is per account, so one 429 holds back every tunnel
// job (`cloudflare_pause`). Retry-After is in seconds.
const DEFAULT_RATE_LIMIT_PAUSE_MS = 30_000;
const MAX_RATE_LIMIT_PAUSE_MS = 2 * 60_000;

export class RateLimited extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

export function rateLimitPauseMs(retryAfter: string | null | undefined) {
  const seconds = Number(retryAfter?.trim() || Number.NaN);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(Math.ceil(seconds * 1000), MAX_RATE_LIMIT_PAUSE_MS)
    : DEFAULT_RATE_LIMIT_PAUSE_MS;
}

// One API call. Errors name the step and Cloudflare's reason, never the token.
export function call<T>(
  http: Http,
  config: CloudflareConfig,
  step: string,
  method: string,
  path: string,
  body?: object,
): T {
  let status = 0;
  let text = "";
  let retryAfter: string | null | undefined;
  try {
    const response = http.fetch(`${API_BASE_URL}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.api_token}`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : "",
      timeout: TIMEOUT,
    });
    status = response.status;
    text = response.text();
    retryAfter = response.headers?.get("retry-after");
  } catch (error) {
    throw new Error(`${step}: ${String(error)}`, { cause: error });
  }
  let json: { success?: boolean; errors?: { code?: number; message?: string }[]; result?: T } = {};
  try {
    json = JSON.parse(text);
  } catch {}
  if (status >= 200 && status < 300 && json.success !== false) return json.result as T;
  const reason = json.errors?.map((error) => `${error.code}: ${error.message}`).join("; ");
  const message = `${step}: Cloudflare returned ${status}${reason ? ` (${reason.slice(0, 300)})` : ""}`;
  if (status === 429) throw new RateLimited(message, rateLimitPauseMs(retryAfter));
  if (json.errors?.some((error) => error.code === 1022)) throw new InUse(message);
  throw status === 404 ? new NotFound(message) : new Error(message);
}

function ignoreNotFound(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (!(error instanceof NotFound)) throw error;
  }
}

const tunnelsPath = (config: CloudflareConfig) =>
  `/accounts/${encodeURIComponent(config.account_id)}/cfd_tunnel`;
const dnsPath = (config: CloudflareConfig) =>
  `/zones/${encodeURIComponent(config.zone_id)}/dns_records`;

type Tunnel = { id?: string | null; name?: string | null };

function findTunnel(http: Http, config: CloudflareConfig, name: string) {
  const query = `?name=${encodeURIComponent(name)}&is_deleted=false`;
  const tunnels = call<Tunnel[]>(http, config, "list tunnels", "GET", tunnelsPath(config) + query);
  return tunnels?.find((tunnel) => tunnel.name === name)?.id || "";
}

function dnsRecordIds(http: Http, config: CloudflareConfig, hostname: string) {
  const query = `?name=${encodeURIComponent(hostname)}`;
  const records = call<{ id?: string; name?: string }[]>(
    http,
    config,
    "list DNS records",
    "GET",
    dnsPath(config) + query,
  );
  return (records ?? []).flatMap((record) =>
    record.id && normalizeDomain(record.name ?? "") === hostname ? [record.id] : [],
  );
}

const deleteDnsRecord = (http: Http, config: CloudflareConfig, id: string) =>
  ignoreNotFound(() =>
    call(
      http,
      config,
      "delete DNS record",
      "DELETE",
      `${dnsPath(config)}/${encodeURIComponent(id)}`,
    ),
  );

// Points the hostname's record at the tunnel: the saved record if it still
// exists, else one already named for the hostname (dropping duplicates), else a
// new one.
function ensureDnsRecord(
  http: Http,
  config: CloudflareConfig,
  hostname: string,
  tunnelId: string,
  saved: string,
) {
  const record = {
    type: "CNAME",
    name: hostname,
    content: `${tunnelId}.cfargotunnel.com`,
    ttl: 1,
    proxied: true,
  };
  const ids = dnsRecordIds(http, config, hostname);
  const kept = ids.includes(saved) ? saved : ids[0];
  if (!kept) {
    return call<{ id: string }>(http, config, "create DNS record", "POST", dnsPath(config), record)
      .id;
  }
  for (const id of ids) if (id !== kept) deleteDnsRecord(http, config, id);
  const path = `${dnsPath(config)}/${encodeURIComponent(kept)}`;
  call(http, config, "update DNS record", "PUT", path, record);
  return kept;
}

/** Brings the environment's tunnel up and returns its connector token. */
export function provisionTunnel(
  http: Http,
  config: CloudflareConfig,
  target: TunnelTarget,
  facts: TunnelFacts,
) {
  const name = target.tunnel_name;
  let tunnelId = findTunnel(http, config, name);
  if (!tunnelId) {
    const created = call<Tunnel>(http, config, "create tunnel", "POST", tunnelsPath(config), {
      name,
      config_src: "cloudflare",
    });
    if (!created?.id || created.name !== name) {
      throw new Error("create tunnel: Cloudflare returned an unexpected tunnel");
    }
    tunnelId = created.id;
  }
  facts.tunnel_id = tunnelId;
  const tunnelPath = `${tunnelsPath(config)}/${encodeURIComponent(tunnelId)}`;
  call(http, config, "configure tunnel", "PUT", `${tunnelPath}/configurations`, {
    config: {
      ingress: [
        {
          hostname: target.hostname,
          service: `http://${target.origin_host.includes(":") ? `[${target.origin_host}]` : target.origin_host}:${target.origin_port}`,
        },
        { service: "http_status:404" },
      ],
    },
  });
  facts.dns_record_id = ensureDnsRecord(
    http,
    config,
    target.hostname,
    tunnelId,
    facts.dns_record_id,
  );
  const token = call<string>(http, config, "get tunnel token", "GET", `${tunnelPath}/token`);
  if (typeof token !== "string" || !token) {
    throw new Error("get tunnel token: Cloudflare returned no token");
  }
  return token;
}

/**
 * Deletes the tunnel and keeps the DNS record, so a later provision reuses the
 * endpoint URL. `secret` (32 bytes the host can't know) replaces the tunnel's
 * secret if a running connector keeps reconnecting and blocks the delete.
 */
export function releaseTunnel(
  http: Http,
  config: CloudflareConfig,
  target: TunnelTarget,
  facts: TunnelFacts,
  secret: Uint8Array,
) {
  const id = facts.tunnel_id || findTunnel(http, config, target.tunnel_name);
  if (id) {
    const tunnelPath = `${tunnelsPath(config)}/${encodeURIComponent(id)}`;
    // A stopped connector's connections linger for minutes, and Cloudflare
    // refuses to delete a tunnel that still has any.
    const deleteTunnel = () => {
      ignoreNotFound(() =>
        call(http, config, "clean up tunnel connections", "DELETE", `${tunnelPath}/connections`),
      );
      ignoreNotFound(() => call(http, config, "delete tunnel", "DELETE", tunnelPath));
    };
    try {
      deleteTunnel();
    } catch (error) {
      if (!(error instanceof InUse)) throw error;
      ignoreNotFound(() =>
        call(http, config, "rotate tunnel secret", "PATCH", tunnelPath, {
          tunnel_secret: base64(secret),
        }),
      );
      deleteTunnel();
    }
  }
  facts.tunnel_id = "";
}

/** Deletes the DNS record and the tunnel. */
export function deprovisionTunnel(
  http: Http,
  config: CloudflareConfig,
  target: TunnelTarget,
  facts: TunnelFacts,
  secret: Uint8Array,
) {
  const ids = facts.dns_record_id
    ? [facts.dns_record_id]
    : dnsRecordIds(http, config, target.hostname);
  for (const id of ids) deleteDnsRecord(http, config, id);
  facts.dns_record_id = "";
  releaseTunnel(http, config, target, facts, secret);
}
