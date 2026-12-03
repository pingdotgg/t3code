// @effect-diagnostics globalTimers:off
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Spawning cloudflared tunnel login for 1-click browser OAuth.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tunnel metadata JSON and ~/.cloudflared/cert.pem live on local disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path join for tunnel metadata file.
import * as NodePath from "node:path";

import {
  MtalkRemoteError,
  type MtalkTunnelConfigureInput,
  type MtalkTunnelStatus,
} from "@t3tools/contracts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as CloudManagedEndpointRuntime from "../../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../../config.ts";

export const MTALK_TUNNEL_TOKEN_SECRET_NAME = "mtalk-cloudflare-tunnel-token";
const MTALK_TUNNEL_CONFIG_FILENAME = "mtalk-tunnel.json";
const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

export interface PersistedMtalkTunnelConfig {
  readonly enabled: boolean;
  readonly hostname: string;
  readonly tunnelId: string | null;
  readonly tunnelName: string | null;
}

export interface ProvisionedCloudflareTunnel {
  readonly hostname: string;
  readonly tunnelId: string;
  readonly tunnelName: string;
  readonly tunnelToken: string;
}

export function suggestMachineSlug(hostname: string): string {
  const base = hostname
    .trim()
    .toLowerCase()
    .replace(/\.local$/i, "")
    .replace(/^mtalk-/i, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return base || "mac";
}

/**
 * Builds a single-level subdomain (`mtalk-<slug>.<domain>`) so Cloudflare's
 * free Universal SSL certificate covers it automatically without Advanced Cert Manager.
 */
export function buildSingleLevelTunnelHostname(domain: string, slug: string): string {
  const cleanDomain = domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/^\.+|\.+$/g, "");
  if (!cleanDomain || !cleanDomain.includes(".")) {
    throw new Error("Base domain must be a valid domain name (e.g. example.com).");
  }
  const cleanSlug = slug
    .trim()
    .toLowerCase()
    .replace(/^mtalk-/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleanSlug) {
    throw new Error("Machine slug must contain at least one letter or number.");
  }
  const label = `mtalk-${cleanSlug}`.slice(0, 63).replace(/-+$/, "");
  return `${label}.${cleanDomain}`;
}

export function normalizeTunnelHostname(rawHostname: string): string {
  const normalized = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/^\.+|\.+$/g, "");
  if (!normalized || !normalized.includes(".") || /\s/.test(normalized)) {
    throw new Error("Tunnel hostname must be a valid domain name (e.g. mtalk-mac.example.com).");
  }
  return normalized;
}

interface CloudflareApiEnvelope<T> {
  readonly success?: boolean;
  readonly errors?: ReadonlyArray<{ readonly code?: number; readonly message?: string }>;
  readonly result?: T;
}

