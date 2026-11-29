import {
  type BotConnectedAppAuthKind,
  type BotConnectedAppCatalogEntry,
  type BotConnectedAppCategory,
  type BotConnectedAppConfigureInput,
  type BotConnectedAppScope,
  type BotConnectedAppSetupRecipe,
  type BotConnectedAppStatus,
  BotOperationError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotStore from "./BotStore.ts";

const CONNECTED_APPS_SETTING_KEY = "connected_apps_v1";
const textEncoder = new TextEncoder();

interface BuiltInCatalogDefinition {
  readonly id: string;
  readonly name: string;
  readonly category: BotConnectedAppCategory;
  readonly description: string;
  readonly icon: string;
  readonly authKind: BotConnectedAppAuthKind;
  readonly defaultScope: BotConnectedAppScope;
  readonly setupHint: string;
  readonly envVars: ReadonlyArray<string>;
  readonly defaultMcpUrl?: string | undefined;
  readonly docsUrl?: string | undefined;
}

const BUILTIN_CATALOG: ReadonlyArray<BuiltInCatalogDefinition> = [
  {
    id: "github",
    name: "GitHub",
    category: "developer",
    description: "Read and triage repositories, issues, and pull requests.",
    icon: "github",
    authKind: "builtin",
    defaultScope: "read",
    setupHint:
      "Uses mncode's GitHub source-control connection, GH_TOKEN, or a dedicated GitHub MCP endpoint.",
    envVars: ["GITHUB_MCP_URL", "GH_TOKEN", "GITHUB_TOKEN"],
  },
  {
    id: "linear",
    name: "Linear",
    category: "project_management",
    description: "Read and triage Linear issues, cycles, and teams.",
    icon: "square-kanban",
    authKind: "builtin",
    defaultScope: "read",
    setupHint:
      "Uses mncode's Linear issue-tracker connection, LINEAR_API_KEY, or a dedicated Linear MCP endpoint.",
    envVars: ["LINEAR_MCP_URL", "LINEAR_API_KEY"],
  },
  {
    id: "slack",
    name: "Slack",
    category: "messaging",
    description: "Read channels and DMs, draft replies, and post updates via MCP.",
    icon: "messages-square",
    authKind: "mcp",
    defaultScope: "read",
    setupHint:
      "Configure a Streamable HTTP Slack MCP server URL or use the Composio MCP Hub preset.",
    envVars: ["SLACK_MCP_URL"],
  },
  {
    id: "gmail",
    name: "Gmail",
    category: "email",
    description: "Read, summarize, and draft emails via MCP.",
    icon: "mail",
    authKind: "mcp",
    defaultScope: "read",
    setupHint:
      "Configure a Streamable HTTP Gmail MCP server URL or use the Composio MCP Hub preset.",
    envVars: ["GMAIL_MCP_URL"],
  },
  {
    id: "notion",
    name: "Notion",
    category: "documents",
    description: "Search and update Notion documents and databases via MCP.",
    icon: "notebook",
    authKind: "mcp",
    defaultScope: "read",
    setupHint:
      "Configure a Streamable HTTP Notion MCP server URL or use the Composio MCP Hub preset.",
    envVars: ["NOTION_MCP_URL"],
  },
  {
    id: "google_calendar",
    name: "Google Calendar",
    category: "calendar",
    description: "Inspect schedules, availability, and calendar events via MCP.",
    icon: "calendar-days",
    authKind: "mcp",
    defaultScope: "read",
    setupHint:
      "Configure a Streamable HTTP Google Calendar MCP server URL or use the Composio MCP Hub preset.",
    envVars: ["GOOGLE_CALENDAR_MCP_URL"],
  },
  {
    id: "composio",
    name: "Composio MCP Hub",
    category: "integration",
    description: "Optional SaaS MCP hub preset for OAuth-backed third-party apps.",
    icon: "blocks",
    authKind: "composio",
    defaultScope: "read",
    setupHint: "Set https://connect.composio.dev/mcp (or your hub URL) and store its API key.",
    envVars: ["COMPOSIO_MCP_URL", "COMPOSIO_API_KEY"],
    defaultMcpUrl: "https://connect.composio.dev/mcp",
    docsUrl: "https://docs.composio.dev/docs/composio-connect",
  },
];

const PersistedConnectedAppEntry = Schema.Struct({
  appId: Schema.String,
  mcpUrl: Schema.NullOr(Schema.String),
  scope: Schema.Literals(["read", "write"]),
  hasSecret: Schema.Boolean,
  updatedAt: Schema.String,
});
type PersistedConnectedAppEntry = typeof PersistedConnectedAppEntry.Type;

const PersistedConnectedAppsConfig = Schema.Struct({
  version: Schema.Literal(1),
  apps: Schema.Record(Schema.String, PersistedConnectedAppEntry),
});
type PersistedConnectedAppsConfig = typeof PersistedConnectedAppsConfig.Type;

const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedConnectedAppsConfig),
);
const encodeConfig = Schema.encodeEffect(Schema.fromJsonString(PersistedConnectedAppsConfig));

