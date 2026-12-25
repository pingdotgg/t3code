import * as Layer from "effect/Layer";
import type * as McpServer from "effect/ai/McpServer";
import type * as Tool from "effect/ai/Tool";
import type * as Toolkit from "effect/ai/Toolkit";

import * as AgentBridgeService from "../agentBridge/AgentBridgeService.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as McpToolAccess from "../mcp/McpToolAccess.ts";
import type { McpToolDomain, ToolDomainBinding } from "../mcp/McpToolExposure.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as AgentBridgeHandlers from "../mcp/toolkits/agentBridge/handlers.ts";
import { AgentBridgeToolkit } from "../mcp/toolkits/agentBridge/tools.ts";
import * as ArtifactsHandlers from "../mcp/toolkits/artifacts/handlers.ts";
import { ArtifactsToolkit } from "../mcp/toolkits/artifacts/tools.ts";
import * as CompanyBrainHandlers from "../mcp/toolkits/companyBrain/handlers.ts";
import { CompanyBrainToolkit } from "../mcp/toolkits/companyBrain/tools.ts";
import * as CompanyChannelsHandlers from "../mcp/toolkits/companyChannels/handlers.ts";
import { CompanyChannelsToolkit } from "../mcp/toolkits/companyChannels/tools.ts";
import * as ConnectorsHandlers from "../mcp/toolkits/connectors/handlers.ts";
import { ConnectorsToolkit } from "../mcp/toolkits/connectors/tools.ts";
import * as DecisionQueueHandlers from "../mcp/toolkits/decisionQueue/handlers.ts";
import { DecisionQueueToolkit } from "../mcp/toolkits/decisionQueue/tools.ts";
import * as WebsiteAccessHandlers from "../mcp/toolkits/websiteAccess/handlers.ts";
import { WebsiteAccessToolkit } from "../mcp/toolkits/websiteAccess/tools.ts";

/**
 * Callback supplied by `McpHttpServer` (`toolkitRegistration`) so T4 toolkits register
 * through the core server's `McpToolAccess` and instrumentation pipeline without importing
 * `McpServer` or `McpHttpServer` from T4 extension modules.
 */
export type T4McpToolkitRegistrar = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) => Layer.Layer<
  never,
  EX,
  | RX
  | Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
  | McpServer.ToolkitRequirements<Tools>
>;

interface T4TypeCarrier<out E, out R> {
  readonly error: () => E;
  readonly services: () => R;
}

export interface T4McpToolkitExtension<out E = never, out R = never> {
  readonly _types: T4TypeCarrier<E, R> | undefined;
  readonly id: string;
  readonly name: string;
  readonly domain: McpToolDomain;
  readonly domains: ReadonlyArray<McpToolDomain>;
  readonly aliases: ReadonlyArray<string>;
  readonly summary: string;
  readonly toolNames: ReadonlyArray<string>;
  readonly toolDomains: Readonly<Record<string, ReadonlyArray<McpToolDomain>>>;
  readonly register: (registerToolkit: T4McpToolkitRegistrar) => Layer.Layer<never, E, R>;
}

export interface T4ServerExtensionMetadata {
  /** Server Effect services owned by this extension and wired in `server.ts`. */
  readonly services?: ReadonlyArray<string>;
  /** HTTP route prefixes mounted by this extension. */
  readonly httpRoutes?: ReadonlyArray<string>;
  /** SQLite migration IDs owned by this extension (always above upstream's head). */
  readonly migrations?: ReadonlyArray<number>;
  /** Web T4 extension slot IDs registered by this extension. */
  readonly webSlots?: ReadonlyArray<string>;
}

export interface T4ServerExtension<out E = never, out R = never> {
  readonly _types: T4TypeCarrier<E, R> | undefined;
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly domain: McpToolDomain;
  readonly domains: ReadonlyArray<McpToolDomain>;
  readonly aliases: ReadonlyArray<string>;
  readonly mcpToolkits: ReadonlyArray<T4McpToolkitExtension<E, R>>;
  readonly metadata: T4ServerExtensionMetadata;
}

type ToolkitError<T> = T extends { readonly _types: T4TypeCarrier<infer E, unknown> | undefined }
  ? E
  : never;
type ToolkitServices<T> = T extends { readonly _types: T4TypeCarrier<unknown, infer R> | undefined }
  ? R
  : never;

interface T4McpToolkitOptionsBase<Tools extends Record<string, Tool.Any>, EX, RX> {
  readonly id: string;
  readonly name: string;
  readonly domain: McpToolDomain;
  readonly additionalDomains?: ReadonlyArray<McpToolDomain>;
  readonly aliases?: ReadonlyArray<string>;
  readonly summary: string;
  readonly toolkit: Toolkit.Toolkit<Tools>;
  readonly handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>;
  readonly toolDomains?: Readonly<Record<string, ReadonlyArray<McpToolDomain>>>;
}

