import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { chatGptSwitchBack, codexCliSwitch } from "@t3tools/client-runtime/codex-cli-switch";
import { newProviderInstance } from "@t3tools/client-runtime/new-provider";
import {
  buildProviderInstanceOverridePatch,
  canManageProviderAccount,
  canWriteProviderOverride,
  missingProviderProgram,
  planProviderInstanceUpdate,
  providerInstanceName,
  providerInstanceRemovalPrompt,
  resolveProviderInstanceEnablement,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  getProviderInstanceSummary,
  installedProviderVersion,
  providerStatusTone,
} from "@t3tools/client-runtime/provider-status";
import {
  hasProviderCompatibilityWarning,
  providerVersionState,
} from "@t3tools/client-runtime/provider-update";
import { providerSignOutNote } from "@t3tools/client-runtime/provider-sign-in";
import { uncheckedProvidersNote } from "@t3tools/client-runtime/provider-update-all";
import { msUntilRelativeTimeChange } from "@t3tools/client-runtime/relative-time";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as Html from "effect/ui/html/Html";
import { ClientServerSettingsPatch } from "@t3tools/contracts/settings";
import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts/acpRegistry";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInstanceMutation,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type SecretReference } from "@t3tools/contracts/secretReference";
import { type ServerConfig, type ServerProvider } from "@t3tools/contracts/server";
import {
  Check,
  CircleArrowUp,
  Copy,
  Download,
  EllipsisVertical,
  Info,
  Layers,
  Plus,
  RefreshCw,
  TriangleAlert,
} from "lucide";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as EffectRecord from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { formatRelativeTime } from "../../lib/time.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { providerRuntimeState } from "@t3tools/client-runtime/provider-install";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { projectAgentsEnvironment } from "../../services/SettingsAgentsApi.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import {
  AccountRow,
  CommitInput,
  EnvironmentFields,
  InstallRow,
  MachineRow,
  ModelsList,
  RuntimeFields,
  VariablesEditor,
} from "./AgentsProviderEditor.ts";
import {
  buildProviderRows,
  commandArguments,
  configValue,
  customModels,
  displayModels,
  driverAllowed,
  genericVariables,
  isVariableName,
  managedLocks,
  MAX_CUSTOM_MODEL_LENGTH,
  movedModelOrder,
  addDialogInstanceId,
  addDialogInstanceIdError,
  runtimeFields,
  showsCommandArguments,
  withAccentColor,
  withConfigValue,
  withCustomModels,
  withDisplayName,
  withEnvironmentField,
  withGenericVariables,
  lastCheckedAt,
  shownCheckedAt,
  type AgentsProviderRow,
  type AgentsVariable,
} from "./AgentsProviderLogic.ts";
import {
  AgentsProviderSectionsLayers,
  ProviderAdvancedSettings,
  TextGeneratorsSettings,
  UsageSourcesSettings,
} from "./AgentsProviderSections.ts";
import { AcpSessionsSettings } from "./AgentsAcpSessions.ts";
import { GetTextGeneratorModels } from "../../queries/settings/GetTextGeneratorModels.ts";
import { GetAgentsProviderSettings } from "../../queries/settings/GetAgentsProviderSettings.ts";
import { SearchAcpRegistry } from "../../queries/settings/SearchAcpRegistry.ts";
import type { AgentsProviderSettings } from "../../domain/settings/AgentsProvidersModel.ts";
import {
  definitionFromDraft,
  draftFromDefinition,
  validateDraft,
} from "./AgentsCustomModelDraft.ts";
import {
  ProvidersSettingsMessage,
  ProvidersSettingsModel,
  type ProvidersSettingsMessage as ProvidersMessage,
  ManualRefreshStamp,
  type SaveMarkState,
} from "./AgentsProvidersState.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { CodexManagedRuntime, CodexSetup, codexProviderFacts } from "./AgentsCodexSetup.ts";
import {
  CHATGPT_SWITCH_BACK,
  chatGptSwitchBackPrompt,
  CODEX_CLI_SWITCH,
  codexCliSwitchPrompt,
} from "./codexCliSwitchCopy.ts";
import { factsOfProjection, type ProviderVersionFacts } from "./AgentsProviderVersion.ts";
import {
  LiveProviderUpdateMachines,
  LiveUncheckedProviders,
  UpdateAllProviders,
  updatableMachineLine,
  type ProviderUpdateMachine,
} from "./AgentsProviderUpdates.ts";
import { AgentsBanner } from "./AgentsSettingsUi.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { projectScopeMembers } from "./DataProjectScope.ts";
import { PROVIDER_PRESENTATION } from "../usage/usagePresentation.ts";
import { usageAccessReadsText } from "../usage/UsageAccess.ts";
import {
  ACP_REGISTRY_DRIVER,
  ADDABLE_DRIVERS,
  AddProviderDialog,
  addInstanceIdOf,
  chatGptAccountLabel,
  driverLabelOf,
  WIZARD_DRIVERS,
} from "./AgentsProviderAddDialog.ts";
import {
  acpRequiredError,
  acpSelectionError,
  ADD_STEPS,
  draftConfig,
  invalidDraftField,
  variableBlocksSave,
  LOCAL_ACP_DRAFT,
  resolveAddNavigation,
} from "./AgentsProviderAddSteps.ts";
import {
  Alert,
  AlertDescription,
  AlertLayout,
  AlertTitle,
  Badge,
  Button,
  ConfirmDialog,
  LucideIcon,
  Menu,
  Popover,
  Settings,
  Skeleton,
  Spinner,
  Switch,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { AccentColorPicker as AccentColorPopover } from "./AccentColorPicker.ts";
import { agentsResult } from "./agentsResult.ts";
import {
  AgentsAuthState,
  AgentsEnvironmentTag,
  AgentsSettingsPatch,
  type AgentsEnvironment,
} from "../../domain/settings/AgentsModel.ts";
import {
  AgentsAcpPrepared,
  AgentsInstallState,
} from "../../domain/settings/AgentsProvidersModel.ts";
import * as Schema from "effect/Schema";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

export { ProvidersSettingsMessage, ProvidersSettingsModel };

type H = Html.H<ProvidersMessage>;
const ProviderAuthAction = Schema.Literals(["read", "start", "accept", "cancel", "logout"]);
const ProviderAuthStep = Schema.Literals([
  "start",
  "credentials",
  "complete",
  "removeMethod",
  "allowPlaintextStorage",
  "denyPlaintextStorage",
]);

class SaveAgentsSettings extends Command.Service<SaveAgentsSettings>()(
  "settings/ProvidersSettings/SaveAgentsSettings",
  {
    args: { patch: AgentsSettingsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.updateSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

class MutateProviderInstance extends Command.Service<MutateProviderInstance>()(
  "settings/ProvidersSettings/MutateProviderInstance",
  {
    args: {
      mutation: ProviderInstanceMutation,
      patch: Schema.optionalKey(ClientServerSettingsPatch),
    },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ mutation, patch }) =>
        api.mutateProviderInstance(mutation, patch).pipe(Effect.asVoid);
    }),
  );
}

/** apps/web's AddCodexAccountDialog: a managed Codex instance under a fresh `codex_<uuid>` id. */
class CreateChatGptAccount extends Command.Service<CreateChatGptAccount>()(
  "settings/ProvidersSettings/CreateChatGptAccount",
  {
    args: { displayName: Schema.String },
    success: ProviderInstanceId,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return Effect.fn("ProvidersSettings.createChatGptAccount")(function* ({ displayName }) {
        const instanceId = ProviderInstanceId.make(
          `codex_${yield* Effect.sync(() => SecureRandom.uuidV4Unsafe())}`,
        );
        yield* api.mutateProviderInstance({
          operation: "create",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("codex"),
            displayName,
            enabled: true,
            config: { enabled: true, setupMode: "managed" },
          },
        });
        return instanceId;
      });
    }),
  );
}

class RefreshProviders extends Command.Service<RefreshProviders>()(
  "settings/ProvidersSettings/RefreshProviders",
  {
    args: { instanceId: Schema.NullOr(ProviderInstanceId) },
    success: ManualRefreshStamp,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      // The server answers an unchanged check without a new stamp, so the refresh keeps its own.
      // apps/web's manual Refresh also reads secrets again, so a key stored since is picked up.
      return ({ instanceId }) =>
        Effect.gen(function* () {
          yield* api.refreshProviders(instanceId, { reloadSecrets: true });
          const serverCheckedAt = yield* api.environment.pipe(
            Effect.map(lastCheckedAt),
            Effect.orElseSucceed(() => null),
          );
          const refreshedAt = DateTime.formatIso(yield* DateTime.now);
          return { refreshedAt, serverCheckedAt };
        });
    }),
  );
}

// `switch`: a repeated press replaces a copy still running.
const CopyUpdateCommand = Command.make(
  "settings/ProvidersSettings/CopyUpdateCommand",
  {
    args: { command: Schema.String, provider: Schema.String, installs: Schema.Boolean },
    mode: "switch",
  },
  ({ command, provider, installs }) =>
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(command),
      catch: (cause) => (cause instanceof Error ? cause.message : "Clipboard unavailable"),
    }).pipe(
      Effect.match({
        onSuccess: () => Msg.CopiedUpdateCommand({ provider, installs }),
        onFailure: (message) => Msg.FailedCopyUpdateCommand({ provider, message, installs }),
      }),
    ),
);

class UpdateProvider extends Command.Service<UpdateProvider>()(
  "settings/ProvidersSettings/UpdateProvider",
  {
    args: {
      driver: Schema.String,
      instanceId: ProviderInstanceId,
      targetVersion: Schema.NullOr(Schema.String),
    },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ driver, instanceId, targetVersion }) =>
        api
          .updateProvider({ driver, instanceId, targetVersion: targetVersion ?? undefined })
          .pipe(Effect.asVoid);
    }),
  );
}

class RunProviderAuth extends Command.Service<RunProviderAuth>()(
  "settings/ProvidersSettings/RunProviderAuth",
  {
    args: {
      action: ProviderAuthAction,
      instanceId: ProviderInstanceId,
      flowId: Schema.NullOr(Schema.String),
      interactionId: Schema.NullOr(Schema.String),
    },
    success: AgentsAuthState,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action, instanceId, flowId, interactionId }) => {
        switch (action) {
          case "read":
            return api.providerAuthState(instanceId);
          case "start":
            return api.startProviderAuth(instanceId);
          case "accept":
            return api.acceptProviderAuthBrowser({
              instanceId,
              flowId: flowId ?? "",
              interactionId: interactionId ?? "",
            });
          case "cancel":
            return api.cancelProviderAuth({ instanceId, flowId: flowId ?? "" });
          case "logout":
            return api.logoutProvider(instanceId);
        }
      };
    }),
  );
}

class SaveServerSettings extends Command.Service<SaveServerSettings>()(
  "settings/ProvidersSettings/SaveServerSettings",
  {
    args: { patch: ClientServerSettingsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.saveServerSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

class RunProviderAuthStep extends Command.Service<RunProviderAuthStep>()(
  "settings/ProvidersSettings/RunProviderAuthStep",
  {
    args: {
      step: ProviderAuthStep,
      instanceId: ProviderInstanceId,
      flowId: Schema.NullOr(Schema.String),
      interactionId: Schema.NullOr(Schema.String),
      methodId: Schema.NullOr(Schema.String),
      /** The pasted callback URL of a `complete` step, which carries the authorization code. */
      text: Schema.Redacted(Schema.String),
      values: Schema.Record(Schema.String, Schema.Redacted(Schema.String)),
    },
    success: AgentsAuthState,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ step, instanceId, flowId, interactionId, methodId, text, values }) => {
        const flow = { instanceId, flowId: flowId ?? "", interactionId: interactionId ?? "" };
        const effect =
          step === "start"
            ? api.startProviderAuthMethod({ instanceId, methodId })
            : step === "credentials"
              ? api.respondProviderAuth({
                  ...flow,
                  response: {
                    type: "credentials",
                    values: EffectRecord.map(values, Redacted.value),
                  },
                })
              : step === "allowPlaintextStorage" || step === "denyPlaintextStorage"
                ? api.respondProviderAuth({
                    ...flow,
                    response: {
                      type: "plaintextStorage",
                      allow: step === "allowPlaintextStorage",
                    },
                  })
                : step === "complete"
                  ? api.completeProviderAuth({
                      instanceId,
                      flowId: flowId ?? "",
                      callbackUrl: Redacted.value(text).trim(),
                    })
                  : api.removeProviderAuthMethod({ instanceId, methodId: methodId ?? "" });
        return effect;
      };
    }),
  );
}

class RunProviderInstall extends Command.Service<RunProviderInstall>()(
  "settings/ProvidersSettings/RunProviderInstall",
  {
    args: {
      instanceId: ProviderInstanceId,
      cancelOperationId: Schema.NullOr(Schema.String),
    },
    success: AgentsInstallState,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ instanceId, cancelOperationId }) =>
        cancelOperationId === null
          ? api.startProviderInstall(instanceId)
          : api.cancelProviderInstall({ instanceId, operationId: cancelOperationId });
    }),
  );
}

class RemoveProviderInstallation extends Command.Service<RemoveProviderInstallation>()(
  "settings/ProvidersSettings/RemoveProviderInstallation",
  {
    args: { instanceId: ProviderInstanceId },
    success: AgentsInstallState,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) =>
        ({ instanceId }) =>
          api.removeProviderInstallation(instanceId),
    ),
  );
}

/** apps/web's search.refresh: asks the registry again after a failed search. */
class RetryAcpSearch extends Command.Service<RetryAcpSearch>()(
  "settings/ProvidersSettings/RetryAcpSearch",
  { args: { query: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) => SearchAcpRegistry.invalidate(args).pipe(Effect.as(Component.noop))),
  );
}

class PrepareAcpAgent extends Command.Service<PrepareAcpAgent>()(
  "settings/ProvidersSettings/PrepareAcpAgent",
  {
    args: { agentId: Schema.String },
    success: AgentsAcpPrepared,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ agentId }) => api.prepareAcpAgent(agentId);
    }),
  );
}

class UninstallAcpManagedBinary extends Command.Service<UninstallAcpManagedBinary>()(
  "settings/ProvidersSettings/UninstallAcpManagedBinary",
  {
    args: { agentId: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ agentId }) => api.uninstallAcpManagedBinary(agentId).pipe(Effect.asVoid);
    }),
  );
}

const Msg = ProvidersSettingsMessage;

const installResult = (instanceId: ProviderInstanceId) =>
  Command.match({
    onSuccess: (state: AgentsInstallState) =>
      Msg.CompletedInstall({ instanceId, state, error: null }),
    onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
      Msg.CompletedInstall({
        instanceId,
        state: null,
        error: SettingsAgentsApi.settingsAgentsErrorText(error),
      }),
  });

const providerDisplayName = (driver: string) =>
  PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(driver)] ?? driver;

const projectedEnvironments = new WeakMap<ServerConfig, AgentsEnvironment>();

/** The environment as the server last pushed it, else the fetched snapshot. */
const environmentOf = (queries: {
  readonly environment: AsyncResult.AsyncResult<
    AgentsEnvironment,
    SettingsAgentsApi.SettingsAgentsError
  >;
  readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
}): AgentsEnvironment | null => {
  if (!AsyncResult.isSuccess(queries.environment)) return null;
  if (!AsyncResult.isSuccess(queries.config)) return queries.environment.value;
  const config = queries.config.value;
  const cached = projectedEnvironments.get(config);
  if (cached !== undefined) return cached;
  const projected = projectAgentsEnvironment(config);
  projectedEnvironments.set(config, projected);
  return projected;
};

