import * as NodeUtil from "node:util";

import type { McpServerConfig } from "@t3tools/contracts/agentTools";
import type {
  CabriCodeMcpPolicyMode,
  CabriCodeOrgMcpCatalogState,
  CabriCodeOrgMcpServer,
  CabriCodeOrgMcpServerConfig,
  CabriCodeOrgMcpServerCreateInput,
  CabriCodeOrgMcpServerUpdateInput,
  CabriCodeOrgMcpSyncResult,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import type { ManagedPolicyDocument, ManagedPolicySetting } from "@t3tools/contracts/managedPolicy";
import { and, asc, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { recordAudit } from "../auth/audit.ts";
import { loadOrgSettings } from "../auth/orgSettings.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { organization } from "../persistence/auth-schema.ts";
import { Uuid } from "../persistence/paging.ts";
import { orgMcpServers, orgPolicies } from "../persistence/schema.ts";
import { isStorableJson, policyProblem } from "../policy/policyDocument.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  makeRequireOrg,
  makeTransaction,
  notFound,
} from "./guards.ts";
import { lockOrgPolicy, publishOrgPolicy } from "./PolicyAdminService.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError | CabriCodeValidationError;

interface ServerTarget {
  readonly orgId: CabriCodeOrgId;
  readonly serverId: string;
}

/**
 * The MCP servers an org gives its machines. Whoever manages the org manages them, nothing changes
 * while it is suspended, and no machine sees a change before `syncPolicy`.
 */
export class McpCatalogService extends Context.Service<
  McpCatalogService,
  {
    readonly get: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgMcpCatalogState, ReadError>;
    readonly create: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeOrgMcpServerCreateInput,
    ) => Effect.Effect<CabriCodeOrgMcpServer, WriteError>;
    readonly update: (
      caller: AdminCaller,
      target: ServerTarget,
      input: CabriCodeOrgMcpServerUpdateInput,
    ) => Effect.Effect<CabriCodeOrgMcpServer, WriteError>;
    readonly delete: (caller: AdminCaller, target: ServerTarget) => Effect.Effect<void, WriteError>;
    /** Publishes the org's policy with the catalog in it, and leaves the rest of it alone. */
    readonly syncPolicy: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgMcpSyncResult, WriteError>;
  }
>()("@cabricode/cloud/admin/McpCatalogService") {}

/** Upstream's setting for the servers that every agent session gets. */
export const MCP_SETTING_PATH = "mcpServers";