export function defineT4McpToolkit<Tools extends Record<string, Tool.Any>, EX, RX>(
  options: T4McpToolkitOptionsBase<Tools, EX, RX> & { readonly dependencies?: undefined },
): T4McpToolkitExtension<
  EX,
  RX | Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
>;
export function defineT4McpToolkit<
  Tools extends Record<string, Tool.Any>,
  EX,
  RX,
  AProvided,
  EProvided,
  RProvided,
>(
  options: T4McpToolkitOptionsBase<Tools, EX, RX> & {
    readonly dependencies: Layer.Layer<AProvided, EProvided, RProvided>;
  },
): T4McpToolkitExtension<
  EX | EProvided,
  | Exclude<
      | RX
      | Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>,
      AProvided
    >
  | RProvided
>;
export function defineT4McpToolkit<
  Tools extends Record<string, Tool.Any>,
  EX,
  RX,
  AProvided = never,
  EProvided = never,
  RProvided = never,
>(
  options: T4McpToolkitOptionsBase<Tools, EX, RX> & {
    readonly dependencies?: Layer.Layer<AProvided, EProvided, RProvided> | undefined;
  },
): T4McpToolkitExtension<
  EX | EProvided,
  | Exclude<
      | RX
      | Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>,
      AProvided
    >
  | RProvided
> {
  type EOut = EX | EProvided;
  type ROut =
    | Exclude<
        | RX
        | Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>,
        AProvided
      >
    | RProvided;
  const domains = [
    ...new Set<McpToolDomain>([options.domain, ...(options.additionalDomains ?? [])]),
  ];
  const toolNames = Object.keys(options.toolkit.tools);
  return {
    _types: undefined,
    id: options.id,
    name: options.name,
    domain: options.domain,
    domains,
    aliases: options.aliases ?? [],
    summary: options.summary,
    toolNames,
    toolDomains: options.toolDomains ?? {},
    register: (registerToolkit: T4McpToolkitRegistrar) => {
      const registered = registerToolkit(options.toolkit, options.handlers);
      return (options.dependencies === undefined
        ? registered
        : registered.pipe(Layer.provide(options.dependencies))) as unknown as Layer.Layer<
        never,
        EOut,
        ROut
      >;
    },
  };
}

export const defineT4Extension = <
  const Toolkits extends ReadonlyArray<T4McpToolkitExtension<unknown, unknown>> = readonly [],
>(options: {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly domain: McpToolDomain;
  readonly additionalDomains?: ReadonlyArray<McpToolDomain>;
  readonly aliases?: ReadonlyArray<string>;
  readonly mcpToolkits?: Toolkits;
  readonly metadata?: T4ServerExtensionMetadata;
}): T4ServerExtension<ToolkitError<Toolkits[number]>, ToolkitServices<Toolkits[number]>> => ({
  _types: undefined,
  id: options.id,
  name: options.name,
  summary: options.summary,
  domain: options.domain,
  domains: [...new Set<McpToolDomain>([options.domain, ...(options.additionalDomains ?? [])])],
  aliases: options.aliases ?? [],
  mcpToolkits: (options.mcpToolkits ?? []) as ReadonlyArray<
    T4McpToolkitExtension<ToolkitError<Toolkits[number]>, ToolkitServices<Toolkits[number]>>
  >,
  metadata: options.metadata ?? {},
});

export interface T4ExtensionRegistry<out E = never, out R = never> {
  readonly extensions: ReadonlyArray<T4ServerExtension<E, R>>;
  readonly getExtension: (id: string) => T4ServerExtension<E, R> | undefined;
  readonly listMcpToolkits: () => ReadonlyArray<T4McpToolkitExtension<E, R>>;
  readonly listByDomain: (domain: McpToolDomain) => ReadonlyArray<T4ServerExtension<E, R>>;
  readonly getToolDomainBindings: () => ReadonlyArray<ToolDomainBinding>;
  readonly layerMcpToolkits: (registerToolkit: T4McpToolkitRegistrar) => Layer.Layer<never, E, R>;
}

export const createT4ExtensionRegistry = <
  const Extensions extends ReadonlyArray<T4ServerExtension<unknown, unknown>>,