/**
 * The pushed provider when the page follows the server, else the fetched snapshot's, as apps/web
 * reads the fetched config before any push.
 */
const pushedProviderOf = (
  config: AsyncResult.AsyncResult<ServerConfig, unknown>,
  environment: AgentsEnvironment,
  row: AgentsProviderRow,
) =>
  (AsyncResult.isSuccess(config) ? config.value.providers : environment.serverProviders)?.find(
    (provider) => provider.instanceId === row.instanceId,
  );

const liveProviderOf = (
  config: AsyncResult.AsyncResult<ServerConfig, unknown>,
  row: AgentsProviderRow,
): ProviderVersionFacts | undefined => {
  const pushed = AsyncResult.isSuccess(config)
    ? config.value.providers.find((provider) => provider.instanceId === row.instanceId)
    : undefined;
  return pushed ?? (row.live ? factsOfProjection(row.live) : undefined);
};

const providerSettingsOf = (
  result: AsyncResult.AsyncResult<AgentsProviderSettings, SettingsAgentsApi.SettingsAgentsError>,
) => (AsyncResult.isSuccess(result) ? result.value : null);

const rowOf = (environment: AgentsEnvironment | null, instanceId: ProviderInstanceId) =>
  environment === null
    ? undefined
    : buildProviderRows(environment, instanceId).find((row) => row.instanceId === instanceId);

/** Leaves the wizard's current driver draft aside and loads `driver`'s, as apps/web keeps one per driver. */
const switchAddDriver = (model: ProvidersSettingsModel, driver: string) => {
  if (driver === model.addDriver) return {};
  const draft = model.addDrafts[driver];
  return {
    addDrafts: {
      ...model.addDrafts,
      [model.addDriver]: {
        label: model.addLabel,
        instanceId: model.addInstanceId,
        accentColor: model.addAccentColor,
        config: model.addConfig,
      },
    },
    addDriver: driver,
    addLabel: draft?.label ?? driverLabelOf(driver),
    addInstanceId: draft?.instanceId ?? null,
    addAccentColor: draft?.accentColor ?? "",
    addConfig: draft?.config ?? {},
  };
};

type CreatePlan =
  | {
      readonly kind: "blocked";
      readonly step: number;
      /** The problem is in the Details step's Advanced fold, which then opens. */
      readonly advanced?: true;
    }
  | {
      readonly kind: "create";
      readonly instanceId: ProviderInstanceId;
      readonly instance: ProviderInstanceConfig;
    };

/** The wizard's new instance, or the step whose check stops it. */
const planCreateProvider = (
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment | null,
  m: M,
): CreatePlan => {
  if (environment === null) return { kind: "blocked", step: model.addStep };
  const typed = addInstanceIdOf(model, environment);
  if (addDialogInstanceIdError(m, typed, environment) !== null) {
    return { kind: "blocked", step: 1, advanced: true };
  }
  if (acpSelectionError(model, m) !== null) return { kind: "blocked", step: 0 };
  if (acpRequiredError(model, m) !== null) return { kind: "blocked", step: 1 };
  const definition = ADDABLE_DRIVERS.find((option) => option.driverKind === model.addDriver);
  if (invalidDraftField(definition, model.addConfig) !== null) {
    return { kind: "blocked", step: 1, advanced: true };
  }
  // A picked registry agent's config is already what apps/web saves.
  const drafted =
    model.addDriver === ACP_REGISTRY_DRIVER && model.addAcpMode === null
      ? model.addConfig
      : draftConfig(definition, model.addConfig);
  const local = model.addDriver === ACP_REGISTRY_DRIVER && model.addAcpMode === "local";
  if (local && model.addVariables.some(variableBlocksSave)) {
    return { kind: "blocked", step: 1, advanced: true };
  }
  const config = local ? { ...drafted, commandArgs: model.addCommandArgs } : drafted;
  // apps/web publishes only rows with a valid name.
  const variables = local
    ? model.addVariables.flatMap((variable) =>
        isVariableName(variable.name) ? [{ ...variable, name: variable.name.trim() }] : [],
      )
    : [];
  return {
    kind: "create",
    // addDialogInstanceIdError has checked the typed or derived id.
    instanceId: ProviderInstanceId.make(typed),
    instance: newProviderInstance({
      driver: ProviderDriverKind.make(model.addDriver),
      label: model.addLabel,
      accentColor: model.addAccentColor,
      instanceIdOverride: model.addInstanceId,
      config,
      environment: variables,
    }),
  };
};

/** Typed secret config values never reach history.state; references are not secret. */
/** The new provider's name: its label, or its driver's. */
const addedName = (model: ProvidersSettingsModel) =>
  model.addLabel.trim() || model.addAcpAgent?.name || driverLabelOf(model.addDriver);

const withoutTypedSecrets = (driver: string, config: ProvidersSettingsModel["addConfig"]) => {
  const definition = ADDABLE_DRIVERS.find((option) => option.driverKind === driver);
  const secrets = new Set(
    runtimeFields(definition, config)
      .filter((field) => field.secret)
      .map((field) => field.key),
  );
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      secrets.has(key) && typeof value === "string" ? "" : value,
    ]),
  );
};

const withVariable = (
  variables: ProvidersSettingsModel["addVariables"],
  index: number,
  patch: Partial<ProvidersSettingsModel["addVariables"][number]>,
) => variables.map((variable, at) => (at === index ? { ...variable, ...patch } : variable));

const createProvider = (plan: Extract<CreatePlan, { readonly kind: "create" }>) =>
  MutateProviderInstance.make({
    mutation: { operation: "create", instanceId: plan.instanceId, instance: plan.instance },
  }).pipe(
    agentsResult((error) => Msg.CompletedCreateProvider({ instanceId: plan.instanceId, error })),
  );

const mutate = (mutation: ProviderInstanceMutation) =>
  MutateProviderInstance.make({ mutation }).pipe(
    agentsResult((error) => Msg.CompletedMutation({ error })),
  );

const upsert = (row: AgentsProviderRow, instance: ProviderInstanceConfig) =>
  mutate({ operation: "upsert", instanceId: row.instanceId, instance });

type SaveField = "name" | "usage";
const saveMarkKey = (instanceId: ProviderInstanceId, field: SaveField) => `${instanceId}:${field}`;
const SAVED_MARK_LIFETIME = "2 seconds";

/** A save whose outcome shows next to its field's title, as apps/web's useSaveFeedback. */
const trackedSave = (
  model: ProvidersSettingsModel,
  row: AgentsProviderRow,
  instance: ProviderInstanceConfig,
  field: SaveField,
) => {
  const key = saveMarkKey(row.instanceId, field);
  const attempt = (model.saveMarks[key]?.attempt ?? 0) + 1;
  return {
    saveMarks: { ...model.saveMarks, [key]: { status: "saving" as const, attempt } },
    command: MutateProviderInstance.make({
      mutation: { operation: "upsert", instanceId: row.instanceId, instance },
    }).pipe(agentsResult((error) => Msg.CompletedFieldSave({ key, attempt, error }))),
  };
};

/** apps/web's SaveMark: the save's outcome right after the title, taking no space. */
const SaveMark = (h: H, m: M, mark: SaveMarkState | undefined) => {
  const status = mark?.status ?? "idle";
  return h.span.class("relative inline-block h-5 w-0 align-top font-normal").children(
    h.span
      .attr("role", "status")
      .class("sr-only")
      .children(
        status === "saved" ? m(msg("Saved")) : status === "failed" ? m(msg("Not saved")) : null,
      ),
    h.span
      .class(
        "absolute inset-y-0 start-2 inline-flex items-center gap-1.5 whitespace-nowrap text-xs",
      )
      .children(
        status === "failed"
          ? h.span
              .attr("aria-hidden", "true")
              .class("text-destructive")
              .children(m(msg("Not saved")))
          : status === "saving"
            ? // Most saves finish before this appears.
              h.span
                .attr("aria-hidden", "true")
                .class("text-muted-foreground transition-opacity delay-400 starting:opacity-0")
                .children(m(msg("Saving…")))
            : h.span
                .attr("aria-hidden", "true")
                .class(
                  "inline-flex items-center gap-1 text-muted-foreground transition-opacity duration-200",
                  status === "saved" ? "" : "invisible opacity-0 transition-[opacity,visibility]",
                )
                .children(LucideIcon(h, Check, { size: 12 }), m(msg("Saved"))),
      ),
  );
};

const saveSettings = (patch: Parameters<typeof SaveServerSettings.make>[0]["patch"]) =>
  SaveServerSettings.make({ patch }).pipe(
    agentsResult((error) => Msg.CompletedSaveSettings({ error })),
  );

/** An auth step's answer: its state, and the error it left, if any. */
const completedAuth = (
  instanceId: ProviderInstanceId,
  state: AgentsAuthState | null,
  error: string | null,
) => ({
  authPending: null,
  error,
  auth: (auth: ProvidersSettingsModel["auth"]) =>
    state === null ? auth : { ...auth, [instanceId]: state },
  authWatching: (watching: ProviderInstanceId | null) =>
    state !== null && AUTH_ACTIVE.has(state.phase)
      ? instanceId
      : watching === instanceId
        ? null
        : watching,
  credentialValues: (values: ProvidersSettingsModel["credentialValues"]) =>
    state !== null && state.interactionType !== "credentials"
      ? { ...values, [instanceId]: {} }
      : values,
});

const runAuth = (
  action: "read" | "start" | "accept" | "cancel" | "logout",
  instanceId: ProviderInstanceId,
  state: AgentsAuthState | undefined,
) =>
  RunProviderAuth.make({
    action,
    instanceId,
    flowId: state?.flowId ?? null,
    interactionId: state?.consentInteractionId ?? null,
  }).pipe(
    Command.match({
      onSuccess: (next) => Msg.CompletedProviderAuth({ instanceId, state: next, error: null }),
      onFailure: (error) =>
        Msg.CompletedProviderAuth({
          instanceId,
          state: null,
          error: SettingsAgentsApi.settingsAgentsErrorText(error),
        }),
    }),
  );

const authStep = (
  step: typeof ProviderAuthStep.Type,
  instanceId: ProviderInstanceId,
  state: AgentsAuthState | undefined,
  extra: {
    readonly methodId?: string | null;
    readonly text?: string;
    readonly values?: Record<string, string>;
  } = {},
) =>
  RunProviderAuthStep.make({
    step,
    instanceId,
    flowId: state?.flowId ?? null,
    interactionId: state?.interactionId ?? null,
    methodId: extra.methodId ?? null,
    text: Redacted.make(extra.text ?? ""),
    values: EffectRecord.map(extra.values ?? {}, (value) => Redacted.make(value)),
  }).pipe(
    Command.match({
      onSuccess: (next) => Msg.CompletedProviderAuth({ instanceId, state: next, error: null }),
      onFailure: (error) =>
        Msg.CompletedProviderAuth({
          instanceId,
          state: null,
          error: SettingsAgentsApi.settingsAgentsErrorText(error),
        }),
    }),
  );

const AUTH_ACTIVE = new Set(["starting", "waiting", "verifying"]);
const INSTALL_RUNNING = new Set(["downloading", "extracting", "verifying"]);

/** Writes a secret value or reference into the config key, env field or generic variable. */
function withSecretValue(
  row: AgentsProviderRow,
  target: "config" | "environment",
  key: string,
  value: string | SecretReference,
): ProviderInstanceConfig {
  if (target === "config") return withConfigValue(row.instance, key, value);
  if (key.startsWith("variable:")) {
    const name = key.slice("variable:".length);
    return withGenericVariables(
      row,
      genericVariables(row).map((variable): AgentsVariable =>
        variable.name === name ? { name, value, sensitive: true } : variable,
      ),
    );
  }
  const sensitive = row.definition?.signInKey?.name === key ? true : undefined;
  return withEnvironmentField(row.instance, { name: key, sensitive }, value);
}

const DOT_CLASS = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-muted-foreground/50",
} as const;

/** apps/web's switch for a picked project: that project's choice over the device setting. */
interface ProjectOverride {
  readonly overridden: boolean;
  readonly mixed: boolean;
  readonly effectiveEnabled: boolean;
  readonly disabled: boolean;
  /** Why this environment cannot take a choice for the project. */
  readonly denial: string | undefined;
}

/** apps/web's resolveProviderInstanceEnablement, or undefined outside a project scope. */
const projectOverrideOf = (
  m: M,
  row: AgentsProviderRow,
  settings: AgentsProviderSettings | null,
  members: ReadonlyArray<ProjectId>,
): ProjectOverride | undefined => {
  if (settings === null || members.length === 0) return undefined;
  const enablement = resolveProviderInstanceEnablement(
    settings.settings,
    {
      instanceId: row.instanceId,
      driver: ProviderDriverKind.make(row.driver),
      explicitInstance: row.instance,
      isDefault: row.isDefault,
    },
    members,
    settings.projectProviderOverrides,
  );
  const denied = enablement.projectDenial !== undefined;
  return {
    overridden: enablement.overridden,
    mixed: enablement.mixed,
    effectiveEnabled: enablement.enabled,
    disabled:
      denied ||
      !canWriteProviderOverride(
        { authenticated: true, scopes: settings.scopes },
        settings.settings,
        members,
        row.instanceId,
      ),
    denial: denied
      ? m(msg("This environment does not support this setting. Update T3 Code on it."))
      : undefined,
  };
};

/** apps/web's providerInstanceView: what the list and the open provider both say about it. */
const providerView = (
  m: M,
  row: AgentsProviderRow,
  pushed: ServerProvider | undefined,
  dispatching: boolean,
  projectOverride: ProjectOverride | undefined,
) => {
  const switchedOn = projectOverride?.effectiveEnabled ?? row.enabled;
  // On in some of a project's checkouts still runs there, so its status shows.
  const enabled = switchedOn || projectOverride?.mixed === true;
  return {
    switchedOn,
    enabled,
    tone: providerStatusTone(pushed, enabled),
    summary: getProviderInstanceSummary(pushed, enabled, m),
    versionLabel: installedProviderVersion(pushed),
    version: providerVersionState(pushed, { enabled, dispatching }, m),
    hasCompatibilityWarning: enabled && hasProviderCompatibilityWarning(pushed),
  };
};

const RowIcon = (h: H, row: AgentsProviderRow) =>
  h.span
    .class("relative inline-flex size-5 shrink-0 items-center justify-center")
    .children(
      ProviderIcon(h, { driver: row.driver, displayName: row.displayName, size: 16 }),
      row.instance.accentColor
        ? h.span
            .attr("aria-hidden", "true")
            .attr("style", `background:${row.instance.accentColor}`)
            .class("absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card")
        : null,
    );

const PROVIDER_LIST_CLASS =
  "overflow-hidden @min-[48rem]/providers:grid @min-[48rem]/providers:h-[min(48rem,calc(100dvh-16.5rem))] @min-[48rem]/providers:min-h-[28rem] @min-[48rem]/providers:grid-cols-[15rem_minmax(0,1fr)]";
const PROVIDER_RAIL_CLASS =
  "min-h-0 border-b border-border/60 @min-[48rem]/providers:border-r @min-[48rem]/providers:border-b-0";