async function cfRequest<T>(
  apiToken: string,
  path: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const response = await fetchImpl(`${CLOUDFLARE_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiToken.trim()}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  const payload = (await response.json().catch(() => null)) as CloudflareApiEnvelope<T> | null;
  if (!response.ok || !payload?.success || payload.result === undefined) {
    const errMsg =
      payload?.errors
        ?.map((e) => e.message)
        .filter(Boolean)
        .join("; ") || `HTTP ${response.status}`;
    throw new Error(`Cloudflare API error on ${path}: ${errMsg}`);
  }
  return payload.result;
}

export interface CloudflaredOriginCert {
  readonly zoneID: string;
  readonly accountID: string;
  readonly apiToken: string;
}

export function parseCloudflaredOriginCert(pemContent: string): CloudflaredOriginCert | null {
  const match =
    /-----BEGIN ARGO TUNNEL TOKEN-----\s*([\s\S]+?)\s*-----END ARGO TUNNEL TOKEN-----/.exec(
      pemContent,
    );
  if (!match?.[1]) return null;
  try {
    const decoded = JSON.parse(
      Buffer.from(match[1].replace(/\s+/g, ""), "base64").toString("utf8"),
    ) as Partial<CloudflaredOriginCert>;
    if (
      typeof decoded.zoneID !== "string" ||
      !decoded.zoneID.trim() ||
      typeof decoded.accountID !== "string" ||
      !decoded.accountID.trim() ||
      typeof decoded.apiToken !== "string" ||
      !decoded.apiToken.trim()
    ) {
      return null;
    }
    return {
      zoneID: decoded.zoneID.trim(),
      accountID: decoded.accountID.trim(),
      apiToken: decoded.apiToken.trim(),
    };
  } catch {
    return null;
  }
}

function getDefaultOriginCertPath(): string {
  return NodePath.join(NodeOS.homedir(), ".cloudflared", "cert.pem");
}

function readCloudflaredOriginCertSync(): CloudflaredOriginCert | null {
  try {
    const certPath = getDefaultOriginCertPath();
    if (!NodeFS.existsSync(certPath)) return null;
    return parseCloudflaredOriginCert(NodeFS.readFileSync(certPath, "utf8"));
  } catch {
    return null;
  }
}

async function resolveZoneDomainFromCert(
  cert: CloudflaredOriginCert,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const zone = await cfRequest<{ readonly id?: string; readonly name?: string }>(
    cert.apiToken,
    `/zones/${encodeURIComponent(cert.zoneID)}`,
    { method: "GET" },
    fetchImpl,
  );
  const name = zone.name?.trim().toLowerCase();
  if (!name || !name.includes(".")) {
    throw new Error("Could not determine Cloudflare domain from ~/.cloudflared/cert.pem.");
  }
  return name;
}

function runCloudflaredBrowserLogin(executablePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(executablePath, ["tunnel", "login"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Cloudflare browser authorization timed out after 3 minutes."));
    }, 180_000);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0 && readCloudflaredOriginCertSync()) {
        resolve();
      } else {
        const detail = stderr.trim().split("\n").slice(-3).join(" ").trim();
        reject(
          new Error(
            detail
              ? `Cloudflare login did not complete: ${detail}`
              : `Cloudflare login exited with code ${code ?? "unknown"}.`,
          ),
        );
      }
    });
  });
}

/**
 * Auto-provisions a free Cloudflare Zero Trust Tunnel + remote ingress rule + proxied CNAME
 * using either a user-supplied scoped Cloudflare API token or ~/.cloudflared/cert.pem.
 */
export async function provisionCloudflareTunnelApi(
  input: {
    readonly apiToken: string;
    readonly domain: string;
    readonly slug: string;
    readonly localPort: number;
    readonly zoneId?: string;
    readonly accountId?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ProvisionedCloudflareTunnel> {
  const hostname = buildSingleLevelTunnelHostname(input.domain, input.slug);
  const cleanDomain = hostname.slice(hostname.indexOf(".") + 1);
  const tunnelName = hostname.slice(0, hostname.indexOf("."));

  let zoneId = input.zoneId?.trim() || "";
  let accountId = input.accountId?.trim() || "";
  if (!zoneId || !accountId) {
    const zones = await cfRequest<
      ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly account?: { id?: string };
      }>
    >(
      input.apiToken,
      `/zones?name=${encodeURIComponent(cleanDomain)}`,
      { method: "GET" },
      fetchImpl,
    );
    const zone = zones.find((z) => z.name.toLowerCase() === cleanDomain) ?? zones[0];
    if (!zone?.id || !zone.account?.id) {
      throw new Error(
        `Cloudflare zone "${cleanDomain}" was not found for this API token. Verify Zone:DNS:Edit permissions.`,
      );
    }
    zoneId = zone.id;
    accountId = zone.account.id;
  }

  // Reuse existing active tunnel with the same name if present, else create a new one.
  const existingTunnels = await cfRequest<
    ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly deleted_at?: string | null;
    }>
  >(
    input.apiToken,
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false`,
    { method: "GET" },
    fetchImpl,
  );
  let tunnelId: string;
  let tunnelToken: string;

  const existing = existingTunnels.find((t) => t.name === tunnelName && !t.deleted_at);
  if (existing) {
    tunnelId = existing.id;
    tunnelToken = await cfRequest<string>(
      input.apiToken,
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`,
      { method: "GET" },
      fetchImpl,
    );
  } else {
    const created = await cfRequest<{ readonly id: string; readonly token?: string }>(
      input.apiToken,
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`,
      {
        method: "POST",
        body: JSON.stringify({
          name: tunnelName,
          config_src: "cloudflare",
        }),
      },
      fetchImpl,
    );
    tunnelId = created.id;
    tunnelToken =
      created.token ??
      (await cfRequest<string>(
        input.apiToken,
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`,
        { method: "GET" },
        fetchImpl,
      ));
  }

  // Point remote ingress at loopback HTTP on this machine's mTalk port.
  await cfRequest<unknown>(
    input.apiToken,
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
    {
      method: "PUT",
      body: JSON.stringify({
        config: {
          ingress: [
            {
              hostname,
              service: `http://127.0.0.1:${input.localPort}`,
            },
            { service: "http_status:404" },
          ],
        },
      }),
    },
    fetchImpl,
  );

  // Upsert proxied DNS CNAME pointing hostname -> <tunnelId>.cfargotunnel.com.
  const cnameTarget = `${tunnelId}.cfargotunnel.com`;
  const existingRecords = await cfRequest<
    ReadonlyArray<{ readonly id: string; readonly type: string; readonly name: string }>
  >(
    input.apiToken,
    `/zones/${encodeURIComponent(zoneId)}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`,
    { method: "GET" },
    fetchImpl,
  );
  const recordBody = JSON.stringify({
    type: "CNAME",
    name: hostname,
    content: cnameTarget,
    proxied: true,
    ttl: 1,
  });
  if (existingRecords[0]?.id) {
    await cfRequest<unknown>(
      input.apiToken,
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(existingRecords[0].id)}`,
      { method: "PUT", body: recordBody },
      fetchImpl,
    );
  } else {
    await cfRequest<unknown>(
      input.apiToken,
      `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      { method: "POST", body: recordBody },
      fetchImpl,
    );
  }

  return { hostname, tunnelId, tunnelName, tunnelToken };
}

