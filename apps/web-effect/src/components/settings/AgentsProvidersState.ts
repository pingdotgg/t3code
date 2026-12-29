import * as UiSchema from "effect/ui/UiSchema";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SecretProviderId,
  SecretReference as SecretReferenceSchema,
} from "@t3tools/contracts/secretReference";
import * as Schema from "effect/Schema";

import { AgentsAuthState } from "../../domain/settings/AgentsModel.ts";
import * as ConfirmDialog from "../../ui/ConfirmDialog.ts";
import { CustomModelDraft as EditDraft } from "./AgentsCustomModelDraft.ts";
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

const AddConfig = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Boolean, SecretReferenceSchema]),
);

/** One driver's wizard identity and config, kept while another driver is picked (as apps/web). */
const AddDraft = Schema.Struct({
  label: Schema.String,
  instanceId: Schema.NullOr(Schema.String),
  accentColor: Schema.String,
  config: AddConfig,
});

export const SecretTarget = Schema.Literals(["config", "environment"]);

/** apps/web's SaveFeedback: a field's latest save, shown next to its title. */
export const SaveMarkState = Schema.Struct({
  status: Schema.Literals(["saving", "saved", "failed"]),
  /** Only the latest save of a field moves its mark. */
  attempt: Schema.Number,
});
export type SaveMarkState = typeof SaveMarkState.Type;

export const ManualRefreshStamp = Schema.Struct({
  refreshedAt: Schema.String,
  serverCheckedAt: Schema.NullOr(Schema.String),
});

export const ProvidersSettingsModel = Schema.Struct({
  selectedInstanceId: Schema.NullOr(ProviderInstanceId),
  refreshing: Schema.Boolean,
  updating: Schema.Array(ProviderInstanceId),
  /** "Update all" is running across the connected machines. */
  updatingAll: Schema.Boolean,
  /** Fields' latest saves, by `${instanceId}:${field}`. */
  saveMarks: Schema.Record(Schema.String, SaveMarkState),
  /** The provider whose More actions menu is open. */
  actionsOpen: Schema.NullOr(ProviderInstanceId),
  /** The provider whose signed-in account menu (apps/web's Manage) is open. */
  accountMenu: Schema.NullOr(ProviderInstanceId),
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
  /** The registry's "Set up manually" menu. */
  addManualMenuOpen: Schema.Boolean,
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
  /** The Details step's Advanced fold: instance ID and launch settings. */
  addAdvancedOpen: Schema.Boolean,
  /** How a new Codex runs: the Codex CLI, or T3 Code's own copy signed in to ChatGPT. */
  addCodexAccount: Schema.Literals(["cli", "chatgpt"]),
  /** A local ACP command's launch arguments, one per row. */
  addCommandArgs: Schema.Array(Schema.String),
  /** A local ACP command's environment; `restore` blanks sensitive values. */
  addVariables: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      value: Schema.Union([Schema.String, SecretReferenceSchema]),
      sensitive: Schema.Boolean,
      /** The source picked on the name line, before a reference for it is committed. */
      source: Schema.optionalKey(Schema.NullOr(SecretProviderId)),
    }),
  ),
  /** The "Add ChatGPT account" step's name while it shows, else null. */
  chatGptAccountName: Schema.NullOr(Schema.String),
  /** The account's new Codex instance once created; the dialog then runs its sign-in. */
  chatGptInstanceId: Schema.NullOr(ProviderInstanceId),
  chatGptCreating: Schema.Boolean,
  acpQuery: Schema.String,
  acpPreparing: Schema.NullOr(Schema.String),
  /** Why the registry agent picked last could not be prepared. */
  /** The agent whose preparing failed, shown under its row. */
  acpPrepareError: Schema.NullOr(Schema.Struct({ agentId: Schema.String, message: Schema.String })),
  removal: Schema.NullOr(Removal),
  /** apps/web asks before signing out, since that stops threads that share the sign-in. */
  confirmSignOut: ConfirmDialog.State(
    Schema.Struct({ instanceId: ProviderInstanceId, name: Schema.String }),
  ),
  /** apps/web asks before removing the runtime T3 Code downloaded. */
  confirmRemoveRuntime: ConfirmDialog.State(Schema.Struct({ instanceId: ProviderInstanceId })),
  /** apps/web asks before moving Codex between its ChatGPT connection and the Codex CLI. */
  confirmCodexCliSwitch: ConfirmDialog.State(
    Schema.Struct({ instanceId: ProviderInstanceId, to: Schema.Literals(["cli", "chatgpt"]) }),
  ),
  removingRuntime: Schema.NullOr(ProviderInstanceId),
  variableDraft: Schema.NullOr(VariableDraft),
  customModelDraft: Schema.NullOr(CustomModelDraft),
  /** The saved custom model open in apps/web's CustomModelEditor (name and composer options). */
  customModelEdit: Schema.NullOr(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      draft: EditDraft,
      error: Schema.NullOr(Schema.String),
    }),
  ),
  modelFilter: Schema.String,
  /** The open provider's "Overridden for this project" popover. */
  overrideInheritanceOpen: Schema.Boolean,
  /** When the "Checked … ago" label was last brought up to date. */
  nowMs: Schema.Number,
  /** The last manual refresh, which the label shows while the server's check stamp stays put. */
  manualRefresh: Schema.NullOr(ManualRefreshStamp),
});
export type ProvidersSettingsModel = typeof ProvidersSettingsModel.Type;