const SKELETON_ROWS = [0, 1, 2] as const;

/** The page's frame with rows standing in for the providers until the environment answers. */
const ProvidersSkeleton = (h: H, m: M) =>
  Settings.Section(h, {
    id: "providers",
    title: m(msg("Providers")),
    headerAction: Skeleton(h, { shape: "pill" }).class("h-3 w-24"),
    children: [
      h.div
        .attr("role", "status")
        .attr("aria-label", m(msg("Loading provider settings")))
        .class(PROVIDER_LIST_CLASS)
        .children(
          h.div.class(PROVIDER_RAIL_CLASS).children(
            h.div.class("flex gap-0.5 p-1.5 @min-[48rem]/providers:flex-col").children(
              SKELETON_ROWS.map((row) =>
                h.div
                  .key(String(row))
                  .class("flex w-56 items-center gap-2 px-2 py-1.5 @min-[48rem]/providers:w-full")
                  .children(
                    Skeleton(h).class("size-5 shrink-0"),
                    h.div
                      .class("min-w-0 flex-1 space-y-1.5")
                      .children(
                        Skeleton(h, { shape: "pill" }).class("h-3.5 w-24"),
                        Skeleton(h, { shape: "pill" }).class("h-3 w-16"),
                      ),
                  ),
              ),
            ),
          ),
          h.div
            .class("hidden space-y-4 p-4 @min-[48rem]/providers:block")
            .children(
              Skeleton(h, { shape: "pill" }).class("h-4 w-32"),
              Skeleton(h, { shape: "card" }).class("h-40"),
              Skeleton(h, { shape: "card" }).class("h-24"),
            ),
        ),
    ],
  });

/** apps/web's ProviderInstanceRow: a provider beside the open one, its version and its status. */
const ListRow = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  selected: boolean,
  dispatching: boolean,
  pushed: ServerProvider | undefined,
  projectOverride: ProjectOverride | undefined,
) => {
  const { enabled, tone, summary, versionLabel, version, hasCompatibilityWarning } = providerView(
    m,
    row,
    pushed,
    dispatching,
    projectOverride,
  );
  // Next to a green dot, the plan alone says it is signed in.
  const plan = version.progress === null ? summary.account : undefined;
  const versionNotice = version.problem ?? version.advisory?.title;
  return h.button
    .key(row.instanceId)
    .attr("type", "button")
    .attr("aria-current", selected ? "true" : undefined)
    .class(
      "flex w-56 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[48rem]/providers:w-full",
      selected
        ? "bg-foreground/[0.08] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
        : "hover:bg-foreground/[0.04]",
    )
    .on("click", Msg.PressedProvider({ instanceId: row.instanceId }))
    .children(
      h.span
        .class("flex w-8 shrink-0 justify-center", enabled ? "" : "opacity-50")
        .children(RowIcon(h, row)),
      h.span.class("min-w-0 flex-1").children(
        h.span.class("flex items-baseline gap-2").children(
          h.span
            .attr("dir", "auto")
            .class(
              "min-w-0 truncate text-sm font-medium",
              enabled ? "text-foreground" : "text-muted-foreground",
            )
            .children(row.displayName),
          versionLabel
            ? h.span
                .class("max-w-24 shrink-0 truncate text-xs text-muted-foreground tabular-nums")
                .children(versionLabel)
            : null,
          versionNotice
            ? [
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "inline-flex shrink-0 self-center",
                    version.problem !== null || hasCompatibilityWarning
                      ? "text-warning"
                      : "text-muted-foreground",
                  )
                  .children(
                    LucideIcon(
                      h,
                      version.problem === null && version.advisory?.checkFailed
                        ? Info
                        : CircleArrowUp,
                      { size: 14 },
                    ),
                  ),
                h.span.class("sr-only").children(versionNotice),
              ]
            : null,
        ),
        h.span
          .class("flex items-center gap-1.5 text-xs text-muted-foreground")
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class("size-1.5 shrink-0 rounded-full", DOT_CLASS[tone]),
            plan
              ? [
                  h.span.attr("aria-hidden", "true").class("min-w-0 truncate").children(plan),
                  h.span.class("sr-only").children(summary.headline),
                ]
              : h.span.class("min-w-0 truncate").children(version.progress ?? summary.headline),
          ),
      ),
    );
};

/** apps/web's ProviderUpdatesAction: every one-click provider update on every machine. */
const UpdateAllButton = (
  h: H,
  m: M,
  result: AsyncResult.AsyncResult<ReadonlyArray<ProviderUpdateMachine>, unknown>,
  updatingAll: boolean,
) => {
  const machines = AsyncResult.isSuccess(result) ? result.value : [];
  if (machines.length === 0 && !updatingAll) return null;
  return Tooltip.Trigger(h, {
    key: "update-all-providers-tip",
    label: h.span.children(
      machines.map((machine) =>
        h.div.key(machine.environmentId).children(updatableMachineLine(machine)),
      ),
    ),
    render: (trigger) =>
      Button(h, {
        variant: "ghost-muted",
        size: "xs",
        element: trigger(h.button),
        disabled: updatingAll,
        onPress: Msg.PressedUpdateAll(),
      }).children(updatingAll ? m(msg("Updating…")) : m(msg("Update all"))),
  });
};

/** apps/web's ProviderLastChecked: "Checked 2m ago", or "Checking…" while a refresh runs. */
const LastChecked = (h: H, m: M, checkedAt: string | null, nowMs: number, refreshing: boolean) => {
  const relative = checkedAt === null ? null : formatRelativeTime(checkedAt, nowMs, m);
  if (!refreshing && relative === null) return null;
  return h.span
    .attr("aria-live", "polite")
    .class("hidden truncate text-xs text-muted-foreground sm:inline")
    .children(
      refreshing || relative === null
        ? m(msg("Checking…"))
        : relative.suffix === null
          ? m(msg`Checked ${{ time: relative.value }}`)
          : h.span.class("tabular-nums").children(
              m(
                msg({
                  context: "the time is an elapsed time such as 5m",
                })`Checked ${{ time: relative.value }} ago`,
              ),
            ),
    );
};

/** apps/web's AcpSessionManagementSection renders nothing an agent can't do. */
// The fetched projection lacks these capabilities, so without a pushed provider it shows.
const showsAcpSessions = (
  live: ProviderVersionFacts &
    Partial<Pick<ServerProvider, "nativeSessions" | "auth" | "setup" | "configurableProviders">>,
) =>
  live.auth === undefined ||
  live.nativeSessions?.canList === true ||
  (live.auth.canLogout === true && live.setup?.canAuthenticate !== true) ||
  live.configurableProviders === true;

/** apps/web's inline ProviderAccentColorPicker: a plus that becomes a swatch once set. */
const AccentColorPicker = (h: H, row: AgentsProviderRow) =>
  AccentColorPopover(h, {
    key: `accent-color:${row.instanceId}`,
    props: {
      displayName: row.displayName,
      value: row.instance.accentColor ?? "",
      id: `provider-accent-${row.instanceId}`,
    },
    onEmit: ({ value }) =>
      value === ""
        ? Msg.PressedClearAccentColor({ instanceId: row.instanceId })
        : Msg.ChangedAccentColor({ instanceId: row.instanceId, value }),
  });

const readsUsage = (driver: string) =>
  Object.values(PROVIDER_PRESENTATION).some((presentation) => presentation.driver === driver);

/** apps/web's ManualCommand: a command to run by hand, with its copy button. */
const ManualCommand = (
  h: H,
  m: M,
  options: { readonly command: string; readonly provider: string; readonly installs: boolean },
) =>
  h.div
    .class(
      "flex w-fit max-w-full min-w-0 items-center gap-1 rounded-md border border-border/70 bg-background/60 py-0.5 pr-0.5 pl-2",
    )
    .children(
      h.code
        .attr("dir", "ltr")
        .class("min-w-0 truncate font-mono text-xs text-foreground")
        .children(options.command),
      Tooltip.Trigger(h, {
        key: `copy-command-${options.provider}-${options.installs}`,
        label: m(msg("Copy command")),
        render: (trigger) =>
          Button(h, {
            variant: "ghost-muted",
            size: "icon-xs",
            element: trigger(h.button),
            onPress: Msg.PressedCopyUpdateCommand({
              provider: options.provider,
              command: options.command,
              installs: options.installs,
            }),
          })
            .attr(
              "aria-label",
              options.installs ? m(msg("Copy install command")) : m(msg("Copy update command")),
            )
            .children(LucideIcon(h, Copy, { size: 12 })),
      }),
    );

type ProgramAction = "reinstall" | "remove-runtime";

/**
 * apps/web's useProviderProgramActions: what can be done to a program that already works, for
 * the provider's own menu. Managed Codex installs with its sign-in, and the others only where the
 * server offers it.
 */
const programActionsOf = (
  m: M,
  row: AgentsProviderRow,
  pushed: ServerProvider | undefined,
  model: ProvidersSettingsModel,
  enabled: boolean,
  headerOffersUpdate: boolean,
): ReadonlyArray<{
  readonly value: ProgramAction;
  readonly label: string;
  readonly disabled: boolean;
}> => {
  const state = model.install[row.instanceId];
  if (
    pushed?.setup === undefined ||
    state === undefined ||
    (row.driver === "codex" && configValue(row.instance.config, "setupMode") === "managed") ||
    (row.driver !== "antigravity" && pushed.setup.canInstall !== true)
  ) {
    return [];
  }
  const binaryPath = configValue(row.instance.config, "binaryPath");
  const runtime = providerRuntimeState(
    pushed,
    {
      driver: pushed.driver,
      phase: state.phase,
      operationId: state.operationId,
      downloadedBytes: state.downloadedBytes,
      totalBytes: state.totalBytes,
      version: state.version ?? null,
      installedVersion: state.installedVersion,
      canRemove: state.canRemove === true,
      message: state.message,
    },
    {
      name: row.driverLabel,
      enabled,
      customBinary: typeof binaryPath === "string" && binaryPath.trim() !== "",
      managedRuntime: row.driver === "antigravity",
    },
    new Intl.NumberFormat(localeOf(m), { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    m,
  );
  const offer =
    runtime.install !== null &&
    (enabled || runtime.installed) &&
    !(runtime.install.isUpdate && headerOffersUpdate)
      ? runtime.install
      : null;
  const auth = model.auth[row.instanceId];
  const disabled =
    model.removingRuntime === row.instanceId ||
    model.installWatching === row.instanceId ||
    (auth !== undefined && AUTH_ACTIVE.has(auth.phase));
  return [
    ...(offer !== null && runtime.installed && !offer.isUpdate && !runtime.failed
      ? [{ value: "reinstall" as const, label: offer.label, disabled }]
      : []),
    ...(runtime.canRemove
      ? [
          {
            value: "remove-runtime" as const,
            label: m(msg("Remove downloaded runtime")),
            disabled,
          },
        ]
      : []),
  ];
};

/** apps/web's ProviderInstanceDetail header: the name, how it is doing, its menu and switch. */
const DetailHeader = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  view: ReturnType<typeof providerView>,
  options: {
    readonly showEmail: boolean;
    readonly switchDisabled: boolean;
    readonly menuOpen: boolean;
    readonly projectOverride: ProjectOverride | undefined;
    readonly inheritanceOpen: boolean;
    readonly programActions: ReturnType<typeof programActionsOf>;
  },
) => {
  const override = options.projectOverride;
  const programActions = options.programActions;
  const email = row.live?.authEmail?.trim();
  const removal = row.isDefault ? (row.isDirty ? "reset" : null) : "remove";
  return h.header.class("flex items-center gap-3 px-3 sm:px-4").children(
    RowIcon(h, row),
    h.div.class("min-w-0 flex-1").children(
      h.div
        .class("flex min-w-0 items-center gap-2")
        .children(
          h.h2
            .attr("dir", "auto")
            .class("truncate text-base font-semibold text-foreground")
            .children(row.displayName),
          row.definition?.badgeLabel
            ? Badge(h, { variant: "warning", size: "sm" })
                .class("shrink-0")
                .children(row.definition.badgeLabel)
            : null,
        ),
      h.div
        .attr("aria-live", "polite")
        .class("text-xs text-muted-foreground")
        .children(
          h.span.children(view.version.progress ?? view.summary.headline),
          options.showEmail && email && row.enabled && row.live?.authStatus === "authenticated"
            ? [h.span.attr("aria-hidden", "true").children(" · "), h.span.children(email)]
            : null,
          view.versionLabel
            ? [
                h.span.attr("aria-hidden", "true").children(" · "),
                h.span.class("tabular-nums").children(view.versionLabel),
              ]
            : null,
        ),
    ),
    h.div.class("flex shrink-0 items-center gap-2").children(
      removal === null && programActions.length === 0
        ? null
        : Menu.Root(h, {
            key: `provider-actions-${row.instanceId}`,
            props: {
              open: options.menuOpen,
              items: [
                ...programActions,
                ...(removal === null
                  ? []
                  : [
                      {
                        value: removal,
                        label:
                          removal === "remove"
                            ? m(msg("Remove provider"))
                            : m(msg("Reset to defaults")),
                      },
                    ]),
              ],
              side: "bottom",
              align: "end",
            },
            onEmit: Menu.events(h, {
              onOpen: () => Msg.ToggledActionsMenu({ instanceId: row.instanceId }),
              onClose: () => Msg.ToggledActionsMenu({ instanceId: null }),
              onPick: (value) =>
                value === "reinstall"
                  ? Msg.PressedInstall({ instanceId: row.instanceId })
                  : value === "remove-runtime"
                    ? Msg.PressedRemoveRuntime({ instanceId: row.instanceId })
                    : value === "remove"
                      ? Msg.PressedDelete({ instanceId: row.instanceId })
                      : value === "reset"
                        ? Msg.PressedReset({ instanceId: row.instanceId })
                        : undefined,
            }),
            view: (menu) =>
              h.div.class("contents").children(
                Tooltip.Trigger(h, {
                  key: `provider-actions-tip-${row.instanceId}`,
                  label: m(msg("More actions")),
                  render: (trigger) =>
                    Button(h, {
                      variant: "ghost-muted",
                      size: "icon-sm",
                      element: menu.trigger({ element: trigger(h.button) }),
                    })
                      .attr("aria-label", m(msg`More actions for ${{ name: row.displayName }}`))
                      .children(LucideIcon(h, EllipsisVertical)),
                }),
                Menu.Popup(h, menu).children(
                  programActions.map((action) =>
                    Menu.Item(h, menu, {
                      value: action.value,
                      variant: action.value === "remove-runtime" ? "destructive" : "default",
                    })
                      .key(action.value)
                      .children(action.label),
                  ),
                  programActions.length > 0 && removal !== null ? Menu.Separator(h, menu) : null,
                  removal === null
                    ? null
                    : Menu.Item(h, menu, { value: removal, variant: "destructive" })
                        .key(removal)
                        .children(
                          removal === "remove"
                            ? m(msg("Remove provider"))
                            : m(msg("Reset to defaults")),
                        ),
                ),
              ),
          }),
      h.span.class("flex shrink-0 items-center gap-1").children(
        override?.overridden
          ? h.span.class("flex items-center").children(
              OverrideInheritance(h, m, override, row.enabled, options.inheritanceOpen),
              Settings.ResetButton(h, {
                label: m(msg`Reset ${{ provider: row.displayName }} enablement to default`),
                tooltip: m(msg("Reset to the device setting")),
                resolve: m,
                onPress: Msg.ChangedProjectOverride({ instanceId: row.instanceId, enabled: null }),
              }).attr("disabled", override.disabled ? "" : undefined),
            )
          : null,
        EnableSwitch(h, m, row, view, options.switchDisabled, override),
      ),
    ),
  );
};

/** apps/web's ProviderEnableControl: on or off, for the picked project when there is one. */
const EnableSwitch = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  view: ReturnType<typeof providerView>,
  // The policy refuses switching it on; switching it off stays the user's call.
  policyRefusesOn: boolean,
  override: ProjectOverride | undefined,
) => {
  const mixed = override?.mixed === true;
  const denial = override?.denial;
  const options = {
    checked: view.switchedOn,
    mixed,
    label: m(msg`Enable ${{ provider: row.displayName }}`),
    disabled: override
      ? override.disabled || (!view.switchedOn && !mixed && policyRefusesOn)
      : policyRefusesOn,
    focusableWhenDisabled: denial !== undefined,
    onToggle: override
      ? Msg.ChangedProjectOverride({ instanceId: row.instanceId, enabled: !view.switchedOn })
      : Msg.ToggledProviderEnabled({ instanceId: row.instanceId, enabled: !row.enabled }),
  };
  return denial === undefined
    ? Switch(h, options)
    : Tooltip.Trigger(h, {
        key: `provider-enable-tip-${row.instanceId}`,
        label: denial,
        render: (trigger) => Switch(h, { ...options, element: trigger(h.button) }),
      });
};