/** As `mcpEnvironmentReferences.ts` in `apps/server` reads them, which `fork-tests/` checks. */
const REFERENCE = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-([^}]*))?\}/g;
const ALLOWED_ORIGIN = /^(?:https:\/\/|http:\/\/(?:localhost|127\.0\.0\.1)(?:[:/?#]|$))/iu;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Why no machine could use this server, or undefined. */
const configProblem = (config: CabriCodeOrgMcpServerConfig): string | undefined => {
  const http = config.transport === "http";
  if (http) {
    // `1` stands for a variable without a default: it can be a host, a port, and part of a path.
    const url = URL.parse(config.url.replace(REFERENCE, (_, fallback?: string) => fallback ?? "1"));
    if (url === null || !ALLOWED_ORIGIN.test(config.url)) {
      return "Enter a complete https:// address. Plain http:// works for localhost and 127.0.0.1 only.";
    }
    if (url.username !== "" || url.password !== "") {
      return "Take the user name and password out of the address: everyone can read the policy.";
    }
  }
  const [variables, pattern, kind] = http
    ? ([config.headers, HEADER_NAME, "header"] as const)
    : ([config.env, ENV_NAME, "variable"] as const);
  const wrong = variables.find(({ name }) => !pattern.test(name));
  if (wrong) return `"${wrong.name}" is not a valid ${kind} name.`;
  // Neither headers nor, on Windows, variables tell upper from lower case.
  if (new Set(variables.map(({ name }) => name.toLowerCase())).size < variables.length) {
    return `Each ${kind} can be set once.`;
  }
  const texts = [
    ...(http ? [config.url] : [config.command, ...config.args]),
    ...variables.map(({ value }) => value),
  ];
  return texts.some((text) => /\p{Cc}/u.test(text)) || !isStorableJson(JSON.stringify(config))
    ? "The server's configuration contains a line break or another character that does not work there."
    : undefined;
};

const inputProblem = ({
  config,
  description,
}: Pick<CabriCodeOrgMcpServerUpdateInput, "config" | "description">) =>
  (config && configProblem(config)) ??
  (isStorableJson(JSON.stringify(description ?? null))
    ? undefined
    : "The description contains a character that cannot be stored.");

/** Upstream's encoded form, complete, so that a machine reads back exactly what is written. */
const compileServer = (config: CabriCodeOrgMcpServerConfig): typeof McpServerConfig.Encoded => {
  const variables = (list: ReadonlyArray<{ readonly name: string; readonly value: string }>) =>
    // Never `sensitive`: a machine would move the value into its own secret store and keep it.
    list.map(({ name, value }) => ({ name, value, sensitive: false }));
  return {
    enabled: true,
    transport:
      config.transport === "http"
        ? { type: "http", url: config.url, headers: variables(config.headers) }
        : {
            type: "stdio",
            command: config.command,
            args: config.args,
            env: variables(config.env),
          },
  };
};

const isDeployed = ({
  enabled,
  policyMode,
}: Pick<CabriCodeOrgMcpServer, "enabled" | "policyMode">) => enabled && policyMode !== "blocked";

/**
 * The entries of a policy's `settings` that stand for a catalog. An allowlist locks the setting as
 * a whole, so nothing can be added to it, in a project either. Otherwise each server gets a lock of
 * its own beside those people add: machines refuse a policy that adds servers without one.
 */
export const compileOrgMcpPolicySettings = (
  mode: CabriCodeMcpPolicyMode,
  servers: ReadonlyArray<Pick<CabriCodeOrgMcpServer, "name" | "config" | "policyMode" | "enabled">>,
): Record<string, ManagedPolicySetting> => {
  const deployed = servers
    .filter(isDeployed)
    .map(({ name, config }) => [name, compileServer(config)] as const);
  return mode === "allowlist"
    ? { [MCP_SETTING_PATH]: { value: Object.fromEntries(deployed), locked: true } }
    : Object.fromEntries(
        deployed.map(([name, value]) => [`${MCP_SETTING_PATH}.${name}`, { value, locked: true }]),
      );
};

const isCatalogPath = (path: string) =>
  path === MCP_SETTING_PATH || path.startsWith(`${MCP_SETTING_PATH}.`);
const settingsOf = (
  document: ManagedPolicyDocument | undefined,
  match: (path: string) => boolean,
): Record<string, ManagedPolicySetting> =>
  Object.fromEntries(Object.entries(document?.settings ?? {}).filter(([path]) => match(path)));

type ServerRow = typeof orgMcpServers.$inferSelect;
const toServer = (row: ServerRow): CabriCodeOrgMcpServer => ({
  id: row.id,
  orgId: row.orgId as CabriCodeOrgId,
  name: row.name,
  config: {
    ...(row.configJson as object),
    transport: row.transport,
  } as CabriCodeOrgMcpServerConfig,
  policyMode: row.policyMode,
  description: row.description,
  enabled: row.enabled,
  createdByUserId: row.createdByUserId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});
const toColumns = ({ transport, ...configJson }: CabriCodeOrgMcpServerConfig) => ({
  transport,
  configJson,
});

const loadCatalog = async (tx: CloudDb.CloudDatabase, orgId: string) => {
  const { mcpPolicyMode } = await loadOrgSettings(tx, orgId);
  const rows = await tx
    .select()
    .from(orgMcpServers)
    .where(eq(orgMcpServers.orgId, orgId))
    .orderBy(asc(orgMcpServers.name));
  const servers = rows.map(toServer);
  const [published] = await tx
    .select({ document: orgPolicies.document })
    .from(orgPolicies)
    .where(eq(orgPolicies.orgId, orgId));
  return {
    mcpPolicyMode,
    servers,
    compiledSettings: compileOrgMcpPolicySettings(mcpPolicyMode, servers),
    document: published?.document,
  };
};

const isUuid = Schema.is(Uuid);
/** Take `lockOrgPolicy` first, as for whatever changes the catalog. */
const findServer = async (tx: CloudDb.CloudDatabase, { orgId, serverId }: ServerTarget) => {
  if (!isUuid(serverId)) return undefined;
  const [row] = await tx
    .select()
    .from(orgMcpServers)
    .where(and(eq(orgMcpServers.id, serverId), eq(orgMcpServers.orgId, orgId)));
  return row;
};
const refuseTakenName = async (tx: CloudDb.CloudDatabase, orgId: string, name: string) => {
  const holders = await tx
    .select({ id: orgMcpServers.id })
    .from(orgMcpServers)
    .where(and(eq(orgMcpServers.orgId, orgId), eq(orgMcpServers.name, name)));
  return holders.length > 0
    ? conflict(`Another server is named "${name}". Choose a different name.`)
    : undefined;
};

export const layer = Layer.effect(
  McpCatalogService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret } = yield* CloudConfig.CloudConfig;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    /** Never logs a config: a value in it may be a secret that someone wrote out after all. */
    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted",
      row: ServerRow,
      metadata: Readonly<Record<string, unknown>> = {},
    ) =>
      recordAudit(tx, {
        action: `mcp_server.${action}`,
        orgId: row.orgId,
        actorUserId: caller.principal.userId,
        targetType: "mcp_server",
        targetId: row.id,
        metadata: {
          name: row.name,
          transport: row.transport,
          policyMode: row.policyMode,
          enabled: row.enabled,
          ...metadata,
        },
        headers: caller.headers,
      });

    return McpCatalogService.of({
      get: Effect.fn("McpCatalogService.get")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        const { document, ...catalog } = yield* db.run("admin-get-mcp-catalog", (tx) =>
          loadCatalog(tx, orgId),
        );
        return {
          ...catalog,
          compiledSettingPath: MCP_SETTING_PATH,
          inSyncWithPolicy: NodeUtil.isDeepStrictEqual(
            settingsOf(document, isCatalogPath),
            catalog.compiledSettings,
          ),
        };
      }),

      create: Effect.fn("McpCatalogService.create")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        const problem = inputProblem(input);
        if (problem !== undefined) return yield* invalid(problem);
        return yield* transaction("admin-create-mcp-server", async (tx) => {
          const refused =
            (await lockOrgPolicy(tx, caller, orgId)) ??
            (await refuseTakenName(tx, orgId, input.name));
          if (refused) return refused;
          const { config, ...fields } = input;
          const [row] = await tx
            .insert(orgMcpServers)
            .values({
              ...fields,
              ...toColumns(config),
              orgId,
              createdByUserId: caller.principal.userId,
            })
            .returning();
          await audit(tx, caller, "created", row!);
          return toServer(row!);
        });
      }),

      update: Effect.fn("McpCatalogService.update")(function* (caller, target, input) {
        yield* requireOrg(caller, target.orgId);
        const problem = inputProblem(input);
        if (problem !== undefined) return yield* invalid(problem);
        return yield* transaction("admin-update-mcp-server", async (tx) => {
          const refused = await lockOrgPolicy(tx, caller, target.orgId);
          if (refused) return refused;
          const row = await findServer(tx, target);
          if (!row) return notFound("MCP server");
          const before = toServer(row);
          const changed = Object.entries(input).flatMap(([field, value]) =>
            value === undefined || NodeUtil.isDeepStrictEqual(value, Reflect.get(before, field))
              ? []
              : [field],
          );
          if (changed.length === 0) return before;
          const taken = changed.includes("name")
            ? await refuseTakenName(tx, target.orgId, input.name!)
            : undefined;
          if (taken) return taken;
          const { config, ...fields } = input;
          const [saved] = await tx
            .update(orgMcpServers)
            .set({ ...fields, ...(config && toColumns(config)), updatedAt: sql`now()` })
            .where(eq(orgMcpServers.id, row.id))
            .returning();
          await audit(tx, caller, "updated", saved!, {
            changed,
            ...(changed.includes("name") && { previousName: row.name }),
          });
          return toServer(saved!);
        });
      }),

      delete: Effect.fn("McpCatalogService.delete")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        yield* transaction("admin-delete-mcp-server", async (tx) => {
          const refused = await lockOrgPolicy(tx, caller, target.orgId);
          if (refused) return refused;
          const row = await findServer(tx, target);
          if (!row) return notFound("MCP server");
          await tx.delete(orgMcpServers).where(eq(orgMcpServers.id, row.id));
          await audit(tx, caller, "deleted", row);
          return undefined;
        });
      }),

      syncPolicy: Effect.fn("McpCatalogService.syncPolicy")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        return yield* transaction("admin-sync-mcp-policy", async (tx) => {
          const refused = await lockOrgPolicy(tx, caller, orgId);
          if (refused) return refused;
          const { mcpPolicyMode, servers, compiledSettings, document } = await loadCatalog(
            tx,
            orgId,
          );
          const [org] = await tx
            .select({ name: organization.name })
            .from(organization)
            .where(eq(organization.id, orgId));
          const { settings: _, ...rest } = document ?? {
            schemaVersion: 1,
            organization: org!.name,
          };
          const settings = {
            ...settingsOf(document, (path) => !isCatalogPath(path)),
            ...compiledSettings,
          };
          const next: ManagedPolicyDocument = {
            ...rest,
            ...(Object.keys(settings).length > 0 && { settings }),
          };
          const problem = policyProblem(next);
          if (problem !== undefined) return invalid(problem);
          return publishOrgPolicy(tx, caller, {
            orgId,
            document: next,
            authSecret,
            action: "org.mcp_policy_synced",
            metadata: {
              mcpPolicyMode,
              servers: servers.filter(isDeployed).map(({ name }) => name),
            },
          });
        });
      }),
    });
  }),
);