const EMPTY_CONFIG: PersistedConnectedAppsConfig = { version: 1, apps: {} };

const canonicalConnectedAppId = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");

const connectedAppSecretName = (canonicalId: string): string => `bot-connected-app-${canonicalId}`;

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata.azure.internal",
]);

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: Array<number> = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  // 0.0.0.0/8 (unspecified/current network)
  if (a === 0) return true;
  // 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS)
  if (a === 169 && b === 254) return true;
  // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(raw: string): ReadonlyArray<number> | null {
  const zoneIdx = raw.indexOf("%");
  const ip = zoneIdx === -1 ? raw : raw.slice(0, zoneIdx);
  const parts = ip.split("::");
  if (parts.length > 2) return null;

  const parseSide = (side: string): Array<number> | null => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const groups: Array<number> = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(token);
        if (v4 === null) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(parts[0]!);
  if (left === null) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(parts[1]!);
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isBlockedIpv6(groups: ReadonlyArray<number>): boolean {
  // ::/128 (unspecified)
  if (groups.every((g) => g === 0)) return true;
  // fe80::/10 (link-local)
  if ((groups[0]! & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (multicast)
  if ((groups[0]! & 0xff00) === 0xff00) return true;
  // fd00:ec2::254 (AWS IPv6 IMDS)
  if (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  ) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return isBlockedIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }
  return false;
}

function stripHostDecorators(hostname: string): string {
  let normalized = hostname.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  while (normalized.endsWith(".")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isLoopbackHost(normalizedHost: string): boolean {
  if (normalizedHost === "localhost" || normalizedHost === "127.0.0.1") return true;
  if (normalizedHost.includes(":")) {
    const groups = parseIpv6Groups(normalizedHost);
    if (
      groups !== null &&
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    ) {
      return true;
    }
  }
  return false;
}

function sanitizeEndpointUrlForDisplay(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const parsed = new URL(raw);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeEndpointUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("MCP endpoint URL must use https:// (or http:// for loopback only).");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("MCP endpoint URL must not embed credentials.");
  }

  const host = stripHostDecorators(parsed.hostname);
  if (host.length === 0 || BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error("MCP endpoint URL host is not allowed.");
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4 !== null && isBlockedIpv4(ipv4)) {
    throw new Error("MCP endpoint URL must not target link-local, metadata, or multicast IPs.");
  }
  if (host.includes(":")) {
    const ipv6 = parseIpv6Groups(host);
    if (ipv6 === null || isBlockedIpv6(ipv6)) {
      throw new Error("MCP endpoint URL must not target link-local, metadata, or multicast IPs.");
    }
  }

  if (parsed.protocol === "http:" && !isLoopbackHost(host)) {
    throw new Error("Plain http:// MCP endpoints are only allowed on loopback hosts.");
  }

  return parsed.toString();
}

export class BotConnectedAppsService extends Context.Service<
  BotConnectedAppsService,
  {
    readonly listCatalog: () => Effect.Effect<
      ReadonlyArray<BotConnectedAppCatalogEntry>,
      BotOperationError
    >;
    readonly getSetupRecipe: (
      appId: string,
    ) => Effect.Effect<BotConnectedAppSetupRecipe, BotOperationError>;
    readonly configure: (
      input: BotConnectedAppConfigureInput,
    ) => Effect.Effect<BotConnectedAppCatalogEntry, BotOperationError>;
    readonly hasStoredSecret: (appId: string) => Effect.Effect<boolean, BotOperationError>;
  }
>()("t3/bots/BotConnectedAppsService") {}

const make = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const env = yield* HostProcess.Environment;
  const lock = yield* Semaphore.make(1);

  const loadConfig = Effect.fn("BotConnectedAppsService.loadConfig")(function* () {
    const raw = yield* store.getSettingJson(CONNECTED_APPS_SETTING_KEY).pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "io_error",
            message: "Failed to read connected apps config.",
          }),
      ),
    );
    if (raw === null) return EMPTY_CONFIG;
    return yield* decodeConfig(raw).pipe(Effect.orElseSucceed(() => EMPTY_CONFIG));
  });

  const saveConfig = Effect.fn("BotConnectedAppsService.saveConfig")(function* (
    config: PersistedConnectedAppsConfig,
  ) {
    const encoded = yield* encodeConfig(config).pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "internal_error",
            message: "Failed to encode connected apps config.",
          }),
      ),
    );
    yield* store.setSettingJson(CONNECTED_APPS_SETTING_KEY, encoded).pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "io_error",
            message: "Failed to save connected apps config.",
          }),
      ),
    );
  });

  const resolveEntry = (
    def: BuiltInCatalogDefinition,
    persisted: PersistedConnectedAppEntry | undefined,
  ): BotConnectedAppCatalogEntry => {
    const envConfigured = def.envVars.some((name) => {
      const val = env[name];
      return typeof val === "string" && val.trim().length > 0;
    });
    const mcpUrl = sanitizeEndpointUrlForDisplay(persisted?.mcpUrl ?? null);
    const hasSecret = persisted?.hasSecret === true;
    const status: BotConnectedAppStatus =
      mcpUrl !== null || hasSecret || envConfigured
        ? "connected"
        : def.authKind === "builtin"
          ? "available"
          : "needs_config";
    return {
      id: def.id,
      name: def.name,
      category: def.category,
      description: def.description,
      icon: def.icon,
      authKind: def.authKind,
      status,
      defaultScope: persisted?.scope ?? def.defaultScope,
      setupHint: def.setupHint,
      mcpUrl,
      hasSecret,
    };
  };

  const listCatalog: BotConnectedAppsService["Service"]["listCatalog"] = Effect.fn(
    "BotConnectedAppsService.listCatalog",
  )(function* () {
    const config = yield* loadConfig();
    const builtInIds = new Set(BUILTIN_CATALOG.map((item) => item.id));
    const builtIns = BUILTIN_CATALOG.map((def) => resolveEntry(def, config.apps[def.id]));
    const customEntries: Array<BotConnectedAppCatalogEntry> = Object.values(config.apps)
      .filter((entry) => !builtInIds.has(entry.appId))
      .map((entry) => {
        const displayUrl = sanitizeEndpointUrlForDisplay(entry.mcpUrl);
        return {
          id: entry.appId,
          name: entry.appId,
          category: "custom",
          description: "Custom Streamable HTTP MCP server.",
          icon: "plug",
          authKind: "mcp",
          status: displayUrl !== null ? "connected" : "needs_config",
          defaultScope: entry.scope,
          setupHint: "Configure the Streamable HTTP MCP URL and optional bearer token.",
          mcpUrl: displayUrl,
          hasSecret: entry.hasSecret,
        };
      });
    return [...builtIns, ...customEntries];
  });

  const getSetupRecipe: BotConnectedAppsService["Service"]["getSetupRecipe"] = Effect.fn(
    "BotConnectedAppsService.getSetupRecipe",
  )(function* (rawAppId) {
    const id = canonicalConnectedAppId(rawAppId);
    if (id.length === 0) {
      return yield* new BotOperationError({
        code: "invalid_request",
        message: "Connected app ID must be non-empty.",
      });
    }
    const def = BUILTIN_CATALOG.find((item) => item.id === id);
    if (def === undefined) {
      return {
        appId: id,
        name: id,
        authKind: "mcp",
        summary: "Connect a custom Streamable HTTP MCP server.",
        steps: [
          "Provide the HTTPS Streamable HTTP MCP endpoint URL.",
          "Optionally store a bearer token in mncode's ServerSecretStore.",
          "Grant this app to individual bots in Bot settings.",
        ],
        envVars: [],
      };
    }
    return {
      appId: def.id,
      name: def.name,
      authKind: def.authKind,
      summary: def.setupHint,
      steps:
        def.authKind === "builtin"
          ? [
              `Connect ${def.name} in mncode Settings or set ${def.envVars.join(" / ")}.`,
              "Optionally override with a dedicated Streamable HTTP MCP URL.",
              "Assign this app to bots that need it with read or write scope.",
            ]
          : [
              `Enter a Streamable HTTP MCP URL${def.defaultMcpUrl ? ` (e.g. ${def.defaultMcpUrl})` : ""}.`,
              "Store the API key or OAuth bearer token (encrypted in ServerSecretStore; never echoed to chat).",
              "Assign this app to specific bots with least-privilege scope.",
            ],
      envVars: def.envVars.map((name) => ({
        name,
        description: `Environment variable for ${def.name}.`,
        required: false,
        secret: name.includes("KEY") || name.includes("TOKEN"),
      })),
      ...(def.docsUrl === undefined ? {} : { docsUrl: def.docsUrl }),
    };
  });

  const configure: BotConnectedAppsService["Service"]["configure"] = Effect.fn(
    "BotConnectedAppsService.configure",
  )(function* (input) {
    const id = canonicalConnectedAppId(input.appId);
    if (id.length === 0) {
      return yield* new BotOperationError({
        code: "invalid_request",
        message: "Invalid connected app ID.",
      });
    }

    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const config = yield* loadConfig();
        const existing = config.apps[id];
        const previousUrl = existing?.mcpUrl ?? null;

        let nextUrl = previousUrl;
        if (input.mcpUrl !== undefined) {
          nextUrl = yield* Effect.try({
            try: () => normalizeEndpointUrl(input.mcpUrl),
            catch: (err) =>
              new BotOperationError({
                code: "invalid_request",
                message:
                  err instanceof Error && err.message.length > 0
                    ? err.message
                    : "MCP endpoint URL must be a valid https:// URL (or http:// on loopback).",
              }),
          });
        }

        const secretKey = connectedAppSecretName(id);
        const urlChanged = input.mcpUrl !== undefined && nextUrl !== previousUrl;
        let hasSecret = existing?.hasSecret === true;

        // Security invariant: changing the endpoint URL MUST clear any previously stored
        // credential so a token for host A is never forwarded to host B.
        if (input.clearSecret === true || (urlChanged && input.secret === undefined)) {
          yield* secretStore.remove(secretKey).pipe(
            Effect.mapError(
              () =>
                new BotOperationError({
                  code: "io_error",
                  message: "Failed to remove connected app secret.",
                }),
            ),
          );
          hasSecret = false;
        }

        if (input.secret !== undefined) {
          if (input.secret === null || input.secret.trim().length === 0) {
            yield* secretStore.remove(secretKey).pipe(
              Effect.mapError(
                () =>
                  new BotOperationError({
                    code: "io_error",
                    message: "Failed to remove connected app secret.",
                  }),
              ),
            );
            hasSecret = false;
          } else {
            yield* secretStore.set(secretKey, textEncoder.encode(input.secret.trim())).pipe(
              Effect.mapError(
                () =>
                  new BotOperationError({
                    code: "io_error",
                    message: "Failed to store connected app secret.",
                  }),
              ),
            );
            hasSecret = true;
          }
        }

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const def = BUILTIN_CATALOG.find((item) => item.id === id);
        const nextEntry: PersistedConnectedAppEntry = {
          appId: id,
          mcpUrl: nextUrl,
          scope: input.scope ?? existing?.scope ?? def?.defaultScope ?? "read",
          hasSecret,
          updatedAt: nowIso,
        };
        yield* saveConfig({
          version: 1,
          apps: {
            ...config.apps,
            [id]: nextEntry,
          },
        });

        if (def !== undefined) {
          return resolveEntry(def, nextEntry);
        }
        const displayUrl = sanitizeEndpointUrlForDisplay(nextEntry.mcpUrl);
        return {
          id,
          name: id,
          category: "custom",
          description: "Custom Streamable HTTP MCP server.",
          icon: "plug",
          authKind: "mcp",
          status: displayUrl !== null ? "connected" : "needs_config",
          defaultScope: nextEntry.scope,
          setupHint: "Configure the Streamable HTTP MCP URL and optional bearer token.",
          mcpUrl: displayUrl,
          hasSecret: nextEntry.hasSecret,
        } satisfies BotConnectedAppCatalogEntry;
      }),
    );
  });

  const hasStoredSecret: BotConnectedAppsService["Service"]["hasStoredSecret"] = Effect.fn(
    "BotConnectedAppsService.hasStoredSecret",
  )(function* (rawAppId) {
    const id = canonicalConnectedAppId(rawAppId);
    if (id.length === 0) return false;
    const stored = yield* secretStore.get(connectedAppSecretName(id)).pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "io_error",
            message: "Failed to inspect connected app secret.",
          }),
      ),
    );
    return Option.isSome(stored);
  });

  return BotConnectedAppsService.of({
    listCatalog,
    getSetupRecipe,
    configure,
    hasStoredSecret,
  });
});

export const layer = Layer.effect(BotConnectedAppsService, make);