/** apps/web's ProjectOverrideInheritance: the project's value over the device's. */
const OverrideInheritance = (
  h: H,
  m: M,
  override: ProjectOverride,
  deviceEnabled: boolean,
  open: boolean,
) => {
  const state = (enabled: boolean | null) =>
    enabled === null
      ? m(msg({ context: "values differ across targets" })`Mixed`)
      : enabled
        ? m(msg({ context: "setting state" })`On`)
        : m(msg({ context: "setting state" })`Off`);
  const layers = [
    {
      key: "project",
      label: m(msg({ context: "settings layer" })`Project`),
      value: state(override.mixed ? null : override.effectiveEnabled),
      effective: true,
    },
    {
      key: "device",
      label: m(msg({ context: "settings layer" })`Device`),
      value: state(deviceEnabled),
      effective: false,
    },
  ];
  return Popover.Root(h, {
    key: "provider-override-inheritance",
    props: { open, side: "bottom", align: "end" },
    onEmit: Popover.events(h, {
      onOpen: () => Msg.ToggledOverrideInheritance({ open: true }),
      onClose: () => Msg.ToggledOverrideInheritance({ open: false }),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        Button(h, {
          size: "icon-micro",
          variant: "ghost-muted",
          element: popover.trigger({ element: h.button }),
        })
          .attr(
            "aria-label",
            m(msg("Overridden for this project. Show where this value comes from")),
          )
          .attr("title", m(msg("Overridden for this project")))
          .children(LucideIcon(h, Layers, { size: 12 }).attr("class", "size-3 text-primary")),
        Popover.Content(h, popover, {
          padding: "none",
          popupClass: "w-80",
          children: [
            h.ol
              .attr("role", "list")
              .class("px-3 py-2.5 text-sm")
              .children(
                layers.map((layer) =>
                  h.li
                    .key(layer.key)
                    .class(
                      "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                      layer.effective ? "bg-foreground/[0.06]" : "",
                    )
                    .children(
                      h.span
                        .class(
                          "min-w-0 truncate",
                          layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                        )
                        .children(layer.label),
                      h.span
                        .class(
                          "flex items-center gap-1.5",
                          layer.effective ? "text-foreground" : "text-muted-foreground",
                        )
                        .children(
                          layer.value,
                          layer.effective
                            ? LucideIcon(h, Check, { size: 14 }).attr(
                                "class",
                                "size-3.5 shrink-0 text-primary",
                              )
                            : h.span.attr("aria-hidden", "true").class("size-3.5 shrink-0"),
                        ),
                    ),
                ),
              ),
          ],
        }),
      ),
  });
};

/** apps/web's detail alerts: a problem the account rows don't fix, the version's advice, a restart. */
const DetailAlerts = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  view: ReturnType<typeof providerView>,
  pushed: ServerProvider | undefined,
) => {
  const { tone, summary, version } = view;
  const { advisory, isReinstall, isUpdating, progress, problem, restartNotice, run } = version;
  const strongAdvisory = view.hasCompatibilityWarning || isReinstall;
  // The account rows below offer the install or the sign-in.
  const fixedByAccountRow =
    pushed !== undefined &&
    (pushed.installed
      ? pushed.auth.status === "unauthenticated" && canManageProviderAccount(pushed)
      : pushed.setup?.canInstall === true);
  const showsProblem =
    (tone === "warning" || tone === "danger") && !fixedByAccountRow && !isReinstall && !progress;
  const missing = showsProblem ? missingProviderProgram(pushed, row.instance.config, m) : null;
  const problemDetail = missing?.detail ?? summary.detail;
  const alerts = [
    showsProblem
      ? Alert(h, { variant: tone === "danger" ? "error" : "warning", size: "lg" }).children(
          AlertLayout(h, {
            icon: LucideIcon(h, TriangleAlert),
            alignment: "first-line",
            content: [
              AlertTitle(h)
                .class("text-foreground [overflow-wrap:anywhere]")
                .children(missing?.title ?? summary.headline),
              problemDetail
                ? AlertDescription(h).children(
                    h.p
                      .class("text-muted-foreground [overflow-wrap:anywhere]")
                      .children(problemDetail),
                    missing?.installCommand
                      ? ManualCommand(h, m, {
                          command: missing.installCommand,
                          provider: row.displayName,
                          installs: true,
                        })
                      : null,
                  )
                : null,
            ],
          }),
        )
      : null,
    advisory
      ? Alert(h, { variant: strongAdvisory ? "warning" : "info", size: "lg" })
          .attr("role", "status")
          .children(
            AlertLayout(h, {
              icon: LucideIcon(
                h,
                strongAdvisory ? TriangleAlert : advisory.checkFailed ? Info : CircleArrowUp,
              ),
              content: [
                AlertTitle(h).children(advisory.title),
                AlertDescription(h).children(
                  advisory.detail
                    ? h.p.class("[overflow-wrap:anywhere]").children(advisory.detail)
                    : null,
                  isReinstall && summary.detail
                    ? h.p.class("text-xs [overflow-wrap:anywhere]").children(summary.detail)
                    : null,
                  problem
                    ? h.p.class("text-warning [overflow-wrap:anywhere]").children(problem)
                    : null,
                  // Shown where T3 Code can't run it, or its own try did not work.
                  advisory.updateCommand && (run === null || problem)
                    ? ManualCommand(h, m, {
                        command: advisory.updateCommand,
                        provider: row.displayName,
                        installs: false,
                      })
                    : null,
                ),
              ],
              ...(run === null
                ? {}
                : {
                    action: Button(h, {
                      variant: "outline",
                      size: "xs",
                      disabled: isUpdating,
                      onPress: Msg.PressedUpdate({
                        instanceId: row.instanceId,
                        driver: row.driver,
                        targetVersion: run.targetVersion ?? null,
                      }),
                    })
                      .attr("aria-busy", isUpdating ? "true" : "false")
                      .children(
                        isUpdating ? Spinner(h, { resolve: m }) : LucideIcon(h, Download),
                        isUpdating ? m(msg("Updating")) : run.label,
                      ),
                  }),
            }),
          )
      : null,
    restartNotice
      ? Alert(h, { variant: "info", size: "lg" })
          .attr("role", "status")
          .children(
            AlertLayout(h, {
              icon: LucideIcon(h, Info),
              content: [
                AlertDescription(h).children(
                  h.p.class("[overflow-wrap:anywhere]").children(restartNotice),
                ),
              ],
            }),
          )
      : null,
  ].filter((alert) => alert !== null);
  return alerts.length === 0 ? null : h.div.class("space-y-3 px-3 sm:px-4").children(alerts);
};

