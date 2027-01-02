import { AcpRegistryDistribution } from "@t3tools/contracts/acpRegistry";
import { ChatGptTransferredProfile, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { AgentsAuthState } from "./AgentsModel.ts";

/** The raw settings the Providers page's sub-sections read and patch. */
export const AgentsProviderSettings = Schema.Struct({
  settings: ServerSettings,
  managedPolicy: Schema.NullOr(ManagedPolicySummary),
  /** Older servers silently drop per-project provider overrides. */
  projectProviderOverrides: Schema.Boolean,
  /** This session's grants, which a project's provider override is checked against. */
  scopes: Schema.Array(AuthEnvironmentScope),
  /** This session holds the providers:manage grant that adding a provider needs. */
  canManageProviders: Schema.Boolean,
  /** The orchestration:read grant listing an agent's native sessions needs. */
  canReadThreads: Schema.Boolean,
  /** The orchestration:operate grant importing or deleting native sessions needs. */
  canOperateThreads: Schema.Boolean,
});
export type AgentsProviderSettings = typeof AgentsProviderSettings.Type;

export const AgentsInstallState = Schema.Struct({
  phase: ProviderInstallState.fields.phase,
  operationId: Schema.NullOr(Schema.String),
  downloadedBytes: Schema.Number,
  totalBytes: Schema.NullOr(Schema.Number),
  installedVersion: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  /** The version the managed runtime would install, to tell an update apart. */
  version: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** `local` when a found CLI is used instead of T3 Code's managed copy. */
  source: Schema.optionalKey(Schema.NullOr(Schema.Literals(["managed", "local"]))),
  executablePath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** T3 Code downloaded this copy, so it can remove it. */
  canRemove: Schema.optionalKey(Schema.Boolean),
});
export type AgentsInstallState = typeof AgentsInstallState.Type;

export const AgentsAcpAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  icon: Schema.NullOr(Schema.String),
  website: Schema.NullOr(Schema.String),
  repository: Schema.NullOr(Schema.String),
  distribution: AcpRegistryDistribution,
});
export type AgentsAcpAgent = typeof AgentsAcpAgent.Type;

/** What preparing a registry agent settled on, which can differ from the search result. */
export const AgentsAcpPrepared = Schema.Struct({
  agentId: Schema.String,
  version: Schema.String,
  distribution: AcpRegistryDistribution,
});
export type AgentsAcpPrepared = typeof AgentsAcpPrepared.Type;

export const AgentsAcpSession = Schema.Struct({
  sessionId: Schema.String,
  cwd: Schema.String,
  title: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
  importedThreadId: Schema.NullOr(ThreadId),
  /** The imported thread still lacks the session's history, so importing again copies it. */
  nativeHistoryPending: Schema.optionalKey(Schema.Boolean),
});
export type AgentsAcpSession = typeof AgentsAcpSession.Type;

/** One page of an agent's native sessions; `nextCursor` reads the next. */
export const AgentsAcpSessions = Schema.Struct({
  sessions: Schema.Array(AgentsAcpSession),
  nextCursor: Schema.NullOr(Schema.String),
  canLoad: Schema.Boolean,
  canResume: Schema.Boolean,
  canDelete: Schema.Boolean,
});
export type AgentsAcpSessions = typeof AgentsAcpSessions.Type;

export const AgentsAcpImportResult = Schema.Struct({
  threadId: ThreadId,
  imported: Schema.Boolean,
});
export type AgentsAcpImportResult = typeof AgentsAcpImportResult.Type;

/** An agent's model provider routing; the list never carries the write-only headers. */
export const AgentsAcpConfigurableProvider = Schema.Struct({
  providerId: Schema.String,
  supported: Schema.Array(Schema.String),
  required: Schema.Boolean,
  current: Schema.NullOr(Schema.Struct({ apiType: Schema.String, baseUrl: Schema.String })),
});
export type AgentsAcpConfigurableProvider = typeof AgentsAcpConfigurableProvider.Type;

export const AgentsTextGeneratorModel = Schema.Struct({ id: Schema.String, name: Schema.String });
export type AgentsTextGeneratorModel = typeof AgentsTextGeneratorModel.Type;

/** How a ChatGPT sign-in for this environment reaches the provider, as apps/web routes it. */
export const AgentsSignInRouting = Schema.Struct({
  /** The environment the sign-in is for, which a handoff names to the primary one. */
  environmentId: EnvironmentId,
  /** The server can't receive the provider's redirect itself, so this client completes it. */
  clientCallback: Schema.Boolean,
  /** A browser away from the environment; the user opens the page and pastes the redirect. */
  remoteWeb: Schema.Boolean,
  /** A local primary environment that signs in for this remote one and hands the profile over. */
  primaryAuthEnvironmentId: Schema.NullOr(EnvironmentId),
});
export type AgentsSignInRouting = typeof AgentsSignInRouting.Type;

/** The primary environment's ChatGPT sign-in for another environment, then its profile. */
export const AgentsChatGptHandoff = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("auth"), state: AgentsAuthState }),
  Schema.Struct({ phase: Schema.Literal("finished"), profile: ChatGptTransferredProfile }),
]);
export type AgentsChatGptHandoff = typeof AgentsChatGptHandoff.Type;
