import { UiSchema } from "effect/ui";
import { ProjectId, ProviderInstanceId, SecretProviderId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { AgentsAuthState } from "../../domain/settings/AgentsModel.ts";
import { AgentsAcpAgent, AgentsInstallState } from "../../domain/settings/AgentsProvidersModel.ts";

const Removal = Schema.Struct({
  instanceId: ProviderInstanceId,
  kind: Schema.Literals(["delete", "reset"]),
});

const VariableDraft = Schema.Struct({
  instanceId: ProviderInstanceId,
  name: Schema.String,
  value: Schema.String,
  sensitive: Schema.Boolean,
});

const CustomModelDraft = Schema.Struct({
  instanceId: ProviderInstanceId,
  slug: Schema.String,
  /** Why the last Add was refused, shown under the field until the slug changes. */
  error: Schema.NullOr(Schema.String),
});

const AddConfig = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean]));

/** One driver's wizard identity and config, kept while another driver is picked (as apps/web). */
const AddDraft = Schema.Struct({
  label: Schema.String,
  instanceId: Schema.NullOr(Schema.String),
  accentColor: Schema.String,
  config: AddConfig,
});

export const SecretTarget = Schema.Literals(["config", "environment"]);
export const ProjectOverrideValue = Schema.Literals(["inherit", "on", "off"]);

export const ProvidersSettingsModel = Schema.Struct({
  selectedInstanceId: Schema.NullOr(ProviderInstanceId),
  refreshing: Schema.Boolean,
  updating: Schema.Array(ProviderInstanceId),
  /** "Update all" is running across the connected machines. */
  updatingAll: Schema.Boolean,
  /** The version advisory popover that is open, as `${instanceId}:list` or `:editor`. */
  advisoryOpen: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  notice: Schema.NullOr(Schema.String),
  auth: Schema.Record(ProviderInstanceId, AgentsAuthState),
  authPending: Schema.NullOr(ProviderInstanceId),
  /** The instance whose sign-in updates stream in while a flow is open. */
  authWatching: Schema.NullOr(ProviderInstanceId),
  authMethod: Schema.Record(ProviderInstanceId, Schema.String),
  /** Why the sign-in terminal of this instance stopped working. */
  terminalError: Schema.Record(ProviderInstanceId, Schema.Literals(["load", "respond"])),
  /** Typed sign-in secrets. Plain here so the page still restores; `restore` clears them. */
  credentialValues: Schema.Record(ProviderInstanceId, Schema.Record(Schema.String, Schema.String)),
  /** A pasted OAuth callback URL, which carries the authorization code; `restore` clears it. */
  callbackUrl: Schema.Record(ProviderInstanceId, Schema.String),
  install: Schema.Record(ProviderInstanceId, AgentsInstallState),
  installWatching: Schema.NullOr(ProviderInstanceId),
  adding: Schema.Boolean,
  addDriver: Schema.String,
  addLabel: Schema.String,
  /** The add dialog's wizard step: provider, identity, config. */
  addStep: Schema.Number,
  addInstanceId: Schema.NullOr(Schema.String),
  addShowMore: Schema.Boolean,
  addAttempted: Schema.Boolean,
  /** The new instance's accent color, "" for none. */
  addAccentColor: Schema.String,
  /** The new instance's Config step values, by settings field key. */
  addConfig: AddConfig,
  /** Other drivers' drafts, restored when the wizard switches back to them. */
  addDrafts: Schema.Record(Schema.String, AddDraft),
  /** An ACP Registry instance configured by hand instead of picked from search. */
  addAcpMode: Schema.NullOr(Schema.Literals(["manual", "local"])),
  /** The registry agent picked and prepared in the Provider step. */
  addAcpAgent: Schema.NullOr(AgentsAcpAgent),
  addSaving: Schema.Boolean,
  /** The registry instance just created; the wizard's Sign in step runs its sign-in. */
  addCreatedInstanceId: Schema.NullOr(ProviderInstanceId),
  /** The "Add ChatGPT account" step's name while it shows, else null. */
  chatGptAccountName: Schema.NullOr(Schema.String),
  /** The account's new Codex instance once created; the dialog then runs its sign-in. */
  chatGptInstanceId: Schema.NullOr(ProviderInstanceId),
  chatGptCreating: Schema.Boolean,
  acpQuery: Schema.String,
  acpPreparing: Schema.NullOr(Schema.String),
  /** Why the registry agent picked last could not be prepared. */
  acpPrepareError: Schema.NullOr(Schema.String),
  removal: Schema.NullOr(Removal),
  /** Secret provider picked for a field before its reference is typed, keyed by field slot. */
  secretSource: Schema.Record(Schema.String, Schema.NullOr(SecretProviderId)),
  variableDraft: Schema.NullOr(VariableDraft),
  customModelDraft: Schema.NullOr(CustomModelDraft),
  modelFilter: Schema.String,
  overrideProjectId: Schema.NullOr(ProjectId),
  /** When the "Checked … ago" label was last brought up to date. */
  nowMs: Schema.Number,
});
export type ProvidersSettingsModel = typeof ProvidersSettingsModel.Type;

