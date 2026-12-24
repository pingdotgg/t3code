import * as Query from "effect/ui/Query";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderOptionSelection } from "@t3tools/contracts/model";
import { ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

export const AgentsSourceControlSettingsTag = Query.Tag("settings-agents/source-control-settings");
export const AgentsIssueTrackersTag = Query.Tag("settings-agents/issue-trackers");

export const AgentsWritingMode = Schema.Literals([
  "repo_conventions",
  "conventional_commits",
  "custom",
]);
export type AgentsWritingMode = typeof AgentsWritingMode.Type;

export const AgentsMergeMethod = Schema.Literals(["merge", "squash", "rebase", "fast-forward"]);
export type AgentsMergeMethod = typeof AgentsMergeMethod.Type;

export const AgentsModelChoice = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Schema.String,
  /** The model's options, such as its effort; absent uses the model's defaults. */
  options: Schema.optionalKey(Schema.Array(ProviderOptionSelection)),
});
export type AgentsModelChoice = typeof AgentsModelChoice.Type;

/** A model a text-generation picker can offer. */
export const AgentsModelOption = Schema.Struct({
  instanceId: ProviderInstanceId,
  instanceLabel: Schema.String,
  model: Schema.String,
  modelName: Schema.String,
  /** The provider's driver, which another environment's instance of that id must share. */
  driver: Schema.String,
  /** Whether the provider can investigate a checkout, which review guides need. */
  investigatesCheckout: Schema.Boolean,
});
export type AgentsModelOption = typeof AgentsModelOption.Type;

/** One host's saved credentials as the server returns them: secrets are redaction markers. */
export const AgentsHostCredentials = Schema.Struct({
  hosts: Schema.Record(
    Schema.String,
    Schema.Struct({ account: Schema.optionalKey(Schema.String), enabled: Schema.Boolean }),
  ),
  /** A non-empty string or a secret reference means a token is saved for that hostname. */
  tokens: Schema.Record(Schema.String, Schema.Unknown),
  signIns: Schema.Record(Schema.String, Schema.String),
});
export type AgentsHostCredentials = typeof AgentsHostCredentials.Type;

/** The raw server settings behind the page's rows, for their inheritance icons. */
export const SOURCE_CONTROL_INHERITANCE_KEYS = [
  "sourceControlWritingStyle",
  "reviewGuidesEnabled",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "sourceControlWriterModelSelection",
  "defaultAutoPull",
  "removeAgentCreditsOnMerge",
  "pullRequestMergeMethod",
  "projectSettingsOverrides",
] as const;

export const PROJECT_MODEL_OVERRIDE_KEYS = [
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
] as const;

export const AgentsSourceControlSettings = Schema.Struct({
  inheritance: ServerSettings.mapFields(Struct.pick(SOURCE_CONTROL_INHERITANCE_KEYS)),
  writingMode: AgentsWritingMode,
  customInstructions: Schema.String,
  followChangeRequestTemplates: Schema.Boolean,
  reviewGuidesEnabled: Schema.Boolean,
  reviewGuideInstructions: Schema.String,
  writerModel: Schema.NullOr(AgentsModelChoice),
  reviewGuideModel: Schema.NullOr(AgentsModelChoice),
  textGenerationModel: Schema.NullOr(AgentsModelChoice),
  models: Schema.Array(AgentsModelOption),
  /** Enabled text generators: they may write source control text, never review guides. */
  textGeneratorIds: Schema.Array(ProviderInstanceId),
  /** Every saved text generator, for whether another environment reaches the same API. */
  textGenerators: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      kind: Schema.String,
      baseUrl: Schema.String,
      enabled: Schema.Boolean,
    }),
  ),
  /** Per project, the model overrides the server ignores because their provider is off. */
  unusableProjectModels: Schema.Record(
    Schema.String,
    Schema.Array(Schema.Literals(PROJECT_MODEL_OVERRIDE_KEYS)),
  ),
  defaultAutoPull: Schema.Boolean,
  removeAgentCreditsOnMerge: Schema.Boolean,
  pullRequestMergeMethod: Schema.NullOr(AgentsMergeMethod),
  /** Per host kind; only hosts whose definition has `credentials`. */
  credentials: Schema.Record(Schema.String, AgentsHostCredentials),
  /** Raw generic settings of hosts without `credentials`, keyed by kind. */
  hostSettings: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  issueTrackerAccounts: Schema.Boolean,
  /** Setting keys an administrator's policy locks, each with the organization that locked it. */
  managedBy: Schema.Record(Schema.String, Schema.String),
});
export type AgentsSourceControlSettings = typeof AgentsSourceControlSettings.Type;

export const AgentsSourceControlPatch = Schema.Struct({
  writingStyle: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.optionalKey(AgentsWritingMode),
      customInstructions: Schema.optionalKey(Schema.String),
      followChangeRequestTemplates: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  reviewGuidesEnabled: Schema.optionalKey(Schema.Boolean),
  reviewGuideInstructions: Schema.optionalKey(Schema.String),
  writerModel: Schema.optionalKey(Schema.NullOr(AgentsModelChoice)),
  reviewGuideModel: Schema.optionalKey(Schema.NullOr(AgentsModelChoice)),
  defaultAutoPull: Schema.optionalKey(Schema.Boolean),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(AgentsMergeMethod)),
  /** Merged per host kind, replacing the patched fields whole, as the server applies it. */
  sourceControlHosts: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  ),
});
export type AgentsSourceControlPatch = typeof AgentsSourceControlPatch.Type;

export const AgentsSignInPrompt = Schema.Struct({
  userCode: Schema.String,
  verificationUri: Schema.String,
  expiresAt: Schema.Number,
});
export type AgentsSignInPrompt = typeof AgentsSignInPrompt.Type;

export const AgentsSourceControlAccount = Schema.Struct({
  host: Schema.String,
  account: Schema.String,
  active: Schema.Boolean,
  authenticated: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
  environmentVariable: Schema.optionalKey(Schema.String),
});
export type AgentsSourceControlAccount = typeof AgentsSourceControlAccount.Type;
