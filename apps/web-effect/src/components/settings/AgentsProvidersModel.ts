import { ManagedPolicySummary, ServerSettings, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** The raw settings the Providers page's sub-sections read and patch. */
export const AgentsProviderSettings = Schema.Struct({
  settings: ServerSettings,
  managedPolicy: Schema.NullOr(ManagedPolicySummary),
  /** Older servers silently drop per-project provider overrides. */
  projectProviderOverrides: Schema.Boolean,
});
export type AgentsProviderSettings = typeof AgentsProviderSettings.Type;

export const AgentsInstallState = Schema.Struct({
  phase: Schema.String,
  operationId: Schema.NullOr(Schema.String),
  downloadedBytes: Schema.Number,
  totalBytes: Schema.NullOr(Schema.Number),
  installedVersion: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type AgentsInstallState = typeof AgentsInstallState.Type;

export const AgentsAcpAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  icon: Schema.NullOr(Schema.String),
  website: Schema.NullOr(Schema.String),
});
export type AgentsAcpAgent = typeof AgentsAcpAgent.Type;

export const AgentsAcpSession = Schema.Struct({
  sessionId: Schema.String,
  cwd: Schema.String,
  title: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
  importedThreadId: Schema.NullOr(ThreadId),
});
export type AgentsAcpSession = typeof AgentsAcpSession.Type;

export const AgentsAcpSessions = Schema.Struct({
  sessions: Schema.Array(AgentsAcpSession),
  canLoad: Schema.Boolean,
  canDelete: Schema.Boolean,
});
export type AgentsAcpSessions = typeof AgentsAcpSessions.Type;

export const AgentsTextGeneratorModel = Schema.Struct({ id: Schema.String, name: Schema.String });
export type AgentsTextGeneratorModel = typeof AgentsTextGeneratorModel.Type;