const Instance = { instanceId: ProviderInstanceId };
const NullableError = { error: Schema.NullOr(Schema.String) };

export const ProvidersSettingsMessage = UiSchema.TaggedEnum({
  PressedProvider: Instance,
  ToggledProviderEnabled: { ...Instance, enabled: Schema.Boolean },
  PressedRefresh: {},
  CompletedRefresh: { ...NullableError, stamp: Schema.NullOr(ManualRefreshStamp) },
  PressedUpdate: {
    ...Instance,
    driver: Schema.String,
    targetVersion: Schema.NullOr(Schema.String),
  },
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
  ToggledActionsMenu: { instanceId: Schema.NullOr(ProviderInstanceId) },
  PressedCopyUpdateCommand: {
    provider: Schema.String,
    command: Schema.String,
    installs: Schema.Boolean,
  },
  CopiedUpdateCommand: { provider: Schema.String, installs: Schema.Boolean },
  FailedCopyUpdateCommand: {
    provider: Schema.String,
    message: Schema.String,
    installs: Schema.Boolean,
  },
  ChangedDisplayName: { ...Instance, value: Schema.String },
  ChangedAccentColor: { ...Instance, value: Schema.String },
  PressedClearAccentColor: Instance,
  ToggledUsageAccess: { ...Instance, allowed: Schema.Boolean },
  ChangedRuntimeField: { ...Instance, key: Schema.String, value: Schema.String },
  ToggledRuntimeField: { ...Instance, key: Schema.String, value: Schema.Boolean },
  PressedClearRuntimeField: { ...Instance, key: Schema.String },
  /** A secret field switched to a provider reference, or back to a typed value (null). */
  ChangedSecret: {
    ...Instance,
    target: SecretTarget,
    key: Schema.String,
    secret: Schema.NullOr(SecretReferenceSchema),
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
  CompletedFieldSave: { key: Schema.String, attempt: Schema.Number, ...NullableError },
  ExpiredSaveMark: { key: Schema.String, attempt: Schema.Number },
  PressedDelete: Instance,
  PressedReset: Instance,
  PressedConfirmRemoval: {},
  PressedCancelRemoval: {},
  CompletedRemoval: {
    name: Schema.String,
    kind: Schema.Literals(["delete", "reset"]),
    ...NullableError,
  },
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
  PressedEditCustomModel: { ...Instance, slug: Schema.String },
  ChangedCustomModelEdit: { draft: EditDraft, clearError: Schema.Boolean },
  PressedSaveCustomModelEdit: {},
  PressedCancelCustomModelEdit: {},
  CompletedSaveSettings: NullableError,
  PressedSignIn: Instance,
  PressedSignInWith: { ...Instance, methodId: Schema.String },
  ToggledAccountMenu: { instanceId: Schema.NullOr(ProviderInstanceId) },
  PressedOpenSignIn: Instance,
  PressedCancelSignIn: Instance,
  PressedSignOut: Instance,
  ConfirmedSignOut: {},
  CancelledSignOut: {},
  CompletedSignOut: { ...Instance, state: AgentsAuthState, title: Schema.String },
  FailedCopySignInLink: {},
  ChangedAuthMethod: { ...Instance, methodId: Schema.String },
  PressedRemoveAuthMethod: { ...Instance, methodId: Schema.String },
  FailedAuthTerminal: { ...Instance, reason: Schema.Literals(["load", "respond"]) },
  ChangedCredentialValue: {
    ...Instance,
    name: Schema.String,
    value: Schema.Redacted(Schema.String),
  },
  PressedSubmitCredentials: Instance,
  PressedPlaintextStorageChoice: { ...Instance, allow: Schema.Boolean },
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
  PressedCodexCliSwitch: { ...Instance, to: Schema.Literals(["cli", "chatgpt"]) },
  ConfirmedCodexCliSwitch: {},
  CancelledCodexCliSwitch: {},
  PressedRemoveRuntime: Instance,
  CancelledRemoveRuntime: {},
  ConfirmedRemoveRuntime: {},
  CompletedRemoveRuntime: {
    ...Instance,
    state: Schema.NullOr(AgentsInstallState),
    ...NullableError,
  },
  /** Null resets the project to the device setting. */
  ChangedProjectOverride: { ...Instance, enabled: Schema.NullOr(Schema.Boolean) },
  ToggledOverrideInheritance: { open: Schema.Boolean },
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
  ChangedAddConfigSecret: { key: Schema.String, value: Schema.Redacted(Schema.String) },
  ChangedAddConfigSecretReference: {
    key: Schema.String,
    secret: Schema.NullOr(SecretReferenceSchema),
  },
  PressedAcpManual: {},
  PressedAcpLocal: {},
  ToggledAcpManualMenu: { open: Schema.Boolean },
  ToggledAddAdvanced: {},
  ChangedAddCodexAccount: { value: Schema.Literals(["cli", "chatgpt"]) },
  PressedContinueWithChatGpt: {},
  ChangedChatGptAccountName: { value: Schema.String },
  RequestedCreateChatGptAccount: {},
  CreatedChatGptAccount: { instanceId: ProviderInstanceId, error: Schema.NullOr(Schema.String) },
  FailedCreateChatGptAccount: { error: Schema.String },
  PressedCreateProvider: {},
  PressedAddLocalArgument: {},
  ChangedLocalArgument: { index: Schema.Number, value: Schema.String },
  PressedRemoveLocalArgument: { index: Schema.Number },
  PressedAddLocalVariable: {},
  ChangedLocalVariableName: { index: Schema.Number, value: Schema.String },
  ChangedLocalVariableValue: { index: Schema.Number, value: Schema.Redacted(Schema.String) },
  ChangedLocalVariableSecret: {
    index: Schema.Number,
    secret: Schema.NullOr(SecretReferenceSchema),
  },
  ToggledLocalVariableSensitive: { index: Schema.Number },
  PressedRemoveLocalVariable: { index: Schema.Number },
  ChangedLocalVariableSource: { index: Schema.Number, provider: Schema.NullOr(SecretProviderId) },
  CompletedCreateProvider: { ...Instance, ...NullableError },
  ChangedAcpQuery: { value: Schema.String },
  PressedRetryAcpSearch: {},
  PressedAddAcpAgent: { agent: AgentsAcpAgent },
  CompletedPrepareAcp: { agent: AgentsAcpAgent, ...NullableError },
  DismissedBanner: {},
  Ticked: { nowMs: Schema.Number },
});
export type ProvidersSettingsMessage = typeof ProvidersSettingsMessage.Type;