const Instance = { instanceId: ProviderInstanceId };
const NullableError = { error: Schema.NullOr(Schema.String) };

export const ProvidersSettingsMessage = UiSchema.TaggedEnum({
  PressedProvider: Instance,
  ToggledProviderEnabled: { ...Instance, enabled: Schema.Boolean },
  PressedRefresh: {},
  CompletedRefresh: NullableError,
  PressedUpdate: { ...Instance, driver: Schema.String },
  CompletedUpdate: { ...Instance, driver: Schema.String, ...NullableError },
  PressedUpdateAll: {},
  CompletedUpdateAll: {
    toast: Schema.NullOr(
      Schema.Struct({
        variant: Schema.Literals(["success", "error"]),
        title: Schema.String,
        description: Schema.String,
      }),
    ),
  },
  ToggledAdvisory: { key: Schema.String, open: Schema.Boolean },
  FailedCopyUpdateCommand: { provider: Schema.String, message: Schema.String },
  ChangedDisplayName: { ...Instance, value: Schema.String },
  ChangedAccentColor: { ...Instance, value: Schema.String },
  PressedClearAccentColor: Instance,
  ToggledUsageAccess: { ...Instance, allowed: Schema.Boolean },
  ChangedRuntimeField: { ...Instance, key: Schema.String, value: Schema.String },
  ToggledRuntimeField: { ...Instance, key: Schema.String, value: Schema.Boolean },
  PressedClearRuntimeField: { ...Instance, key: Schema.String },
  ChangedSecretSource: {
    ...Instance,
    target: SecretTarget,
    key: Schema.String,
    /** Null picks a typed value. */
    providerId: Schema.NullOr(SecretProviderId),
  },
  ChangedSecretReference: {
    ...Instance,
    target: SecretTarget,
    key: Schema.String,
    value: Schema.String,
  },
  ChangedCommandArgument: { ...Instance, index: Schema.Number, value: Schema.String },
  PressedAddCommandArgument: Instance,
  PressedRemoveCommandArgument: { ...Instance, index: Schema.Number },
  ChangedEnvironmentField: { ...Instance, name: Schema.String, value: Schema.String },
  PressedClearEnvironmentField: { ...Instance, name: Schema.String },
  ChangedVariableName: { ...Instance, index: Schema.Number, value: Schema.String },
  ChangedVariableValue: { ...Instance, index: Schema.Number, value: Schema.String },
  ToggledVariableSensitive: { ...Instance, index: Schema.Number },
  PressedRemoveVariable: { ...Instance, index: Schema.Number },
  PressedAddVariable: Instance,
  ChangedNewVariableName: { value: Schema.String },
  ChangedNewVariableValue: { value: Schema.Redacted(Schema.String) },
  ToggledNewVariableSensitive: {},
  PressedSaveNewVariable: {},
  PressedCancelNewVariable: {},
  CompletedMutation: NullableError,
  PressedDelete: Instance,
  PressedReset: Instance,
  PressedConfirmRemoval: {},
  PressedCancelRemoval: {},
  CompletedUninstallAcp: NullableError,
  ToggledModelHidden: { ...Instance, model: Schema.String, hidden: Schema.Boolean },
  PressedSetAllModelsHidden: { ...Instance, hidden: Schema.Boolean },
  ToggledModelFavorite: { ...Instance, model: Schema.String, favorite: Schema.Boolean },
  PressedMoveModel: { ...Instance, model: Schema.String, direction: Schema.Literals([-1, 1]) },
  ChangedModelFilter: { value: Schema.String },
  PressedAddCustomModel: Instance,
  ChangedCustomModelSlug: { value: Schema.String },
  PressedSaveCustomModel: {},
  PressedCancelCustomModel: {},
  PressedRemoveCustomModel: { ...Instance, slug: Schema.String },
  CompletedSaveSettings: NullableError,
  PressedSignIn: Instance,
  PressedOpenSignIn: Instance,
  PressedCancelSignIn: Instance,
  PressedSignOut: Instance,
  ChangedAuthMethod: { ...Instance, methodId: Schema.String },
  PressedRemoveAuthMethod: { ...Instance, methodId: Schema.String },
  FailedAuthTerminal: { ...Instance, reason: Schema.Literals(["load", "respond"]) },
  ChangedCredentialValue: {
    ...Instance,
    name: Schema.String,
    value: Schema.Redacted(Schema.String),
  },
  PressedSubmitCredentials: Instance,
  ChangedCallbackUrl: { ...Instance, value: Schema.Redacted(Schema.String) },
  PressedSubmitCallbackUrl: Instance,
  CompletedProviderAuth: {
    ...Instance,
    state: Schema.NullOr(AgentsAuthState),
    ...NullableError,
  },
  ReceivedAuthState: { state: AgentsAuthState },
  PressedInstall: Instance,
  PressedCancelInstall: Instance,
  CompletedInstall: { ...Instance, state: Schema.NullOr(AgentsInstallState), ...NullableError },
  ReceivedInstallState: { ...Instance, state: AgentsInstallState },
  ChangedCodexSetupMode: { ...Instance, mode: Schema.String },
  ChangedOverrideProject: { projectId: ProjectId },
  ChangedProjectOverride: { ...Instance, value: ProjectOverrideValue },
  PressedAddProvider: {},
  PressedCancelAdd: {},
  ChangedAddDriver: { driver: Schema.String },
  ChangedAddLabel: { value: Schema.String },
  ChangedAddInstanceId: { value: Schema.String },
  ChangedAddStep: { step: Schema.Number },
  ChangedAddAccentColor: { value: Schema.String },
  PressedClearAddAccentColor: {},
  ChangedAddConfigField: { key: Schema.String, value: Schema.String },
  ToggledAddConfigField: { key: Schema.String, value: Schema.Boolean },
  PressedAcpManual: {},
  PressedAcpLocal: {},
  PressedAcpSearchRegistry: {},
  ToggledAddShowMore: {},
  PressedContinueWithChatGpt: {},
  ChangedChatGptAccountName: { value: Schema.String },
  RequestedCreateChatGptAccount: {},
  CreatedChatGptAccount: { instanceId: ProviderInstanceId, error: Schema.NullOr(Schema.String) },
  PressedCreateProvider: {},
  CompletedCreateProvider: { ...Instance, ...NullableError },
  ChangedAcpQuery: { value: Schema.String },
  PressedAddAcpAgent: { agent: AgentsAcpAgent },
  CompletedPrepareAcp: { agent: AgentsAcpAgent, ...NullableError },
  DismissedBanner: {},
  Ticked: { nowMs: Schema.Number },
});
export type ProvidersSettingsMessage = typeof ProvidersSettingsMessage.Type;