>(
  extensions: Extensions,
): T4ExtensionRegistry<ToolkitError<Extensions[number]>, ToolkitServices<Extensions[number]>> => {
  type E = ToolkitError<Extensions[number]>;
  type R = ToolkitServices<Extensions[number]>;

  const byId = new Map<string, T4ServerExtension<E, R>>();
  const seenToolkitIds = new Set<string>();
  const seenToolNames = new Map<string, string>();
  const allToolkits: Array<T4McpToolkitExtension<E, R>> = [];

  for (const rawExtension of extensions) {
    const extension = rawExtension as T4ServerExtension<E, R>;
    if (byId.has(extension.id)) {
      throw new Error(`Duplicate T4 extension id '${extension.id}'.`);
    }
    byId.set(extension.id, extension);
    for (const toolkit of extension.mcpToolkits) {
      if (seenToolkitIds.has(toolkit.id)) {
        throw new Error(
          `Duplicate T4 MCP toolkit id '${toolkit.id}' in extension '${extension.id}'.`,
        );
      }
      seenToolkitIds.add(toolkit.id);
      for (const toolName of toolkit.toolNames) {
        const owner = seenToolNames.get(toolName);
        if (owner !== undefined) {
          throw new Error(
            `Duplicate T4 MCP tool '${toolName}' registered by '${toolkit.id}' (already owned by '${owner}').`,
          );
        }
        seenToolNames.set(toolName, toolkit.id);
      }
      allToolkits.push(toolkit);
    }
  }

  const frozenExtensions = [...byId.values()];

  const getToolDomainBindings = (): ReadonlyArray<ToolDomainBinding> => {
    const bindings: Array<ToolDomainBinding> = [];
    for (const extension of frozenExtensions) {
      for (const toolkit of extension.mcpToolkits) {
        const sharedAliases = [...new Set([...extension.aliases, ...toolkit.aliases])];
        for (const toolName of toolkit.toolNames) {
          const domains = [
            ...new Set<McpToolDomain>([
              ...toolkit.domains,
              ...(toolkit.toolDomains[toolName] ?? []),
            ]),
          ];
          bindings.push({
            toolName,
            domains,
            aliases: sharedAliases,
          });
        }
      }
    }
    return bindings;
  };

  return {
    extensions: frozenExtensions,
    getExtension: (id) => byId.get(id),
    listMcpToolkits: () => allToolkits,
    listByDomain: (domain) =>
      frozenExtensions.filter(
        (extension) =>
          extension.domains.includes(domain) ||
          extension.mcpToolkits.some(
            (toolkit) =>
              toolkit.domains.includes(domain) ||
              Object.values(toolkit.toolDomains).some((domains) => domains.includes(domain)),
          ),
      ),
    getToolDomainBindings,
    layerMcpToolkits: (registerToolkit: T4McpToolkitRegistrar) => {
      if (allToolkits.length === 0) {
        return Layer.empty as Layer.Layer<never, E, R>;
      }
      const [first, ...rest] = allToolkits.map((toolkit) => toolkit.register(registerToolkit));
      return Layer.mergeAll(first!, ...rest);
    },
  };
};

const agentBridgeExtension = defineT4Extension({
  id: "t4.agent-bridge",
  name: "Agent Bridge",
  summary: "Bridges external agent apps into T4 threads, inbox tasks, and approvals.",
  domain: "channels",
  aliases: ["bridge", "agent_bridge"],
  mcpToolkits: [
    defineT4McpToolkit({
      id: "t4.agent-bridge.mcp",
      name: "Agent Bridge Toolkit",
      domain: "channels",
      summary: "External agent inbox, reply, share, and approval requests.",
      toolkit: AgentBridgeToolkit,
      handlers: AgentBridgeHandlers.layer,
      toolDomains: {
        t3_bridge_request_approval: ["policy"],
      },
      dependencies: AgentBridgeService.layer,
    }),
  ],
  metadata: {
    services: ["AgentBridgeStore", "AgentBridgeService"],
  },
});

const companyChannelsExtension = defineT4Extension({
  id: "t4.company-channels",
  name: "Company Channels",
  summary: "Company email inboxes, channel messages, and reviewable outbox drafts.",
  domain: "channels",
  aliases: ["email", "mail", "inbox", "outbox", "drafts", "social"],
  mcpToolkits: [
    defineT4McpToolkit({
      id: "t4.company-channels.mcp",
      name: "Company Channels Toolkit",
      domain: "channels",
      summary: "Read company inboxes/messages and create drafts in the company outbox.",
      toolkit: CompanyChannelsToolkit,
      handlers: CompanyChannelsHandlers.layer,
    }),
  ],
  metadata: {
    services: ["CompanyChannels", "MailTransport"],
  },
});