const Editor = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  environment: AgentsEnvironment,
  settings: AgentsProviderSettings | null,
  model: ProvidersSettingsModel,
  projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>,
  live: ProviderVersionFacts | undefined,
  pushed: ServerProvider | undefined,
  projectOverride: ProjectOverride | undefined,
  /** apps/web's useSignInPlace: the environment, named while the page can reach several. */
  signInPlace: string | null,
) => {
  const pushedModels = pushed?.models;
  const dispatching = model.updating.includes(row.instanceId);
  const view = providerView(m, row, pushed, dispatching, projectOverride);
  const removal = model.removal?.instanceId === row.instanceId ? model.removal : null;
  // apps/web's providerInstanceRemovalPrompt: the question, then what it removes.
  const removalPrompt =
    removal === null
      ? null
      : providerInstanceRemovalPrompt(
          {
            instanceId: row.instanceId,
            explicitInstance: row.instance,
            driver: ProviderDriverKind.make(row.driver),
            isDefault: removal.kind !== "delete",
          },
          m,
        );
  const policy = settings?.managedPolicy ?? null;
  const locks = managedLocks(policy, row.driver, m);
  const codexManaged =
    row.driver === "codex" && configValue(row.instance.config, "setupMode") === "managed";
  // apps/web's useCodexCliSwitch: a ChatGPT connection offers the Codex CLI, and a switched one the way back.
  const switchInput = {
    instanceId: row.instanceId,
    instance: row.instance,
    provider: pushed,
    policy: policy ?? undefined,
  };
  const cliOffer = codexCliSwitch(switchInput);
  const switchBackRow =
    chatGptSwitchBack(switchInput) === null
      ? null
      : Settings.Row(h, {
          title: m(CHATGPT_SWITCH_BACK.title),
          description: m(CHATGPT_SWITCH_BACK.reason),
          control: Button(h, {
            size: "sm",
            variant: "ghost",
            onPress: Msg.PressedCodexCliSwitch({ instanceId: row.instanceId, to: "chatgpt" }),
          }).children(m(CHATGPT_SWITCH_BACK.action)),
        });
  const cliNotice =
    cliOffer === null
      ? null
      : h.div.class("px-3 sm:px-4").children(
          Alert(h, { variant: "warning" })
            .attr("role", "note")
            .children(
              AlertLayout(h, {
                icon: LucideIcon(h, TriangleAlert),
                content: [
                  AlertTitle(h).class("text-foreground").children(m(CODEX_CLI_SWITCH.title)),
                  AlertDescription(h).children(
                    h.p.class("text-muted-foreground").children(m(CODEX_CLI_SWITCH.body)),
                    cliOffer.kind === "updateServer"
                      ? h.p
                          .class("text-muted-foreground")
                          .children(m(CODEX_CLI_SWITCH.updateServer))
                      : null,
                  ),
                ],
                ...(cliOffer.kind === "ready"
                  ? {
                      action: Button(h, {
                        size: "xs",
                        onPress: Msg.PressedCodexCliSwitch({
                          instanceId: row.instanceId,
                          to: "cli",
                        }),
                      }).children(m(CODEX_CLI_SWITCH.action)),
                    }
                  : {}),
              }),
            ),
        );
  // apps/web's account slot: Antigravity and managed Codex get their own setup, others sign in.
  const accountRows = [
    // apps/web's CodexSetupSection owns a managed Codex instance's runtime and ChatGPT sign-in.
    codexManaged
      ? CodexSetup(h, {
          key: `codex-setup:${environment.environmentId}:${row.instanceId}`,
          props: {
            environmentId: environment.environmentId,
            instanceId: row.instanceId,
            provider: codexProviderFacts(row),
            enabled: row.enabled,
            readOnly: false,
            autoStart: false,
            headerOffersUpdate: view.version.run !== null,
            signInPlace,
          },
        })
      : null,
    // apps/web's ProviderSetupSection: Antigravity, and any agent the server can install itself.
    ...(row.driver === "antigravity" || (!codexManaged && row.live?.canInstall === true)
      ? [MachineRow(h, m, row, environment.environmentLabel, true), InstallRow(h, m, row, model)]
      : []),
    !codexManaged &&
    row.live &&
    (row.live.canAuthenticate || (row.driver === "acpRegistry" && row.live.installed))
      ? AccountRow(h, m, row, model, environment.environmentLabel, signInPlace)
      : null,
    ...EnvironmentFields(h, m, row, environment, model, locks),
  ].filter((entry) => entry !== null);
  const usageRow = readsUsage(row.driver)
    ? Settings.Row(h, {
        title: h.span.children(
          m(msg("Show in Usage")),
          SaveMark(h, m, model.saveMarks[saveMarkKey(row.instanceId, "usage")]),
        ),
        description: usageAccessReadsText(row.driver, m),
        control: Switch(h, {
          checked: row.instance.usageAccess === "allowed",
          label: m(msg`Show ${{ provider: row.displayName }} in Usage`),
          onCheckedChange: (allowed) =>
            Msg.ToggledUsageAccess({ instanceId: row.instanceId, allowed }),
        }),
      })
    : null;
  const fields = runtimeFields(row.definition, row.instance.config, m);
  const launchRows =
    row.definition === undefined
      ? [
          Settings.Row(h, {
            title: m(msg("Not supported")),
            description: m(
              msg`This provider uses ${{ driver: row.driver }}, which this version of T3 Code doesn't include. Its settings are kept.`,
            ),
          }),
        ]
      : codexManaged
        ? []
        : fields.length > 0 || showsCommandArguments(row.definition, row.instance.config)
          ? RuntimeFields(h, m, row, environment, model, locks)
          : [];
  return h.div.class("space-y-6 py-4").children(
    DetailHeader(h, m, row, view, {
      showEmail: accountRows.length === 0,
      switchDisabled: !row.enabled && !driverAllowed(policy, row.driver),
      menuOpen: model.actionsOpen === row.instanceId,
      projectOverride,
      inheritanceOpen: model.overrideInheritanceOpen,
      programActions: programActionsOf(
        m,
        row,
        pushed,
        model,
        view.enabled,
        view.version.run !== null,
      ),
    }),
    projectOverride
      ? h.div.class("space-y-3 px-3 sm:px-4").children(
          h.p
            .class("text-xs text-muted-foreground")
            .children(
              m(
                msg(
                  "Turning it on or off applies to this project. Everything below applies to the whole environment.",
                ),
              ),
            ),
          accountRows.length > 0 && !row.enabled
            ? Alert(h, { variant: "info" })
                .attr("role", "note")
                .children(
                  AlertLayout(h, {
                    icon: LucideIcon(h, Info),
                    content: [
                      AlertDescription(h).children(
                        m(
                          msg`${{ provider: row.displayName }} is off for this environment. Turn it on there to install it or sign in.`,
                        ),
                      ),
                    ],
                    action: Button(h, {
                      size: "xs",
                      variant: "outline",
                      disabled: !driverAllowed(policy, row.driver),
                      onPress: Msg.ToggledProviderEnabled({
                        instanceId: row.instanceId,
                        enabled: true,
                      }),
                    }).children(m(msg({ context: "verb, enables a provider" })`Turn on`)),
                  }),
                )
            : null,
        )
      : null,
    removal
      ? h.div.class("px-3 sm:px-4").children(
          Alert(h, { variant: "error", size: "sm" })
            .attr("role", "alertdialog")
            .attr("aria-label", m(msg("Confirm removal")))
            .class("flex flex-wrap items-center justify-between gap-2")
            .children(
              h.span
                .class("flex min-w-0 flex-col gap-0.5")
                .children(
                  h.span.class("text-foreground").children(removalPrompt?.question ?? ""),
                  h.span.class("text-muted-foreground").children(removalPrompt?.consequence ?? ""),
                ),
              h.span.class("flex gap-2").children(
                Button(h, {
                  variant: "ghost-muted",
                  size: "compact",
                  onPress: Msg.PressedCancelRemoval(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  variant: "destructive-outline",
                  size: "compact",
                  onPress: Msg.PressedConfirmRemoval(),
                }).children(removal.kind === "delete" ? m(msg("Remove")) : m(msg("Reset"))),
              ),
            ),
        )
      : null,
    cliNotice,
    DetailAlerts(h, m, row, view, pushed),
    accountRows.length > 0 || switchBackRow !== null || usageRow !== null
      ? Settings.Section(h, {
          title: m(msg("Account")),
          hideTitle: true,
          children: [...accountRows, switchBackRow, usageRow],
        })
      : null,
    codexManaged
      ? CodexManagedRuntime(h, {
          key: `codex-runtime:${row.instanceId}`,
          props: {
            environmentId: environment.environmentId,
            instanceId: row.instanceId,
            homePath: pushed?.runtimePaths?.homePath ?? null,
            shadowHomePath: pushed?.runtimePaths?.shadowHomePath ?? null,
            pathsKnown: pushed?.runtimePaths !== undefined,
          },
        })
      : null,
    Settings.Section(h, {
      title: m(msg("Launch settings")),
      children: [...launchRows, VariablesEditor(h, m, row, environment, model, locks)],
    }),
    Settings.Section(h, {
      title: m(msg("Appearance")),
      children: [
        Settings.Row(h, {
          title: h.span.children(
            m(msg("Display name")),
            SaveMark(h, m, model.saveMarks[saveMarkKey(row.instanceId, "name")]),
          ),
          description: m(msg("Shown in the model picker and in threads.")),
          controls: [
            h.div.class("flex w-full min-w-0 items-center justify-end gap-2 sm:w-auto").children(
              AccentColorPicker(h, row),
              CommitInput(h, m, {
                label: m(msg("Display name")),
                value: row.instance.displayName ?? "",
                placeholder: row.driverLabel,
                onCommit: (value) => Msg.ChangedDisplayName({ instanceId: row.instanceId, value }),
              }).attr("dir", "auto"),
            ),
          ],
        }),
      ],
    }),
    row.driver === "acpRegistry" && live !== undefined && showsAcpSessions(live)
      ? AcpSessionsSettings(h, {
          key: row.instanceId,
          props: { environmentId: environment.environmentId, instanceId: row.instanceId, projects },
        })
      : null,
    row.definition === undefined
      ? null
      : Settings.Section(h, {
          title: m(msg("Models")),
          children: [
            ModelsList(
              h,
              m,
              row,
              environment,
              settings,
              model,
              (pushedModels ?? []).filter((entry) => !entry.isCustom),
            ),
          ],
        }),
  );
};

/** Typed secrets never reach history.state, and in-flight flags would wait on nothing after Back. */
export const restoreProvidersSettings = (
  model: ProvidersSettingsModel,
): ProvidersSettingsModel => ({
  ...model,
  credentialValues: {},
  callbackUrl: {},
  variableDraft: model.variableDraft === null ? null : { ...model.variableDraft, value: "" },
  authPending: null,
  authWatching: null,
  installWatching: null,
  terminalError: {},
  acpPreparing: null,
  addSaving: false,
  addVariables: model.addVariables.map((variable) =>
    variable.sensitive && typeof variable.value === "string"
      ? { ...variable, value: "" }
      : variable,
  ),
  addConfig: withoutTypedSecrets(model.addDriver, model.addConfig),
  refreshing: false,
  updating: [],
  updatingAll: false,
  confirmSignOut: null,
  confirmRemoveRuntime: null,
  confirmCodexCliSwitch: null,
  removingRuntime: null,
  actionsOpen: null,
  accountMenu: null,
  saveMarks: {},
});

const ProvidersSettingsDefinition = Html.component({
  name: "ProvidersSettings",
  props: SettingsSectionProps,
  model: ProvidersSettingsModel,
  message: ProvidersSettingsMessage,
  reads: { now: AppClock, i18n: I18n },
  queries: {
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    settings: {
      query: GetAgentsProviderSettings,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    // The fetched environment is a snapshot; status pushes (checks, updates) arrive here.
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.environmentId === null ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
    updateMachines: { query: LiveProviderUpdateMachines, args: () => ({}), restore: false },
    uncheckedProviders: { query: LiveUncheckedProviders, args: () => ({}), restore: false },
    acpResults: {
      query: SearchAcpRegistry,
      debounce: "300 millis",
      args: ({ model }) =>
        model.adding && model.addStep === 0 ? { query: model.acpQuery } : undefined,
    },
  },
  restore: restoreProvidersSettings,
});

/** The open provider when the server can set its program up, and any install still running. */
const installWatchedIds = (
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment | null,
): ReadonlyArray<ProviderInstanceId> => {
  const rows = environment === null ? [] : buildProviderRows(environment, model.selectedInstanceId);
  const open =
    rows.find((row) => row.instanceId === model.selectedInstanceId) ??
    (model.selectedInstanceId === null ? rows[0] : undefined);
  const watched =
    open?.live !== undefined &&
    (open.driver === "antigravity" || open.live.canInstall) &&
    !(open.driver === "codex" && configValue(open.instance.config, "setupMode") === "managed")
      ? [open.instanceId]
      : [];
  return model.installWatching === null || watched.includes(model.installWatching)
    ? watched
    : [...watched, model.installWatching];
};

/** Runs `next` with the row for `instanceId`, or leaves the Model alone when it is gone. */
const withRow = <
  S extends {
    readonly model: unknown;
    readonly queries: {
      readonly environment: AsyncResult.AsyncResult<
        AgentsEnvironment,
        SettingsAgentsApi.SettingsAgentsError
      >;
      readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
    };
  },
  R,
>(
  $: S,
  instanceId: ProviderInstanceId,
  next: (row: AgentsProviderRow, environment: AgentsEnvironment) => R,
): R | S["model"] => {
  const environment = environmentOf($.queries);
  const row = rowOf(environment, instanceId);
  return row && environment ? next(row, environment) : $.model;
};

/**
 * The page's Layers. The settings content provides them, built before the page mounts, so a
 * warm cache paints in the page's first frame instead of after the page's own Layer build.
 */
export const ProvidersSettingsLayers = [
  ...AgentsProviderSectionsLayers,
  GetAgentsEnvironment.layer,
  GetAgentsProviderSettings.layer,
  SearchAcpRegistry.layer,
  MutateProviderInstance.layer,
  CreateChatGptAccount.layer,
  RefreshProviders.layer,
  UpdateProvider.layer,
  RunProviderAuth.layer,
  RunProviderAuthStep.layer,
  RunProviderInstall.layer,
  RemoveProviderInstallation.layer,
  RetryAcpSearch.layer,
  SaveAgentsSettings.layer,
  SaveServerSettings.layer,
  PrepareAcpAgent.layer,
  UninstallAcpManagedBinary.layer,
  GetTextGeneratorModels.layer,
  LiveProviderUpdateMachines.layer,
  LiveUncheckedProviders.layer,
  UpdateAllProviders.layer,
] as const;

/** The page without its Layers, for the settings content that provides them. */
export const ProvidersSettingsNoDeps = ProvidersSettingsDefinition.make({
  init: ({ props }) => ({
    selectedInstanceId: props.instanceId ?? null,
    refreshing: false,
    updating: [],
    updatingAll: false,
    actionsOpen: null,
    accountMenu: null,
    saveMarks: {},
    error: null,
    notice: null,
    auth: {},
    authPending: null,
    authWatching: null,
    authMethod: {},
    terminalError: {},
    credentialValues: {},
    callbackUrl: {},
    install: {},
    installWatching: null,
    adding: false,
    addDriver: ADDABLE_DRIVERS[0]?.driverKind ?? "codex",
    addLabel: "",
    addStep: 0,
    addInstanceId: null,
    addManualMenuOpen: false,
    addAttempted: false,
    addAccentColor: "",
    addConfig: {},
    addDrafts: {},
    addAcpMode: null,
    addAcpAgent: null,
    addSaving: false,
    addAdvancedOpen: false,
    addCodexAccount: "cli",
    addCommandArgs: [],
    addVariables: [],
    chatGptAccountName: null,
    chatGptInstanceId: null,
    chatGptCreating: false,
    acpQuery: "",
    acpPreparing: null,
    acpPrepareError: null,
    removal: null,
    confirmSignOut: null,
    variableDraft: null,
    customModelDraft: null,
    customModelEdit: null,
    modelFilter: "",
    overrideInheritanceOpen: false,
    confirmRemoveRuntime: null,
    confirmCodexCliSwitch: null,
    removingRuntime: null,
    nowMs: 0,
    manualRefresh: null,
  }),
  update: {
    PressedProvider: ($, { instanceId }) =>
      $.evolve({
        selectedInstanceId: instanceId,
        removal: null,
        variableDraft: null,
        customModelDraft: null,
        customModelEdit: null,
        modelFilter: "",
      }),
    // apps/web's updateInstance: turning off the text generation provider also resets that choice.
    ToggledProviderEnabled: ($, { instanceId, enabled }) =>
      withRow($, instanceId, (row, environment) => {
        const settings = providerSettingsOf($.queries.settings);
        const config = $.queries.config;
        const next = { ...row.instance, enabled };
        if (settings === null) return $.run(upsert(row, next));
        const { patch, providerInstanceMutation } = planProviderInstanceUpdate({
          settings: settings.settings,
          providers:
            (AsyncResult.isSuccess(config)
              ? config.value.providers
              : environment.serverProviders) ?? [],
          instanceId,
          previous: row.instance,
          next,
          canWriteSettings: settings.scopes.includes(AuthSettingsWriteScope),
        });
        return $.run(
          MutateProviderInstance.make({ mutation: providerInstanceMutation, patch }).pipe(
            agentsResult((error) => Msg.CompletedMutation({ error })),
          ),
        );
      }),
    PressedRefresh: ($) =>
      $.model.refreshing
        ? $.model
        : $.evolve({ refreshing: true }).run(
            RefreshProviders.make({ instanceId: null }).pipe(
              Command.match({
                onSuccess: (stamp) => Msg.CompletedRefresh({ error: null, stamp }),
                onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
                  Msg.CompletedRefresh({
                    error: SettingsAgentsApi.settingsAgentsErrorText(error),
                    stamp: null,
                  }),
              }),
            ),
          ),
    CompletedRefresh: ($, { error, stamp }) => {
      const next = $.evolve({ refreshing: false, manualRefresh: (current) => stamp ?? current });
      return error === null
        ? next
        : next.send(
            Toast.Owner,
            Toast.add({
              id: "providers-refresh-failed",
              variant: "error",
              title: messagesFor($.reads.i18n.locale)(msg("Could not refresh providers")),
              description: error,
            }),
          );
    },
    PressedUpdate: ($, { instanceId, driver, targetVersion }) =>
      $.model.updating.includes(instanceId)
        ? $.model
        : $.evolve({ updating: (ids) => [...ids, instanceId] }).run(
            UpdateProvider.make({ instanceId, driver, targetVersion }).pipe(
              agentsResult((error) => Msg.CompletedUpdate({ instanceId, driver, error })),
            ),
          ),
    CompletedUpdate: ($, { instanceId, driver, error }) => {
      const next = $.evolve({ updating: (ids) => ids.filter((id) => id !== instanceId) });
      if (error === null) return next;
      const m = messagesFor($.reads.i18n.locale);
      return next.send(
        Toast.Owner,
        Toast.add({
          id: `provider-update-failed:${instanceId}`,
          variant: "error",
          title: m(msg`Could not update ${{ provider: providerDisplayName(driver) }}`),
          description: error,
        }),
      );
    },
    PressedUpdateAll: ($) =>
      $.model.updatingAll
        ? $.model
        : $.evolve({ updatingAll: true }).run(
            UpdateAllProviders.make({ locale: $.reads.i18n.locale }).pipe(
              Command.map((toast) => Msg.CompletedUpdateAll({ toast })),
            ),
          ),
    CompletedUpdateAll: ($, { toast }) => {
      const next = $.evolve({ updatingAll: false });
      return toast === null
        ? next
        : next.send(Toast.Owner, Toast.add({ id: "provider-update-all", ...toast }));
    },
    ToggledActionsMenu: ($, { instanceId }) => $.evolve({ actionsOpen: instanceId }),
    PressedCopyUpdateCommand: ($, { provider, command, installs }) =>
      $.run(CopyUpdateCommand.make({ command, provider, installs })),
    CopiedUpdateCommand: ($, { provider, installs }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "provider-update-command-copied",
          variant: "success",
          title: installs
            ? m(msg`${{ provider }} install command copied`)
            : m(msg`${{ provider }} update command copied`),
          description: installs
            ? m(msg("Run it in a terminal, then refresh."))
            : m(msg("Run it in a terminal when you are ready to update.")),
        }),
      );
    },
    FailedCopyUpdateCommand: ($, { provider, message, installs }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "provider-update-command-copy-failed",
          variant: "error",
          title: installs
            ? m(msg`Could not copy ${{ provider }} install command`)
            : m(msg`Could not copy ${{ provider }} update command`),
          description: message,
        }),
      );
    },
    ChangedDisplayName: ($, { instanceId, value }) =>
      withRow($, instanceId, (row) => {
        if ((row.instance.displayName ?? "") === value.trim()) return $.model;
        const save = trackedSave($.model, row, withDisplayName(row.instance, value), "name");
        return $.evolve({ saveMarks: save.saveMarks }).run(save.command);
      }),
    ChangedAccentColor: ($, { instanceId, value }) =>
      withRow($, instanceId, (row) => {
        const save = trackedSave($.model, row, withAccentColor(row.instance, value), "name");
        return $.evolve({ saveMarks: save.saveMarks }).run(save.command);
      }),
    PressedClearAccentColor: ($, { instanceId }) =>
      withRow($, instanceId, (row) => {
        const save = trackedSave($.model, row, withAccentColor(row.instance, undefined), "name");
        return $.evolve({ saveMarks: save.saveMarks }).run(save.command);
      }),
    ToggledUsageAccess: ($, { instanceId, allowed }) =>
      withRow($, instanceId, (row) => {
        const usageAccess = allowed ? "allowed" : "denied";
        const save = trackedSave($.model, row, { ...row.instance, usageAccess }, "usage");
        return $.evolve({ saveMarks: save.saveMarks }).run(save.command);
      }),
    ChangedRuntimeField: ($, { instanceId, key, value }) =>
      withRow($, instanceId, (row) => {
        const field = runtimeFields(row.definition, row.instance.config).find(
          (entry) => entry.key === key,
        );
        if (field && value.trim().length > 0 && !field.secret && !field.accepts(value)) {
          return $.evolve({
            error: messagesFor($.reads.i18n.locale)(msg("Enter a valid value. It was not saved.")),
          });
        }
        return $.run(
          upsert(
            row,
            withConfigValue(row.instance, key, value, { clearWhenEmpty: field?.clearWhenEmpty }),
          ),
        );
      }),
    ToggledRuntimeField: ($, { instanceId, key, value }) =>
      withRow($, instanceId, (row) => {
        const field = runtimeFields(row.definition, row.instance.config).find(
          (entry) => entry.key === key,
        );
        return $.run(
          upsert(
            row,
            withConfigValue(row.instance, key, value, {
              clearWhenEmpty: field?.clearWhenEmpty,
              emptyBoolean: field?.defaultBooleanValue,
            }),
          ),
        );
      }),
    PressedClearRuntimeField: ($, { instanceId, key }) =>
      withRow($, instanceId, (row) => $.run(upsert(row, withConfigValue(row.instance, key, "")))),
    ChangedSecret: ($, { instanceId, target, key, secret }) =>
      withRow($, instanceId, (row) =>
        $.run(upsert(row, withSecretValue(row, target, key, secret ?? ""))),
      ),
    ChangedCommandArgument: ($, { instanceId, index, value }) =>
      withRow($, instanceId, (row) => {
        const args = [...commandArguments(row.instance.config)];
        args[index] = value;
        return $.run(upsert(row, withConfigValue(row.instance, "commandArgs", args)));
      }),
    PressedAddCommandArgument: ($, { instanceId }) =>
      withRow($, instanceId, (row) =>
        $.run(
          upsert(
            row,
            withConfigValue(row.instance, "commandArgs", [
              ...commandArguments(row.instance.config),
              "",
            ]),
          ),
        ),
      ),
    PressedRemoveCommandArgument: ($, { instanceId, index }) =>
      withRow($, instanceId, (row) =>
        $.run(
          upsert(
            row,
            withConfigValue(
              row.instance,
              "commandArgs",
              commandArguments(row.instance.config).filter((_, position) => position !== index),
            ),
          ),
        ),
      ),
    ChangedEnvironmentField: ($, { instanceId, name, value }) =>
      withRow($, instanceId, (row) => {
        if (value.trim().length === 0) return $.model;
        const sensitive = row.definition?.signInKey?.name === name ? true : undefined;
        return $.run(upsert(row, withEnvironmentField(row.instance, { name, sensitive }, value)));
      }),
    PressedClearEnvironmentField: ($, { instanceId, name }) =>
      withRow($, instanceId, (row) =>
        $.run(upsert(row, withEnvironmentField(row.instance, { name }, null))),
      ),
    ChangedVariableName: ($, { instanceId, index, value }) =>
      withRow($, instanceId, (row) => {
        const variables = genericVariables(row);
        const name = value.trim();
        if (!isVariableName(name)) {
          return $.evolve({
            error: messagesFor($.reads.i18n.locale)(
              msg("Variable names use letters, digits and underscores."),
            ),
          });
        }
        if (variables.some((variable, position) => position !== index && variable.name === name)) {
          return $.evolve({
            error: messagesFor($.reads.i18n.locale)(msg`${{ name }} is already set.`),
          });
        }
        return $.run(
          upsert(
            row,
            withGenericVariables(
              row,
              variables.map((variable, position) =>
                position === index ? { ...variable, name } : variable,
              ),
            ),
          ),
        );
      }),
    ChangedVariableValue: ($, { instanceId, index, value }) =>
      withRow($, instanceId, (row) =>
        $.run(
          upsert(
            row,
            withGenericVariables(
              row,
              genericVariables(row).map((variable, position): AgentsVariable =>
                position === index
                  ? { name: variable.name, value, sensitive: variable.sensitive }
                  : variable,
              ),
            ),
          ),
        ),
      ),
    ToggledVariableSensitive: ($, { instanceId, index }) =>
      withRow($, instanceId, (row) =>
        $.run(
          upsert(
            row,
            withGenericVariables(
              row,
              genericVariables(row).map((variable, position) =>
                position === index ? { ...variable, sensitive: !variable.sensitive } : variable,
              ),
            ),
          ),
        ),
      ),
    PressedRemoveVariable: ($, { instanceId, index }) =>
      withRow($, instanceId, (row) =>
        $.run(
          upsert(
            row,
            withGenericVariables(
              row,
              genericVariables(row).filter((_, position) => position !== index),
            ),
          ),
        ),
      ),
    PressedAddVariable: ($, { instanceId }) =>
      $.evolve({ variableDraft: { instanceId, name: "", value: "", sensitive: true } }),
    ChangedNewVariableName: ($, { value }) =>
      $.evolve({ variableDraft: (draft) => (draft === null ? null : { ...draft, name: value }) }),
    ChangedNewVariableValue: ($, { value }) =>
      $.evolve({
        variableDraft: (draft) =>
          draft === null ? null : { ...draft, value: Redacted.value(value) },
      }),
    ToggledNewVariableSensitive: ($) =>
      $.evolve({
        variableDraft: (draft) =>
          draft === null ? null : { ...draft, sensitive: !draft.sensitive },
      }),
    PressedCancelNewVariable: ($) => $.evolve({ variableDraft: null }),
    PressedSaveNewVariable: ($) => {
      const draft = $.model.variableDraft;
      if (draft === null) return $.model;
      return withRow($, draft.instanceId, (row) => {
        const name = draft.name.trim();
        const variables = genericVariables(row);
        if (!isVariableName(name)) {
          return $.evolve({
            error: messagesFor($.reads.i18n.locale)(
              msg("Variable names use letters, digits and underscores."),
            ),
          });
        }
        if (
          variables.some((variable) => variable.name === name) ||
          row.definition?.signInKey?.name === name
        ) {
          return $.evolve({
            error: messagesFor($.reads.i18n.locale)(msg`${{ name }} is already set.`),
          });
        }
        return $.evolve({ variableDraft: null, error: null }).run(
          upsert(
            row,
            withGenericVariables(row, [
              ...variables,
              { name, value: draft.value, sensitive: draft.sensitive },
            ]),
          ),
        );
      });
    },
    CompletedMutation: ($, { error }) => $.evolve({ error }),
    CompletedFieldSave: ($, { key, attempt, error }) =>
      $.evolve({
        error,
        saveMarks: (marks) =>
          marks[key]?.attempt === attempt
            ? { ...marks, [key]: { status: error === null ? "saved" : "failed", attempt } }
            : marks,
      }),
    ExpiredSaveMark: ($, { key, attempt }) =>
      $.model.saveMarks[key]?.attempt === attempt && $.model.saveMarks[key]?.status === "saved"
        ? $.evolve({ saveMarks: (marks) => EffectRecord.remove(marks, key) })
        : $.model,
    PressedDelete: ($, { instanceId }) =>
      $.evolve({ actionsOpen: null, removal: { instanceId, kind: "delete" } }),
    PressedReset: ($, { instanceId }) =>
      $.evolve({ actionsOpen: null, removal: { instanceId, kind: "reset" } }),
    PressedCancelRemoval: ($) => $.evolve({ removal: null }),
    PressedConfirmRemoval: ($) => {
      const removal = $.model.removal;
      if (removal === null) return $.model;
      const row = rowOf(environmentOf($.queries), removal.instanceId);
      const step = $.evolve({
        removal: null,
        selectedInstanceId: (selected) =>
          removal.kind === "delete" && selected === removal.instanceId ? null : selected,
      }).run(
        MutateProviderInstance.make({
          mutation: { operation: "remove", instanceId: removal.instanceId },
        }).pipe(
          agentsResult((error) =>
            Msg.CompletedRemoval({ name: row?.displayName ?? "", kind: removal.kind, error }),
          ),
        ),
      );
      const agentId = configValue(row?.instance.config, "agentId");
      // Let the server decide whether another instance still uses the managed binary.
      return removal.kind === "delete" &&
        row?.driver === "acpRegistry" &&
        configValue(row.instance.config, "source") !== "local" &&
        typeof agentId === "string"
        ? step.run(
            UninstallAcpManagedBinary.make({ agentId }).pipe(
              agentsResult((error) => Msg.CompletedUninstallAcp({ error })),
            ),
          )
        : step;
    },
    CompletedRemoval: ($, { name, kind, error }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add(
          error === null
            ? {
                id: "provider-removed",
                variant: "success",
                title:
                  kind === "delete"
                    ? m(msg`Removed ${{ provider: name }}`)
                    : m(msg`${{ provider: name }} reset to its defaults`),
              }
            : {
                id: "provider-removal-failed",
                variant: "error",
                title:
                  kind === "delete"
                    ? m(msg("Could not remove provider"))
                    : m(msg("Could not reset provider")),
                description: error,
              },
        ),
      );
    },
    CompletedUninstallAcp: ($, { error }) =>
      error === null
        ? $.model
        : $.evolve({
            error: `${messagesFor($.reads.i18n.locale)(msg("Provider removed, but its installed files remain"))}. ${error}`,
          }),
    ToggledModelHidden: ($, { instanceId, model, hidden }) =>
      $.run(
        SaveAgentsSettings.make({
          patch: { setModelsHidden: [{ instanceId, model, hidden }] },
        }).pipe(agentsResult((error) => Msg.CompletedSaveSettings({ error }))),
      ),
    PressedSetAllModelsHidden: ($, { instanceId, hidden }) =>
      withRow($, instanceId, (row) =>
        $.run(
          SaveAgentsSettings.make({
            patch: {
              setModelsHidden: displayModels(row, [])
                .filter((entry) => !entry.isCustom)
                .map((entry) => ({ instanceId, model: entry.slug, hidden })),
            },
          }).pipe(agentsResult((error) => Msg.CompletedSaveSettings({ error }))),
        ),
      ),
    ToggledModelFavorite: ($, { instanceId, model, favorite }) =>
      $.run(
        saveSettings({
          setModelFavorites: [{ provider: instanceId, model, favorite }],
        }),
      ),
    PressedMoveModel: ($, { instanceId, model, direction }) =>
      withRow($, instanceId, (row) => {
        const order =
          providerSettingsOf($.queries.settings)?.settings.providerModelPreferences?.[instanceId]
            ?.modelOrder ?? [];
        return $.run(
          saveSettings({
            setProviderModelOrder: {
              provider: instanceId,
              modelOrder: movedModelOrder(displayModels(row, order), model, direction),
            },
          }),
        );
      }),
    ChangedModelFilter: ($, { value }) => $.evolve({ modelFilter: value }),
    PressedAddCustomModel: ($, { instanceId }) =>
      $.evolve({ customModelDraft: { instanceId, slug: "", error: null } }),
    ChangedCustomModelSlug: ($, { value }) =>
      $.evolve({
        customModelDraft: (draft) =>
          draft === null ? null : { ...draft, slug: value, error: null },
      }),
    PressedCancelCustomModel: ($) => $.evolve({ customModelDraft: null }),
    PressedSaveCustomModel: ($) => {
      const draft = $.model.customModelDraft;
      if (draft === null) return $.model;
      return withRow($, draft.instanceId, (row) => {
        const slug = draft.slug.trim();
        const existing = customModels(row);
        const t = messagesFor($.reads.i18n.locale);
        const error =
          slug.length === 0
            ? t(msg("Enter a model slug."))
            : (row.live?.models ?? []).some((model) => !model.isCustom && model.slug === slug)
              ? t(msg("That model is already built in."))
              : slug.length > MAX_CUSTOM_MODEL_LENGTH
                ? t(
                    msg`Model slugs must be ${{ max: MAX_CUSTOM_MODEL_LENGTH }} characters or less.`,
                  )
                : existing.some((model) => model.slug === slug)
                  ? t(msg("That custom model is already saved."))
                  : null;
        if (error !== null) return $.evolve({ customModelDraft: { ...draft, error } });
        return $.evolve({ customModelDraft: null, modelFilter: "" }).run(
          upsert(
            row,
            withCustomModels(row.instance, [...existing, { slug, name: slug, capabilities: null }]),
          ),
        );
      });
    },
    PressedEditCustomModel: ($, { instanceId, slug }) =>
      withRow($, instanceId, (row) => {
        const current = $.model.customModelEdit;
        if (current?.instanceId === instanceId && current.draft.slug === slug) {
          return $.evolve({ customModelEdit: null });
        }
        const entry = customModels(row).find((model) => model.slug === slug);
        return entry === undefined
          ? $.model
          : $.evolve({
              customModelEdit: { instanceId, draft: draftFromDefinition(entry), error: null },
            });
      }),
    ChangedCustomModelEdit: ($, { draft, clearError }) =>
      $.evolve({
        customModelEdit: (edit) =>
          edit === null ? null : { ...edit, draft, error: clearError ? null : edit.error },
      }),
    PressedCancelCustomModelEdit: ($) => $.evolve({ customModelEdit: null }),
    PressedSaveCustomModelEdit: ($) => {
      const edit = $.model.customModelEdit;
      if (edit === null) return $.model;
      const problem = validateDraft(edit.draft, messagesFor($.reads.i18n.locale));
      if (problem !== null) return $.evolve({ customModelEdit: { ...edit, error: problem } });
      const next = definitionFromDraft(edit.draft);
      return withRow($, edit.instanceId, (row) =>
        $.evolve({ customModelEdit: null }).run(
          upsert(
            row,
            withCustomModels(
              row.instance,
              customModels(row).map((model) => (model.slug === next.slug ? next : model)),
            ),
          ),
        ),
      );
    },
    // apps/web also drops the model from the instance's order and favorites.
    PressedRemoveCustomModel: ($, { instanceId, slug }) =>
      withRow($, instanceId, (row) => {
        const settings = providerSettingsOf($.queries.settings)?.settings;
        const order = settings?.providerModelPreferences?.[instanceId]?.modelOrder ?? [];
        const favorite = (settings?.favorites ?? []).some(
          (entry) => entry.provider === instanceId && entry.model === slug,
        );
        return $.evolve({
          customModelDraft: (draft) =>
            draft === null || draft.instanceId !== instanceId ? draft : { ...draft, error: null },
          customModelEdit: (edit) =>
            edit?.instanceId === instanceId && edit.draft.slug === slug ? null : edit,
        }).run(
          upsert(
            row,
            withCustomModels(
              row.instance,
              customModels(row).filter((model) => model.slug !== slug),
            ),
          ),
          ...(order.includes(slug)
            ? [
                saveSettings({
                  setProviderModelOrder: {
                    provider: instanceId,
                    modelOrder: order.filter((model) => model !== slug),
                  },
                }),
              ]
            : []),
          ...(favorite
            ? [
                saveSettings({
                  setModelFavorites: [{ provider: instanceId, model: slug, favorite: false }],
                }),
              ]
            : []),
        );
      }),
    CompletedSaveSettings: ($, { error }) => $.evolve({ error }),
    PressedSignIn: ($, { instanceId }) =>
      $.evolve({
        accountMenu: null,
        authPending: instanceId,
        authWatching: instanceId,
        terminalError: ({ [instanceId]: _cleared, ...rest }) => rest,
      }).run(
        authStep("start", instanceId, undefined, {
          methodId: $.model.authMethod[instanceId] || null,
        }),
      ),
    PressedSignInWith: ($, { instanceId, methodId }) =>
      $.evolve({
        accountMenu: null,
        authPending: instanceId,
        authWatching: instanceId,
        terminalError: ({ [instanceId]: _cleared, ...rest }) => rest,
      }).run(authStep("start", instanceId, undefined, { methodId })),
    ToggledAccountMenu: ($, { instanceId }) => $.evolve({ accountMenu: instanceId }),
    PressedOpenSignIn: ($, { instanceId }) => {
      const state = $.model.auth[instanceId];
      return state?.consentInteractionId
        ? $.evolve({ authPending: instanceId }).run(runAuth("accept", instanceId, state))
        : $.model;
    },
    PressedCancelSignIn: ($, { instanceId }) =>
      $.evolve({ authPending: instanceId }).run(
        runAuth("cancel", instanceId, $.model.auth[instanceId]),
      ),
    PressedSignOut: ($, { instanceId }) =>
      withRow($, instanceId, (row, environment) => {
        const m = messagesFor($.reads.i18n.locale);
        const name = row.live?.displayName ?? row.driverLabel;
        const environmentLabel = environment.environmentLabel;
        const note = providerSignOutNote(
          { driver: ProviderDriverKind.make(row.driver) },
          environmentLabel,
        );
        return $.evolve({
          accountMenu: null,
          confirmSignOut: ConfirmDialog.opened(
            {
              title: m(
                msg`Sign out of ${{ provider: name }} on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`,
              ),
              description: note === null ? undefined : m(note),
              confirmLabel: m(msg("Sign out")),
              destructive: true,
            },
            { instanceId, name },
          ),
        });
      }),
    ConfirmedSignOut: ($) => {
      const confirm = $.model.confirmSignOut;
      if (confirm === null || !confirm.open) return $.model;
      const { instanceId, name } = confirm.subject;
      const title = messagesFor($.reads.i18n.locale)(msg`Signed out of ${{ provider: name }}`);
      return $.evolve({
        confirmSignOut: ConfirmDialog.closed(confirm),
        authPending: instanceId,
      }).run(
        RunProviderAuth.make({
          action: "logout",
          instanceId,
          flowId: null,
          interactionId: null,
        }).pipe(
          Command.match({
            onSuccess: (state) => Msg.CompletedSignOut({ instanceId, state, title }),
            onFailure: (error) =>
              Msg.CompletedProviderAuth({
                instanceId,
                state: null,
                error: SettingsAgentsApi.settingsAgentsErrorText(error),
              }),
          }),
        ),
      );
    },
    CancelledSignOut: ($) =>
      $.evolve({ confirmSignOut: (confirm) => ConfirmDialog.closed(confirm) }),
    CompletedSignOut: ($, { instanceId, state, title }) =>
      $.evolve(completedAuth(instanceId, state, null)).send(
        Toast.Owner,
        Toast.add({ id: `provider-sign-out:${instanceId}`, variant: "success", title }),
      ),
    FailedCopySignInLink: ($) =>
      $.evolve({
        error: messagesFor($.reads.i18n.locale)(msg("Could not copy the sign-in link.")),
      }),
    ChangedAuthMethod: ($, { instanceId, methodId }) =>
      $.evolve({ authMethod: (methods) => ({ ...methods, [instanceId]: methodId }) }),
    PressedRemoveAuthMethod: ($, { instanceId, methodId }) =>
      $.evolve({ authPending: instanceId }).run(
        authStep("removeMethod", instanceId, $.model.auth[instanceId], { methodId }),
      ),
    FailedAuthTerminal: ($, { instanceId, reason }) =>
      $.evolve({ terminalError: (errors) => ({ ...errors, [instanceId]: reason }) }),
    ChangedCredentialValue: ($, { instanceId, name, value }) =>
      $.evolve({
        credentialValues: (all) => ({
          ...all,
          [instanceId]: { ...all[instanceId], [name]: Redacted.value(value) },
        }),
      }),
    PressedSubmitCredentials: ($, { instanceId }) =>
      $.evolve({ authPending: instanceId }).run(
        authStep("credentials", instanceId, $.model.auth[instanceId], {
          values: $.model.credentialValues[instanceId] ?? {},
        }),
      ),
    PressedPlaintextStorageChoice: ($, { instanceId, allow }) =>
      $.evolve({ authPending: instanceId }).run(
        authStep(
          allow ? "allowPlaintextStorage" : "denyPlaintextStorage",
          instanceId,
          $.model.auth[instanceId],
        ),
      ),
    ChangedCallbackUrl: ($, { instanceId, value }) =>
      $.evolve({ callbackUrl: (urls) => ({ ...urls, [instanceId]: Redacted.value(value) }) }),
    PressedSubmitCallbackUrl: ($, { instanceId }) =>
      $.evolve({ authPending: instanceId }).run(
        authStep("complete", instanceId, $.model.auth[instanceId], {
          text: $.model.callbackUrl[instanceId] ?? "",
        }),
      ),
    CompletedProviderAuth: ($, { instanceId, state, error }) =>
      $.evolve(completedAuth(instanceId, state, error)),
    ReceivedAuthState: ($, { state }) =>
      $.evolve({
        auth: (auth) => ({ ...auth, [state.instanceId]: state }),
        authWatching: (watching) =>
          AUTH_ACTIVE.has(state.phase) || watching !== state.instanceId ? watching : null,
      }),
    PressedInstall: ($, { instanceId }) =>
      $.evolve({ installWatching: instanceId }).run(
        RunProviderInstall.make({ instanceId, cancelOperationId: null }).pipe(
          installResult(instanceId),
        ),
      ),
    PressedCancelInstall: ($, { instanceId }) => {
      const operationId = $.model.install[instanceId]?.operationId;
      return operationId
        ? $.run(
            RunProviderInstall.make({ instanceId, cancelOperationId: operationId }).pipe(
              installResult(instanceId),
            ),
          )
        : $.model;
    },
    CompletedInstall: ($, { instanceId, state, error }) =>
      $.evolve({
        error,
        install: (install) => (state === null ? install : { ...install, [instanceId]: state }),
        installWatching: (watching) =>
          state !== null && INSTALL_RUNNING.has(state.phase)
            ? instanceId
            : watching === instanceId
              ? null
              : watching,
      }),
    ReceivedInstallState: ($, { instanceId, state }) =>
      $.evolve({
        install: (install) => ({ ...install, [instanceId]: state }),
        installWatching: (watching) =>
          INSTALL_RUNNING.has(state.phase) || watching !== instanceId ? watching : null,
      }),
    PressedRemoveRuntime: ($, { instanceId }) => {
      const environment = environmentOf($.queries);
      if (environment === null) return $.model;
      return $.evolve({
        actionsOpen: null,
        confirmRemoveRuntime: ConfirmDialog.opened(
          {
            title: messagesFor($.reads.i18n.locale)(
              msg`Remove the downloaded Antigravity runtime from ${{ environment: environment.environmentLabel }}? Google sign-in and thread history are kept.`,
            ),
            confirmLabel: messagesFor($.reads.i18n.locale)(msg("Remove")),
            destructive: true,
          },
          { instanceId },
        ),
      });
    },
    CancelledRemoveRuntime: ($) =>
      $.evolve({ confirmRemoveRuntime: (confirm) => ConfirmDialog.closed(confirm) }),
    ConfirmedRemoveRuntime: ($) => {
      const confirm = $.model.confirmRemoveRuntime;
      if (confirm === null || !confirm.open) return $.model;
      const { instanceId } = confirm.subject;
      return $.evolve({
        confirmRemoveRuntime: ConfirmDialog.closed(confirm),
        removingRuntime: instanceId,
      }).run(
        RemoveProviderInstallation.make({ instanceId }).pipe(
          Command.match({
            onSuccess: (state) => Msg.CompletedRemoveRuntime({ instanceId, state, error: null }),
            onFailure: (error: SettingsAgentsApi.SettingsAgentsError) =>
              Msg.CompletedRemoveRuntime({
                instanceId,
                state: null,
                error: SettingsAgentsApi.settingsAgentsErrorText(error),
              }),
          }),
        ),
      );
    },
    CompletedRemoveRuntime: ($, { instanceId, state, error }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({
        removingRuntime: null,
        install: (install) => (state === null ? install : { ...install, [instanceId]: state }),
      }).send(
        Toast.Owner,
        Toast.add(
          error === null
            ? {
                id: `provider-remove-runtime:${instanceId}`,
                variant: "success",
                title: m(msg("Removed the downloaded runtime")),
              }
            : {
                id: `provider-remove-runtime:${instanceId}`,
                variant: "error",
                title: m(msg("Could not remove the downloaded runtime")),
                description: error,
              },
        ),
      );
    },
    PressedCodexCliSwitch: ($, { instanceId, to }) =>
      withRow($, instanceId, (row, environment) => {
        const m = messagesFor($.reads.i18n.locale);
        const name = providerInstanceName(row.instance);
        const question =
          to === "cli"
            ? codexCliSwitchPrompt(
                {
                  name,
                  environment: environment.environmentLabel,
                  email: pushedProviderOf($.queries.config, environment, row)?.auth.email?.trim(),
                },
                m,
              )
            : chatGptSwitchBackPrompt(name, m);
        return $.evolve({
          confirmCodexCliSwitch: ConfirmDialog.opened(question, { instanceId, to }),
        });
      }),
    CancelledCodexCliSwitch: ($) =>
      $.evolve({ confirmCodexCliSwitch: (confirm) => ConfirmDialog.closed(confirm) }),
    ConfirmedCodexCliSwitch: ($) => {
      const confirm = $.model.confirmCodexCliSwitch;
      if (confirm === null || !confirm.open) return $.model;
      const { instanceId, to } = confirm.subject;
      const closed = $.evolve({ confirmCodexCliSwitch: ConfirmDialog.closed(confirm) });
      return withRow($, instanceId, (row, environment) => {
        const input = {
          instanceId,
          instance: row.instance,
          provider: pushedProviderOf($.queries.config, environment, row),
          policy: providerSettingsOf($.queries.settings)?.managedPolicy ?? undefined,
        };
        const offer = to === "cli" ? codexCliSwitch(input) : null;
        const next =
          to === "cli" ? (offer?.kind === "ready" ? offer.next : null) : chatGptSwitchBack(input);
        return next === null
          ? closed
          : $.evolve({ confirmCodexCliSwitch: ConfirmDialog.closed(confirm) }).run(
              upsert(row, next),
            );
      });
    },
    ChangedProjectOverride: ($, { instanceId, enabled }) => {
      const settings = providerSettingsOf($.queries.settings);
      const members = projectScopeMembers($.props);
      if (settings === null || members.length === 0) return $.model;
      return $.run(
        saveSettings({
          projectSettingsOverrides: buildProviderInstanceOverridePatch(
            settings.settings,
            members,
            instanceId,
            enabled ?? undefined,
          ),
        } as Parameters<typeof saveSettings>[0]),
      );
    },
    ToggledOverrideInheritance: ($, { open }) => $.evolve({ overrideInheritanceOpen: open }),
    PressedAddProvider: ($) => {
      const driver =
        WIZARD_DRIVERS.find((definition) => definition.featured !== false)?.driverKind ??
        $.model.addDriver;
      return $.evolve({
        adding: true,
        addDriver: driver,
        addLabel: driverLabelOf(driver),
        addStep: 0,
        addInstanceId: null,
        addManualMenuOpen: false,
        addAttempted: false,
        addAccentColor: "",
        addConfig: {},
        addDrafts: {},
        addAcpMode: null,
        addAcpAgent: null,
        addSaving: false,
        addAdvancedOpen: false,
        addCodexAccount: "cli",
        addCommandArgs: [],
        addVariables: [],
        chatGptAccountName: null,
        chatGptInstanceId: null,
        acpQuery: "",
        acpPrepareError: null,
      });
    },
    PressedCancelAdd: ($) =>
      $.model.chatGptCreating || $.model.addSaving
        ? $.model
        : $.evolve({
            adding: false,
            chatGptAccountName: null,
            chatGptInstanceId: null,
          }),
    ChangedAddDriver: ($, { driver }) =>
      $.evolve({ ...switchAddDriver($.model, driver), addAcpMode: null, addAttempted: false }),
    ChangedAddAccentColor: ($, { value }) => $.evolve({ addAccentColor: value }),
    PressedClearAddAccentColor: ($) => $.evolve({ addAccentColor: "" }),
    ChangedAddConfigField: ($, { key, value }) =>
      $.evolve({ addConfig: (config) => ({ ...config, [key]: value }) }),
    ToggledAddConfigField: ($, { key, value }) =>
      $.evolve({ addConfig: (config) => ({ ...config, [key]: value }) }),
    ChangedAddConfigSecret: ($, { key, value }) =>
      $.evolve({ addConfig: (config) => ({ ...config, [key]: Redacted.value(value) }) }),
    ChangedAddConfigSecretReference: ($, { key, secret }) =>
      $.evolve({ addConfig: (config) => ({ ...config, [key]: secret ?? "" }) }),
    PressedAcpManual: ($) =>
      $.evolve({
        ...switchAddDriver($.model, ACP_REGISTRY_DRIVER),
        addAcpMode: "manual",
        addAcpAgent: null,
        addConfig: {},
        addLabel: "",
        addInstanceId: null,
        addAttempted: false,
        addManualMenuOpen: false,
        addStep: 1,
      }),
    PressedAcpLocal: ($) =>
      $.evolve({
        ...switchAddDriver($.model, ACP_REGISTRY_DRIVER),
        addAcpMode: "local",
        addAcpAgent: null,
        addManualMenuOpen: false,
        addStep: 1,
        addConfig: LOCAL_ACP_DRAFT,
        addLabel: "",
        addInstanceId: null,
        addAttempted: false,
        addCommandArgs: [],
        addVariables: [],
      }),
    PressedAddLocalArgument: ($) => $.evolve({ addCommandArgs: (args) => [...args, ""] }),
    ChangedLocalArgument: ($, { index, value }) =>
      $.evolve({
        addCommandArgs: (args) => args.map((arg, at) => (at === index ? value : arg)),
      }),
    PressedRemoveLocalArgument: ($, { index }) =>
      $.evolve({ addCommandArgs: (args) => args.filter((_, at) => at !== index) }),
    // apps/web adds a variable as sensitive.
    PressedAddLocalVariable: ($) =>
      $.evolve({
        addVariables: (variables) => [...variables, { name: "", value: "", sensitive: true }],
      }),
    ChangedLocalVariableName: ($, { index, value }) =>
      $.evolve({ addVariables: (variables) => withVariable(variables, index, { name: value }) }),
    ChangedLocalVariableValue: ($, { index, value }) =>
      $.evolve({
        addVariables: (variables) =>
          withVariable(variables, index, { value: Redacted.value(value) }),
      }),
    ChangedLocalVariableSecret: ($, { index, secret }) =>
      $.evolve({
        addVariables: (variables) => withVariable(variables, index, { value: secret ?? "" }),
      }),
    ToggledLocalVariableSensitive: ($, { index }) =>
      $.evolve({
        addVariables: (variables) =>
          withVariable(variables, index, { sensitive: !variables[index]?.sensitive }),
      }),
    // Back to a typed value drops a saved reference, as the field's own picker does.
    ChangedLocalVariableSource: ($, { index, provider }) =>
      $.evolve({
        addVariables: (variables) =>
          withVariable(variables, index, {
            source: provider,
            ...(provider === null && typeof variables[index]?.value !== "string"
              ? { value: "" }
              : {}),
          }),
      }),
    PressedRemoveLocalVariable: ($, { index }) =>
      $.evolve({ addVariables: (variables) => variables.filter((_, at) => at !== index) }),
    ChangedAddLabel: ($, { value }) => $.evolve({ addLabel: value }),
    ChangedAddInstanceId: ($, { value }) => $.evolve({ addInstanceId: value }),
    ToggledAcpManualMenu: ($, { open }) => $.evolve({ addManualMenuOpen: open }),
    ToggledAddAdvanced: ($) => $.evolve({ addAdvancedOpen: !$.model.addAdvancedOpen }),
    ChangedAddCodexAccount: ($, { value }) => $.evolve({ addCodexAccount: value }),
    PressedContinueWithChatGpt: ($) =>
      $.evolve({
        chatGptAccountName: messagesFor($.reads.i18n.locale)(
          msg({ context: "default name for a ChatGPT account" })`Personal`,
        ),
      }),
    ChangedChatGptAccountName: ($, { value }) => $.evolve({ chatGptAccountName: value }),
    RequestedCreateChatGptAccount: ($) => {
      const environment = environmentOf($.queries);
      const name = $.model.chatGptAccountName?.trim() ?? "";
      if (environment === null || name.length === 0) return $.model;
      if ($.model.chatGptCreating || $.model.chatGptInstanceId !== null) return $.model;
      return $.evolve({ chatGptCreating: true }).run(
        CreateChatGptAccount.make({ displayName: chatGptAccountLabel(name) }).pipe(
          Command.match({
            onSuccess: (instanceId) => Msg.CreatedChatGptAccount({ instanceId, error: null }),
            onFailure: (error) =>
              Msg.FailedCreateChatGptAccount({
                error: SettingsAgentsApi.settingsAgentsErrorText(error),
              }),
          }),
        ),
      );
    },
    // apps/web's AddCodexAccountDialog keeps the dialog open and starts the new account's sign-in.
    FailedCreateChatGptAccount: ($, { error }) => $.evolve({ chatGptCreating: false, error }),
    CreatedChatGptAccount: ($, { instanceId, error }) =>
      error !== null
        ? $.evolve({ chatGptCreating: false, error })
        : // The dialog's CodexSetup installs the runtime and starts the sign-in itself.
          $.evolve({
            chatGptCreating: false,
            chatGptInstanceId: instanceId,
            selectedInstanceId: instanceId,
          }),
    // apps/web's resolveWizardNavigation; the registry flow saves where its Sign in step starts.
    ChangedAddStep: ($, { step }) => {
      const model = $.model;
      if (model.addSaving || model.acpPreparing !== null) return model;
      const m = messagesFor($.reads.i18n.locale);
      const environment = environmentOf($.queries);
      const navigation = resolveAddNavigation(model.addStep, step, ADD_STEPS.length, {
        selectionError: acpSelectionError(model, m),
        instanceIdError:
          environment === null
            ? null
            : addDialogInstanceIdError(m, addInstanceIdOf(model, environment), environment),
      });
      if (navigation.kind === "blocked") {
        return $.evolve({ addStep: navigation.step, addAttempted: true });
      }
      return $.evolve({ addStep: navigation.step });
    },
    PressedCreateProvider: ($) => {
      const model = $.model;
      if (model.addSaving) return model;
      const plan = planCreateProvider(
        model,
        environmentOf($.queries),
        messagesFor($.reads.i18n.locale),
      );
      return plan.kind === "blocked"
        ? $.evolve({
            addStep: plan.step,
            addAttempted: true,
            addAdvancedOpen: (open) => open || plan.advanced === true,
          })
        : $.evolve({ addSaving: true, addAttempted: true }).run(createProvider(plan));
    },
    CompletedCreateProvider: ($, { instanceId, error }) => {
      const m = messagesFor($.reads.i18n.locale);
      if (error !== null) {
        return $.evolve({ addSaving: false }).send(
          Toast.Owner,
          Toast.add({
            id: "provider-instance-add-failed",
            variant: "error",
            title: m(msg`Could not add ${{ provider: addedName($.model) }}`),
            description: error,
          }),
        );
      }
      // apps/web's settings page opens the new provider, whose page has its own sign-in.
      return $.evolve({ adding: false, addSaving: false, selectedInstanceId: instanceId }).send(
        Toast.Owner,
        Toast.add({
          id: "provider-instance-added",
          variant: "success",
          title: m(msg`${{ provider: addedName($.model) }} added`),
        }),
      );
    },
    ChangedAcpQuery: ($, { value }) => $.evolve({ acpQuery: value, acpPrepareError: null }),
    PressedRetryAcpSearch: ($) => $.run(RetryAcpSearch.make({ query: $.model.acpQuery })),
    PressedAddAcpAgent: ($, { agent }) =>
      $.model.acpPreparing !== null
        ? $.model
        : $.evolve({ acpPreparing: agent.id, acpPrepareError: null }).run(
            PrepareAcpAgent.make({ agentId: agent.id }).pipe(
              // apps/web's applyAcpRegistryPrepareResult: preparing may settle another version.
              Command.match({
                onSuccess: ({ agentId, version, distribution }) =>
                  Msg.CompletedPrepareAcp({
                    agent: { ...agent, id: agentId, version, distribution },
                    error: null,
                  }),
                onFailure: (error) =>
                  Msg.CompletedPrepareAcp({
                    agent,
                    error: SettingsAgentsApi.settingsAgentsErrorText(error),
                  }),
              }),
            ),
          ),
    // apps/web's handleAcpPrepared: the agent is picked and the wizard moves to its Identity.
    CompletedPrepareAcp: ($, { agent, error }) => {
      const environment = environmentOf($.queries);
      if (error !== null || environment === null) {
        return $.evolve({
          acpPreparing: null,
          acpPrepareError: error === null ? null : { agentId: agent.id, message: error },
        });
      }
      const registryIconUrl = resolveOfficialAcpRegistryIconUrl(agent.icon);
      return $.evolve({
        ...switchAddDriver($.model, ACP_REGISTRY_DRIVER),
        acpPreparing: null,
        addAcpMode: null,
        addAcpAgent: agent,
        addLabel: agent.name,
        addInstanceId: addDialogInstanceId(ACP_REGISTRY_DRIVER, agent.name, environment),
        addConfig: {
          agentId: agent.id,
          distribution: "auto",
          ...(registryIconUrl === null ? {} : { registryIconUrl }),
        },
        addAttempted: false,
        addStep: 1,
      });
    },
    DismissedBanner: ($) => $.evolve({ error: null, notice: null }),
    Ticked: ($, { nowMs }) => $.evolve({ nowMs }),
  },
  subscriptions: ({ model, queries }) => [
    ...EffectRecord.collect(model.saveMarks, (key, mark) =>
      mark.status === "saved"
        ? Subscription.make(
            `provider-save-mark:${key}:${mark.attempt}`,
            Stream.fromEffect(
              Effect.as(
                Effect.sleep(SAVED_MARK_LIFETIME),
                Msg.ExpiredSaveMark({ key, attempt: mark.attempt }),
              ),
            ),
          )
        : null,
    ),
    (() => {
      const environment = environmentOf(queries);
      const checkedAt =
        environment === null ? null : shownCheckedAt(environment, model.manualRefresh);
      return checkedAt === null
        ? null
        : Subscription.make(
            `provider-last-checked:${checkedAt}`,
            Stream.fromEffectRepeat(
              Effect.flatMap(Clock.currentTimeMillis, (now) =>
                Effect.sleep(msUntilRelativeTimeChange(checkedAt, now) ?? 86_400_000),
              ).pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.map((nowMs) => Msg.Ticked({ nowMs })),
              ),
            ),
          );
    })(),
    model.authWatching === null
      ? null
      : Subscription.make(
          `provider-auth:${model.authWatching}`,
          Stream.unwrap(
            Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) =>
              api.providerAuthUpdates(model.authWatching!).pipe(
                Stream.map((state) => Msg.ReceivedAuthState({ state })),
                Stream.catch(() => Stream.empty),
              ),
            ),
          ),
        ),
    // apps/web's providerInstallState query: the open provider's program, and any install running.
    ...installWatchedIds(model, environmentOf(queries)).map((instanceId) =>
      Subscription.make(
        `provider-install:${instanceId}`,
        Stream.unwrap(
          Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) =>
            api.providerInstallUpdates(instanceId).pipe(
              Stream.map((state) => Msg.ReceivedInstallState({ instanceId, state })),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const settings = providerSettingsOf(h.queries.settings);
    const projects = h.props.projects.map((project) => ({ id: project.id, title: project.title }));
    const members = projectScopeMembers(h.props);
    const policy = settings?.managedPolicy ?? null;
    return Settings.Page(h)
      .class("@container/providers")
      .children(
        AsyncResult.match(h.queries.environment, {
          onInitial: () => ProvidersSkeleton(h, m),
          onFailure: () =>
            Settings.Section(h, {
              title: m(msg("Providers")),
              children: [
                Settings.Note(h).children(
                  m(msg("Connect an environment to set up its providers.")),
                ),
              ],
            }),
          onSuccess: ({ value: fetched }) => {
            // Status pushes (checks, sign-ins) show as they arrive, as apps/web's live providers.
            const environment = environmentOf(h.queries) ?? fetched;
            const rows = buildProviderRows(environment, model.selectedInstanceId);
            const selected =
              rows.find((row) => row.instanceId === model.selectedInstanceId) ??
              (model.selectedInstanceId === null ? rows[0] : undefined);
            const canAdd = policy?.limits?.providers?.allowedDrivers?.length !== 0;
            const uncheckedNote = AsyncResult.isSuccess(h.queries.uncheckedProviders)
              ? uncheckedProvidersNote(h.queries.uncheckedProviders.value, m)
              : null;
            return Settings.Section(h, {
              id: "providers",
              title: m(msg("Providers")),
              description:
                uncheckedNote === null
                  ? undefined
                  : h.span.class("wrap-anywhere").children(uncheckedNote),
              headerAction: h.div.class("flex min-w-0 items-center gap-2").children(
                LastChecked(
                  h,
                  m,
                  shownCheckedAt(environment, model.manualRefresh),
                  Math.max(model.nowMs, appClockMs(h.reads.now)),
                  model.refreshing,
                ),
                Tooltip.Trigger(h, {
                  key: "refresh-providers-tip",
                  label: m(msg("Refresh provider status")),
                  render: (trigger) =>
                    Button(h, {
                      variant: "ghost-muted",
                      size: "icon-xs",
                      element: trigger(h.button),
                      disabled: model.refreshing,
                      onPress: Msg.PressedRefresh(),
                    })
                      .attr("aria-busy", model.refreshing ? "true" : "false")
                      .attr("aria-label", m(msg("Refresh provider status")))
                      .children(
                        h.span
                          .class(model.refreshing ? "inline-flex animate-spin" : "inline-flex")
                          .children(LucideIcon(h, RefreshCw)),
                      ),
                }),
                UpdateAllButton(h, m, h.queries.updateMachines, model.updatingAll),
                canAdd
                  ? Button(h, {
                      variant: "outline",
                      size: "xs",
                      onPress: Msg.PressedAddProvider(),
                    }).children(LucideIcon(h, Plus), m(msg("Add provider")))
                  : null,
              ),
              children: [
                policy
                  ? h.p
                      .class("px-3 py-2 text-xs text-muted-foreground sm:px-4")
                      .children(m(msg`Managed by ${{ organization: policy.organization }}.`))
                  : null,
                h.div.class(PROVIDER_LIST_CLASS).children(
                  rows.length === 0
                    ? null
                    : h.div.class(PROVIDER_RAIL_CLASS).children(
                        h.nav
                          .attr("aria-label", m(msg("Providers")))
                          .attr("data-provider-list", "")
                          // As apps/web, the narrow row shows its sideways scrollbar at rest, so providers past the edge are findable.
                          .class(
                            "flex gap-0.5 overflow-x-auto overscroll-auto p-1.5 [scrollbar-width:thin] [scrollbar-color:var(--app-scrollbar-thumb)_transparent] [--app-scrollbar-thumb:color-mix(in_srgb,var(--muted-foreground)_60%,transparent)] [--app-scrollbar-thumb-hover:color-mix(in_srgb,var(--muted-foreground)_80%,transparent)] [&::-webkit-scrollbar]:h-1.5 @min-[48rem]/providers:h-full @min-[48rem]/providers:flex-col @min-[48rem]/providers:overflow-x-visible @min-[48rem]/providers:overflow-y-auto @min-[48rem]/providers:[scrollbar-width:none] @min-[48rem]/providers:[&::-webkit-scrollbar]:hidden",
                          )
                          .children(
                            rows.map((row) =>
                              ListRow(
                                h,
                                m,
                                row,
                                selected?.instanceId === row.instanceId,
                                model.updating.includes(row.instanceId),
                                pushedProviderOf(h.queries.config, environment, row),
                                projectOverrideOf(m, row, settings, members),
                              ),
                            ),
                          ),
                      ),
                  // Sections sit flat in the card: apps/web's index.css drops the nested card look.
                  h.div
                    .attr("data-provider-detail", "")
                    .class(
                      "min-w-0 overscroll-auto [scrollbar-width:none] @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:overflow-y-auto [&::-webkit-scrollbar]:hidden",
                      "[&_[data-slot=settings-section]>:last-child]:border-transparent [&_[data-slot=settings-section]>:last-child]:bg-transparent [&_[data-slot=settings-section]>:last-child]:shadow-none",
                    )
                    .children(
                      selected
                        ? Editor(
                            h,
                            m,
                            selected,
                            environment,
                            settings,
                            model,
                            projects,
                            liveProviderOf(h.queries.config, selected),
                            pushedProviderOf(h.queries.config, environment, selected),
                            projectOverrideOf(m, selected, settings, members),
                            (h.props.environments?.length ?? 0) >= 2
                              ? environment.environmentLabel
                              : null,
                          )
                        : h.p
                            .class("px-3 py-6 text-sm text-muted-foreground sm:px-4")
                            .children(
                              rows.length > 0
                                ? m(msg("This provider is no longer available on this device."))
                                : m(
                                    msg(
                                      "No providers yet. Add one to start working with an agent.",
                                    ),
                                  ),
                            ),
                    ),
                ),
                model.adding && canAdd
                  ? AddProviderDialog(h, m, model, environment, settings, h.queries.acpResults)
                  : null,
              ],
            });
          },
        }),
        model.error === null
          ? null
          : AgentsBanner(h, { tone: "error", text: model.error, onDismiss: Msg.DismissedBanner() }),
        ConfirmDialog.Root(h, {
          key: "provider-remove-runtime",
          m,
          state: model.confirmRemoveRuntime,
          onConfirm: Msg.ConfirmedRemoveRuntime(),
          onCancel: Msg.CancelledRemoveRuntime(),
        }),
        ConfirmDialog.Root(h, {
          key: "provider-codex-cli-switch",
          m,
          state: model.confirmCodexCliSwitch,
          onConfirm: Msg.ConfirmedCodexCliSwitch(),
          onCancel: Msg.CancelledCodexCliSwitch(),
        }),
        ConfirmDialog.Root(h, {
          key: "provider-sign-out",
          m,
          state: model.confirmSignOut,
          onConfirm: Msg.ConfirmedSignOut(),
          onCancel: Msg.CancelledSignOut(),
        }),
        UsageSourcesSettings(h, { props: { environmentId: h.props.environmentId } }),
        policy?.limits?.providers?.allowedDrivers === undefined
          ? TextGeneratorsSettings(h, { props: { environmentId: h.props.environmentId } })
          : null,
        ProviderAdvancedSettings(h, { props: h.props }),
      );
  },
});

export const ProvidersSettings = ProvidersSettingsNoDeps.pipe(
  Component.provide([...ProvidersSettingsLayers]),
);
