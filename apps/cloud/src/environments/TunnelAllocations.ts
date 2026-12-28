// oxlint-disable effecttsgo/node-builtin-import -- hashes inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  RelayManagedEndpoint,
  RelayManagedEndpointOrigin,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import { and, eq, isNull, sql } from "drizzle-orm";

import type * as CloudConfig from "../config.ts";
import type { CloudDatabase } from "../db.ts";
import { tunnelAllocations } from "../persistence/schema.ts";

type EndpointConfig = Pick<
  CloudConfig.CloudConfig["Service"],
  "tunnelBaseDomain" | "publicOrigin" | "webOrigins"
>;

/**
 * Names a machine's hostname. It covers the owner because environment ids are not secret: an id
 * alone must not lead to, or collide with, another account's endpoint.
 */
export const endpointKeyFor = (ownerUserId: string, environmentId: string): string =>
  NodeCrypto.createHash("sha256")
    .update(`${ownerUserId}\0${environmentId}`)
    .digest("hex")
    .slice(0, 32);

export const endpointHostname = (config: EndpointConfig, endpointKey: string): string =>
  `${endpointKey}.${config.tunnelBaseDomain}`;

const hostnameOf = (host: string | undefined) =>
  host?.toLowerCase().replace(/\.?(:\d+)?$/, "") ?? "";

const subdomainOf = ({ tunnelBaseDomain }: EndpointConfig, host: string | undefined) => {
  const hostname = hostnameOf(host);
  return hostname.endsWith(`.${tunnelBaseDomain}`)
    ? hostname.slice(0, -tunnelBaseDomain.length - 1)
    : null;
};

/**
 * True for every name under the tunnel domain except the cloud's own, which may share that domain.
 * Unknown names count too: none of them may reach the cloud's own API.
 */
export const isTunnelHost = (config: EndpointConfig, host: string | undefined): boolean =>
  subdomainOf(config, host) !== null &&
  ![config.publicOrigin, ...config.webOrigins].some(
    (origin) => new URL(origin).hostname === hostnameOf(host),
  );

/** The endpoint key a `Host` header names, or null when it names none. */
export const endpointKeyFromHost = (
  config: EndpointConfig,
  host: string | undefined,
): string | null => {
  const subdomain = subdomainOf(config, host);
  return subdomain !== null && /^[0-9a-f]{32}$/.test(subdomain) ? subdomain : null;
};

/** Tunnel hostnames share the cloud's own scheme and port: one listener serves both. */
export const managedEndpoint = (
  config: EndpointConfig,
  endpointKey: string,
): RelayManagedEndpoint => {
  const url = new URL(config.publicOrigin);
  url.hostname = endpointHostname(config, endpointKey);
  const httpBaseUrl = url.href;
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  return { httpBaseUrl, wsBaseUrl: url.href, providerKind: "cabricode_tunnel" };
};

export const hashConnectorToken = (token: string): string =>
  NodeCrypto.createHash("sha256").update(token).digest("base64url");

/**
 * Gives the endpoint a new generation and connector token, which retires every earlier one. Call
 * inside a transaction that holds the endpoint's link row.
 */
export const provisionTunnel = async (
  tx: CloudDatabase,
  config: EndpointConfig,
  input: {
    readonly orgId: string;
    readonly environmentId: string;
    readonly endpointKey: string;
    readonly origin: RelayManagedEndpointOrigin;
  },
): Promise<RelayManagedEndpointRuntimeConfig> => {
  const [previous] = await tx
    .select({
      generation: tunnelAllocations.generation,
      tunnelId: tunnelAllocations.tunnelId,
      releasedAt: tunnelAllocations.releasedAt,
    })
    .from(tunnelAllocations)
    .where(eq(tunnelAllocations.endpointKey, input.endpointKey))
    .for("update");
  const generation = (previous?.generation ?? 0) + 1;
  const connectorToken = `cctun_${generation}_${NodeCrypto.randomBytes(32).toString("base64url")}`;
  const row = {
    // Named, not spread: a caller passes its whole link, whose `createdAt` is not this row's.
    orgId: input.orgId,
    environmentId: input.environmentId,
    endpointKey: input.endpointKey,
    origin: input.origin,
    hostname: endpointHostname(config, input.endpointKey),
    tunnelId:
      previous && previous.releasedAt === null ? previous.tunnelId : NodeCrypto.randomUUID(),
    generation,
    connectorTokenHash: hashConnectorToken(connectorToken),
    releasedAt: null,
    updatedAt: sql`now()`,
  };
  await tx
    .insert(tunnelAllocations)
    .values(row)
    .onConflictDoUpdate({ target: tunnelAllocations.endpointKey, set: row });
  return {
    providerKind: "cabricode_tunnel",
    connectorToken,
    tunnelId: row.tunnelId,
    tunnelName: row.hostname,
  };
};

/** The link keeps its hostname; the next provision gets a new token. False when it had no tunnel. */
export const releaseTunnel = async (db: CloudDatabase, endpointKey: string): Promise<boolean> => {
  const released = await db
    .update(tunnelAllocations)
    .set({ releasedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(eq(tunnelAllocations.endpointKey, endpointKey), isNull(tunnelAllocations.releasedAt)),
    )
    .returning({ endpointKey: tunnelAllocations.endpointKey });
  return released.length > 0;
};