function readTunnelConfigSync(configPath: string): PersistedMtalkTunnelConfig | null {
  try {
    if (!NodeFS.existsSync(configPath)) return null;
    const raw = JSON.parse(
      NodeFS.readFileSync(configPath, "utf8"),
    ) as Partial<PersistedMtalkTunnelConfig>;
    if (typeof raw.hostname !== "string" || !raw.hostname.trim()) return null;
    return {
      enabled: raw.enabled !== false,
      hostname: raw.hostname.trim(),
      tunnelId: typeof raw.tunnelId === "string" ? raw.tunnelId : null,
      tunnelName: typeof raw.tunnelName === "string" ? raw.tunnelName : null,
    };
  } catch {
    return null;
  }
}

function writeTunnelConfigSync(
  configPath: string,
  config: PersistedMtalkTunnelConfig | null,
): void {
  NodeFS.mkdirSync(NodePath.dirname(configPath), { recursive: true });
  if (config === null) {
    if (NodeFS.existsSync(configPath)) NodeFS.unlinkSync(configPath);
    return;
  }
  NodeFS.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export interface CloudflareTunnelServiceShape {
  readonly status: () => Effect.Effect<MtalkTunnelStatus, MtalkRemoteError>;
  readonly configure: (
    input: MtalkTunnelConfigureInput,
  ) => Effect.Effect<MtalkTunnelStatus, MtalkRemoteError>;
  readonly disconnect: () => Effect.Effect<MtalkTunnelStatus, MtalkRemoteError>;
  readonly getPublicUrl: () => Effect.Effect<string | null>;
}

export class CloudflareTunnelService extends Context.Service<
  CloudflareTunnelService,
  CloudflareTunnelServiceShape
>()("t3/mtalk/remote/CloudflareTunnelService") {}

const make = Effect.fn("CloudflareTunnelService.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const endpointRuntime = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const relayClient = yield* RelayClient.RelayClient;

  const configPath = NodePath.join(serverConfig.stateDir, MTALK_TUNNEL_CONFIG_FILENAME);
  const configRef = yield* Ref.make<PersistedMtalkTunnelConfig | null>(
    readTunnelConfigSync(configPath),
  );
  const runtimeStatusRef =
    yield* Ref.make<CloudManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus>({
      status: "disabled",
    });
  const lastErrorRef = yield* Ref.make<string | null>(null);
  const detectedDomainCacheRef = yield* Ref.make<{
    readonly zoneID: string;
    readonly domain: string;
  } | null>(null);

  const ensureCloudflaredExecutable = Effect.fn(
    "CloudflareTunnelService.ensureCloudflaredExecutable",
  )(function* () {
    const clientStatus = yield* relayClient.resolve;
    if (clientStatus.status === "available") {
      return clientStatus.executablePath;
    }
    if (clientStatus.status === "unsupported") {
      return yield* new MtalkRemoteError({
        message: `cloudflared is not supported on ${clientStatus.platform}/${clientStatus.arch}.`,
      });
    }
    const installed = yield* relayClient.install.pipe(
      Effect.mapError(
        (err) =>
          new MtalkRemoteError({
            message: `Failed to install cloudflared: ${err.message}`,
          }),
      ),
    );
    return installed.executablePath;
  });

  const readStoredToken = () =>
    secretStore.get(MTALK_TUNNEL_TOKEN_SECRET_NAME).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Buffer.from(opt.value).toString("utf8").trim() : null,
      ),
      Effect.orElseSucceed(() => null),
    );

  const startConfiguredTunnel = Effect.fn("CloudflareTunnelService.startConfiguredTunnel")(
    function* (cfg: PersistedMtalkTunnelConfig, token: string) {
      yield* Ref.set(lastErrorRef, null);
      const clientStatus = yield* relayClient.resolve;
      if (clientStatus.status === "missing") {
        yield* relayClient.install.pipe(
          Effect.mapError(
            (err) =>
              new MtalkRemoteError({
                message: `Failed to install cloudflared: ${err.message}`,
              }),
          ),
        );
      } else if (clientStatus.status === "unsupported") {
        return yield* new MtalkRemoteError({
          message: `cloudflared is not supported on ${clientStatus.platform}/${clientStatus.arch}.`,
        });
      }

      const applied = yield* endpointRuntime.applyConfig({
        providerKind: "cloudflare_tunnel",
        connectorToken: token,
        ...(cfg.tunnelId ? { tunnelId: cfg.tunnelId } : {}),
        ...(cfg.tunnelName ? { tunnelName: cfg.tunnelName } : {}),
      });
      yield* Ref.set(runtimeStatusRef, applied);
      if (applied.status === "failed") {
        yield* Ref.set(lastErrorRef, applied.reason);
      }
      return applied;
    },
  );

  // Auto-start persisted personal tunnel on boot without blocking server startup.
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const persisted = yield* Ref.get(configRef);
      if (!persisted?.enabled) return;
      const token = yield* readStoredToken();
      if (!token) return;
      yield* startConfiguredTunnel(persisted, token).pipe(
        Effect.catch((err) =>
          Ref.set(lastErrorRef, err.message).pipe(
            Effect.andThen(Effect.logWarning("mTalk Cloudflare tunnel auto-start failed", { err })),
          ),
        ),
      );
    }),
  );

  const status: CloudflareTunnelServiceShape["status"] = Effect.fn(
    "CloudflareTunnelService.status",
  )(function* () {
    const cfg = yield* Ref.get(configRef);
    const runtimeStatus = yield* Ref.get(runtimeStatusRef);
    const lastError = yield* Ref.get(lastErrorRef);
    const clientStatus = yield* relayClient.resolve;
    const facts = yield* endpointRuntime.inspectConnector;

    const phase: MtalkTunnelStatus["phase"] =
      !cfg || !cfg.enabled
        ? "disabled"
        : runtimeStatus.status === "failed"
          ? "error"
          : runtimeStatus.status === "running"
            ? facts && (facts.readyConnections ?? 0) > 0
              ? "running"
              : "starting"
            : lastError
              ? "error"
              : "starting";

    const originCert = readCloudflaredOriginCertSync();
    let detectedDomain: string | null = null;
    if (originCert) {
      const cached = yield* Ref.get(detectedDomainCacheRef);
      if (cached && cached.zoneID === originCert.zoneID) {
        detectedDomain = cached.domain;
      } else {
        const resolved = yield* Effect.tryPromise({
          try: () => resolveZoneDomainFromCert(originCert),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (resolved) {
          detectedDomain = resolved;
          yield* Ref.set(detectedDomainCacheRef, {
            zoneID: originCert.zoneID,
            domain: resolved,
          });
        }
      }
    }

    return {
      configured: cfg !== null,
      enabled: cfg?.enabled === true,
      phase,
      hostname: cfg?.hostname ?? null,
      publicUrl: cfg?.enabled ? `https://${cfg.hostname}` : null,
      tunnelId: cfg?.tunnelId ?? null,
      tunnelName: cfg?.tunnelName ?? null,
      cloudflaredAvailable: clientStatus.status === "available",
      cloudflaredVersion: clientStatus.status === "available" ? clientStatus.version : null,
      readyConnections: facts?.readyConnections ?? null,
      suggestedSlug: suggestMachineSlug(NodeOS.hostname()),
      cloudflaredCertPresent: originCert !== null,
      detectedDomain,
      lastError,
    };
  });

  const configure: CloudflareTunnelServiceShape["configure"] = Effect.fn(
    "CloudflareTunnelService.configure",
  )(function* (input) {
    let hostname: string;
    let tunnelToken: string;
    let tunnelId: string | null = null;
    let tunnelName: string | null = null;

    if (input.mode === "cloudflared_auto") {
      const executablePath = yield* ensureCloudflaredExecutable();
      let cert = readCloudflaredOriginCertSync();
      if (!cert) {
        yield* Effect.tryPromise({
          try: () => runCloudflaredBrowserLogin(executablePath),
          catch: (cause) =>
            new MtalkRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
        cert = readCloudflaredOriginCertSync();
      }
      if (!cert) {
        return yield* new MtalkRemoteError({
          message: "Cloudflare authorization did not produce ~/.cloudflared/cert.pem.",
        });
      }
      const activeCert = cert;
      const domain =
        input.domain?.trim() ||
        (yield* Effect.tryPromise({
          try: () => resolveZoneDomainFromCert(activeCert),
          catch: (cause) =>
            new MtalkRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        }));
      yield* Ref.set(detectedDomainCacheRef, { zoneID: activeCert.zoneID, domain });
      const slug = input.slug?.trim() || suggestMachineSlug(NodeOS.hostname());
      const provisioned = yield* Effect.tryPromise({
        try: () =>
          provisionCloudflareTunnelApi({
            apiToken: activeCert.apiToken,
            domain,
            slug,
            localPort: serverConfig.port,
            zoneId: activeCert.zoneID,
            accountId: activeCert.accountID,
          }),
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      hostname = provisioned.hostname;
      tunnelToken = provisioned.tunnelToken;
      tunnelId = provisioned.tunnelId;
      tunnelName = provisioned.tunnelName;
    } else if (input.mode === "cloudflare_api") {
      const provisioned = yield* Effect.tryPromise({
        try: () =>
          provisionCloudflareTunnelApi({
            apiToken: input.apiToken,
            domain: input.domain,
            slug: input.slug,
            localPort: serverConfig.port,
          }),
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      hostname = provisioned.hostname;
      tunnelToken = provisioned.tunnelToken;
      tunnelId = provisioned.tunnelId;
      tunnelName = provisioned.tunnelName;
    } else {
      hostname = yield* Effect.try({
        try: () => normalizeTunnelHostname(input.hostname),
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      tunnelToken = input.tunnelToken.trim();
      tunnelId = input.tunnelId ?? null;
      tunnelName = input.tunnelName ?? null;
    }

    const nextConfig: PersistedMtalkTunnelConfig = {
      enabled: true,
      hostname,
      tunnelId,
      tunnelName,
    };
    yield* secretStore
      .set(MTALK_TUNNEL_TOKEN_SECRET_NAME, Buffer.from(tunnelToken, "utf8"))
      .pipe(
        Effect.mapError(
          (err) => new MtalkRemoteError({ message: `Failed to save tunnel token: ${err.message}` }),
        ),
      );
    writeTunnelConfigSync(configPath, nextConfig);
    yield* Ref.set(configRef, nextConfig);

    yield* startConfiguredTunnel(nextConfig, tunnelToken);
    return yield* status();
  });

  const disconnect: CloudflareTunnelServiceShape["disconnect"] = Effect.fn(
    "CloudflareTunnelService.disconnect",
  )(function* () {
    const applied = yield* endpointRuntime.applyConfig(null);
    yield* Ref.set(runtimeStatusRef, applied);
    yield* secretStore.remove(MTALK_TUNNEL_TOKEN_SECRET_NAME).pipe(Effect.ignore);
    writeTunnelConfigSync(configPath, null);
    yield* Ref.set(configRef, null);
    yield* Ref.set(lastErrorRef, null);
    return yield* status();
  });

  const getPublicUrl: CloudflareTunnelServiceShape["getPublicUrl"] = Effect.fn(
    "CloudflareTunnelService.getPublicUrl",
  )(function* () {
    const cfg = yield* Ref.get(configRef);
    return cfg?.enabled ? `https://${cfg.hostname}` : null;
  });

  return CloudflareTunnelService.of({
    status,
    configure,
    disconnect,
    getPublicUrl,
  });
});

export const layer = Layer.effect(CloudflareTunnelService, make());