const connectorsExtension = defineT4Extension({
  id: "t4.connectors",
  name: "Connectors",
  summary: "User-connected external SaaS and MCP connectors.",
  domain: "connectors",
  aliases: ["integrations", "saas", "oauth"],
  mcpToolkits: [
    defineT4McpToolkit({
      id: "t4.connectors.mcp",
      name: "Connectors Toolkit",
      domain: "connectors",
      summary: "Search connected external tools, inspect schemas, and invoke them.",
      toolkit: ConnectorsToolkit,
      handlers: ConnectorsHandlers.layer,
    }),
  ],
  metadata: {
    services: ["Connectors", "ConnectorGuard", "ThreadNotices"],
    httpRoutes: ["/api/connectors/oauth/callback"],
  },
});

const companyBrainExtension = defineT4Extension({
  id: "t4.company-brain",
  name: "Company Brain",
  summary: "Shared company records, cross-machine team activity, and AI teammate messaging.",
  domain: "brain",
  aliases: ["company", "crm", "records", "teammates", "bots"],
  mcpToolkits: [
    defineT4McpToolkit({
      id: "t4.company-brain.mcp",
      name: "Company Brain Toolkit",
      domain: "brain",
      summary: "Find/save company records, view team activity, and message AI teammates.",
      toolkit: CompanyBrainToolkit,
      handlers: CompanyBrainHandlers.layer,
      toolDomains: {
        t3_team_activity: ["machines"],
      },
      dependencies: OrchestratorMcpService.layer,
    }),
  ],
  metadata: {
    services: ["CompanyBrain", "CompanyBrainSource"],
  },
});

const websiteAccessExtension = defineT4Extension({
  id: "t4.website-access",
  name: "Website Access",
  summary:
    "Origin-locked signed-in website grants, scoped browser actions, human-signin privacy pause, and reusable site recipes.",
  domain: "browser",
  additionalDomains: ["policy"],
  aliases: ["website", "websites", "login", "recipe", "recipes"],
  mcpToolkits: [
    defineT4McpToolkit({
      id: "t4.website-access.mcp",
      name: "Website Access Toolkit",
      domain: "browser",
      additionalDomains: ["policy"],
      aliases: ["website", "websites", "login", "recipe", "recipes"],
      summary: "List website grants, run origin-locked actions, and manage reusable site recipes.",
      toolkit: WebsiteAccessToolkit,
      handlers: WebsiteAccessHandlers.layer,
    }),
  ],
  metadata: {
    services: ["WebsiteGrantStore", "WebsiteActionExecutor", "WebsiteAccessService"],
  },
});

const decisionQueueExtension = defineT4Extension({
  id: "t4.decision-queue",
  name: "Policy & Decision Queue",
  summary:
    "Durable SQLite-backed cross-boundary policy kernel and unified owner decision queue with payload-hash binding.",
  domain: "policy",
  aliases: ["policy", "approval", "approvals", "decision", "decisions", "queue", "guardrail"],
  mcpToolkits: [
    defineT4McpToolkit({
      id: "t4.decision-queue.mcp",
      name: "Policy & Decision Queue Toolkit",
      domain: "policy",
      aliases: ["policy", "approval", "approvals", "decision", "decisions", "queue", "guardrail"],
      summary:
        "Evaluate cross-boundary policies, request durable owner decisions, and check status.",
      toolkit: DecisionQueueToolkit,
      handlers: DecisionQueueHandlers.layer,
    }),
  ],
  metadata: {
    services: ["DecisionQueueStore", "PolicyKernelService"],
  },
});

const artifactsExtension = defineT4Extension({
  id: "t4.artifacts",
  name: "Artifacts",
  summary: "Documents, pages, decks and images agents hand over, kept with every version.",
  domain: "artifacts",
  aliases: [
    "artifact",
    "document",
    "documents",
    "docx",
    "deck",
    "slides",
    "publish",
    "deliverable",
  ],
  mcpToolkits: [
    defineT4McpToolkit({
      id: "t4.artifacts.mcp",
      name: "Artifacts Toolkit",
      domain: "artifacts",
      summary: "Publish finished files beside the chat and read back the user's edits.",
      toolkit: ArtifactsToolkit,
      handlers: ArtifactsHandlers.layer,
    }),
  ],
  metadata: {
    services: ["ArtifactStore", "ArtifactShares"],
    httpRoutes: ["/api/artifacts/frame", "/api/shared/artifact", "/api/shared/artifact/file"],
    migrations: [3, 4],
  },
});

/** Single composition point for all built-in T4 server extensions and MCP toolkits. */
export const t4ExtensionRegistry = createT4ExtensionRegistry([
  agentBridgeExtension,
  companyChannelsExtension,
  connectorsExtension,
  companyBrainExtension,
  websiteAccessExtension,
  decisionQueueExtension,
  artifactsExtension,
]);
