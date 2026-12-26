import { newProviderInstance } from "@t3tools/client-runtime/new-provider";
import { providerInstanceRemovalPrompt } from "@t3tools/client-runtime/provider-instance-settings";
import { providerSignOutNote } from "@t3tools/client-runtime/provider-sign-in";
import { msUntilRelativeTimeChange } from "@t3tools/client-runtime/relative-time";
import type * as View from "effect/ui/View";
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
import { CircleArrowUp, Copy, Download, Plus, RefreshCw, TriangleAlert } from "lucide";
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
import { messagesFor } from "../../i18n/messages.ts";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { projectAgentsEnvironment } from "../../services/SettingsAgentsApi.ts";
import { Icons } from "../Icons.ts";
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
  isProviderUpdateRunning,
  isVariableName,
  managedLocks,
  MAX_CUSTOM_MODEL_LENGTH,
  movedModelOrder,
  addDialogInstanceId,
  addDialogInstanceIdError,
  providerStatusKey,
  providerSummary,
  providerVersionLabel,
  runtimeFields,
  showsCommandArguments,
  STATUS_DOT_CLASS,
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
} from "./AgentsProvidersState.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { CodexManagedRuntime, CodexSetup, codexProviderFacts } from "./AgentsCodexSetup.ts";
import {
  canInstallRecommended,
  canUpdateFromSettings,
  providerAdvisory,
  providerRestartNotice,
  providerUpdateProblem,
  factsOfProjection,
  type ProviderAdvisory,
  type ProviderVersionFacts,
} from "./AgentsProviderVersion.ts";
import {
  LiveProviderUpdateMachines,
  UpdateAllProviders,
  updatableMachineLine,
  type ProviderUpdateMachine,
} from "./AgentsProviderUpdates.ts";
import { AgentsBanner, MONO_SLOT, MonoText } from "./AgentsSettingsUi.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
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
  acpSelectionError,
  addWizardSteps,
  draftConfig,
  invalidDraftField,
  LOCAL_ACP_DRAFT,
  resolveAddNavigation,
  savesBeforeLastStep,
} from "./AgentsProviderAddSteps.ts";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  LucideIcon,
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
    args: { mutation: ProviderInstanceMutation },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ mutation }) => api.mutateProviderInstance(mutation).pipe(Effect.asVoid);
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
  { args: { command: Schema.String, provider: Schema.String }, mode: "switch" },
  ({ command, provider }) =>
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(command),
      catch: (cause) => (cause instanceof Error ? cause.message : "Clipboard unavailable"),
    }).pipe(
      Effect.match({
        onSuccess: () => Msg.CopiedUpdateCommand({ provider }),
        onFailure: (message) => Msg.FailedCopyUpdateCommand({ provider, message }),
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

/** The pushed provider when the page follows the server, else the fetched projection. */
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
    : buildProviderRows(environment).find((row) => row.instanceId === instanceId);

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
  | { readonly kind: "blocked"; readonly step: number }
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
  if (addDialogInstanceIdError(m, typed, environment) !== null) return { kind: "blocked", step: 1 };
  if (acpSelectionError(model, m) !== null) return { kind: "blocked", step: 0 };
  const definition = ADDABLE_DRIVERS.find((option) => option.driverKind === model.addDriver);
  if (invalidDraftField(definition, model.addConfig) !== null) return { kind: "blocked", step: 2 };
  // A picked registry agent's config is already what apps/web saves.
  const drafted =
    model.addDriver === ACP_REGISTRY_DRIVER && model.addAcpMode === null
      ? model.addConfig
      : draftConfig(definition, model.addConfig);
  const local = model.addDriver === ACP_REGISTRY_DRIVER && model.addAcpMode === "local";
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

function overridePatch(
  settings: AgentsProviderSettings,
  project: ProjectId,
  id: ProviderInstanceId,
  value: boolean | undefined,
) {
  const current = settings.settings.projectSettingsOverrides[project];
  const instances = { ...current?.providerInstances };
  const instance = { ...instances[id] };
  if (value === undefined) delete instance.enabled;
  else instance.enabled = value;
  if (Object.keys(instance).length > 0) instances[id] = instance;
  else delete instances[id];
  const { providerInstances: _omit, ...rest } = current ?? {};
  return {
    projectSettingsOverrides: {
      [project]:
        Object.keys(rest).length === 0 && Object.keys(instances).length === 0
          ? null
          : { ...rest, providerInstances: instances },
    },
  };
}

/** apps/web shows the dot only for providers that need attention. */
const StatusDot = (h: H, row: AgentsProviderRow) => {
  const key = providerStatusKey(row);
  return key === "warning" || key === "error"
    ? h.span
        .class("flex h-[1.45em] shrink-0 items-center")
        .children(
          h.span
            .attr("aria-hidden", "true")
            .class("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS[key]),
        )
    : null;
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
  "overflow-hidden @min-[48rem]/providers:grid @min-[48rem]/providers:h-[min(44rem,calc(100dvh-11rem))] @min-[48rem]/providers:min-h-[32rem] @min-[48rem]/providers:grid-cols-[17rem_minmax(0,1fr)]";
const PROVIDER_RAIL_CLASS =
  "border-b border-border/60 bg-muted/10 @min-[48rem]/providers:flex @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-col @min-[48rem]/providers:border-r @min-[48rem]/providers:border-b-0";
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
            h.div.class("divide-y divide-border/50").children(
              SKELETON_ROWS.map((row) =>
                h.div
                  .key(String(row))
                  .class("flex min-h-18 items-center gap-3 px-3 py-3 sm:px-4")
                  .children(
                    Skeleton(h).class("size-5 shrink-0"),
                    h.div
                      .class("min-w-0 flex-1 space-y-2")
                      .children(
                        Skeleton(h, { shape: "pill" }).class("h-4 w-24"),
                        Skeleton(h, { shape: "pill" }).class("h-3 w-36"),
                      ),
                    Skeleton(h, { shape: "pill" }).class("h-5 w-9 shrink-0"),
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

const ListRow = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  selected: boolean,
  updating: boolean,
  switchDisabled: boolean,
  live: ProviderVersionFacts | undefined,
  openKey: string | null,
) => {
  const summary = providerSummary(row, m);
  const version = providerVersionLabel(row.live?.version);
  const advisory = providerAdvisory(live, row.enabled, m);
  const detail = inlineStatusDetail(m, row, live, summary.detail);
  const key = providerStatusKey(row);
  const needsAttention = key === "warning" || key === "error";
  return h.div
    .key(row.instanceId)
    .attr("data-slot", "settings-row")
    .class(
      "group relative flex min-h-18 items-center gap-3 px-3 py-3 transition-colors sm:px-4",
      selected
        ? "bg-foreground/[0.06] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
        : "hover:bg-muted/25",
    )
    .children(
      h.div
        .class(
          "pointer-events-none flex min-w-0 flex-1 items-start gap-3 rounded-md text-left transition-opacity",
          !row.enabled && !selected ? "opacity-60 group-hover:opacity-100" : "",
        )
        .children(
          h.button
            .attr("type", "button")
            .attr("aria-label", m(msg`Select ${{ provider: row.displayName }}`))
            .attr("aria-pressed", selected ? "true" : "false")
            .class(
              "pointer-events-auto absolute inset-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )
            .on("click", Msg.PressedProvider({ instanceId: row.instanceId })),
          RowIcon(h, row),
          h.span.class("min-w-0 flex-1").children(
            h.span.class("flex min-w-0 items-center gap-2").children(
              h.span
                .class("truncate text-sm font-medium text-foreground")
                .attr("dir", "auto")
                .children(row.displayName),
              version
                ? h.code
                    .class("max-w-24 shrink-0 truncate text-xs text-muted-foreground")
                    .children(version)
                : null,
              advisory
                ? AdvisoryPopover(h, m, {
                    row,
                    live,
                    advisory,
                    updating,
                    mode: "list",
                    openKey,
                  })
                : null,
            ),
            h.span
              .class(
                "mt-0.5 flex items-start gap-1.5 text-xs leading-normal text-muted-foreground/80",
              )
              .children(
                updating ? null : StatusDot(h, row),
                StatusDiagnostic(h, {
                  key: `list-status-diagnostic-${row.instanceId}`,
                  detail: statusDiagnostic(row, live, summary.detail),
                  className: "pointer-events-auto line-clamp-2 [overflow-wrap:anywhere]",
                  inline: true,
                  children: h.span
                    .attr("aria-live", "polite")
                    .children(
                      updating
                        ? m(
                            msg`Updating · ${{ progress: updateProgressOf(m, live, true) ?? m(msg("Starting update")) }}`,
                          )
                        : needsAttention && detail
                          ? `${summary.headline} · ${detail}`
                          : summary.headline,
                    ),
                }),
              ),
          ),
        ),
      h.span.class("relative flex h-5 shrink-0 items-center gap-1").children(
        Switch(h, {
          checked: row.enabled,
          label: m(msg`Enable ${{ provider: row.displayName }}`),
          disabled: switchDisabled,
          onToggle: Msg.ToggledProviderEnabled({
            instanceId: row.instanceId,
            enabled: !row.enabled,
          }),
        }),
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

/** apps/web's ProviderLastChecked: "Checked 2m ago" from the newest provider check. */
const LastChecked = (h: H, m: M, checkedAt: string | null, nowMs: number) => {
  if (checkedAt === null) return null;
  const relative = formatRelativeTime(checkedAt, nowMs, m);
  if (relative === null) return h.span.children(m(msg("Checked unavailable")));
  return h.span.children(
    relative.suffix === null
      ? m(msg`Checked ${{ time: relative.value }}`)
      : MonoText(
          h,
          m(
            msg({
              context: "the time is an elapsed time such as 5m",
            })`Checked ${{ time: MONO_SLOT }} ago`,
          ),
          relative.value,
        ),
  );
};

/** apps/web's inline status detail: a compatibility problem names itself instead of the message. */
const inlineStatusDetail = (
  m: M,
  row: AgentsProviderRow,
  live: ProviderVersionFacts | undefined,
  detail: string | null,
) => {
  const compatibility = row.enabled ? live?.compatibilityAdvisory?.status : undefined;
  if (compatibility === undefined || compatibility === "supported" || compatibility === "unknown") {
    return detail;
  }
  return compatibility === "broken"
    ? m(msg("Incompatible"))
    : compatibility === "unsupported"
      ? m(msg("Unsupported"))
      : m(msg("Limited support"));
};

/** What the version action runs, or null when apps/web offers no button for it. */
const advisoryAction = (
  row: AgentsProviderRow,
  live: ProviderVersionFacts | undefined,
  advisory: ProviderAdvisory,
) =>
  advisory.targetVersion !== null
    ? canInstallRecommended(live)
      ? Msg.PressedUpdate({
          instanceId: row.instanceId,
          driver: row.driver,
          targetVersion: advisory.targetVersion,
        })
      : null
    : advisory.isReinstall || canUpdateFromSettings(live)
      ? Msg.PressedUpdate({ instanceId: row.instanceId, driver: row.driver, targetVersion: null })
      : null;

const updateProgressOf = (m: M, live: ProviderVersionFacts | undefined, updating: boolean) =>
  updating
    ? ((live?.updateState?.status === "queued" || live?.updateState?.status === "running"
        ? live.updateState.message
        : null) ?? m(msg("Starting update")))
    : null;

/** apps/web's ProviderVersionUpdateAction: the button, then its progress or problem line. */
const VersionUpdateAction = (
  h: H,
  m: M,
  options: {
    readonly advisory: ProviderAdvisory;
    readonly updating: boolean;
    readonly progress: string | null;
    readonly problem: string | null;
    readonly stretch: boolean;
    readonly onRun: ProvidersMessage;
  },
) => [
  Button(h, {
    variant: "outline",
    size: "xs",
    disabled: options.updating,
    onPress: options.onRun,
  })
    .class(options.stretch ? "w-full" : "w-fit")
    .children(
      options.updating ? Spinner(h, { resolve: m }) : LucideIcon(h, Download),
      options.updating
        ? m(msg("Updating"))
        : options.advisory.targetVersion
          ? m(
              msg`Install ${{ version: providerVersionLabel(options.advisory.targetVersion) ?? options.advisory.targetVersion }}`,
            )
          : options.advisory.isReinstall
            ? m(msg("Reinstall"))
            : m(msg("Update now")),
    ),
  options.progress || options.problem
    ? h.p
        .attr("aria-live", "polite")
        .class(
          "text-xs leading-snug [overflow-wrap:anywhere]",
          options.problem && !options.progress ? "text-warning" : "text-muted-foreground",
        )
        .children(options.progress ?? options.problem)
    : null,
];

/** apps/web's version advisory icon: a popover with the advisory, the update and its command. */
const AdvisoryPopover = (
  h: H,
  m: M,
  options: {
    readonly row: AgentsProviderRow;
    readonly live: ProviderVersionFacts | undefined;
    readonly advisory: ProviderAdvisory;
    readonly updating: boolean;
    readonly mode: "list" | "editor";
    readonly openKey: string | null;
  },
) => {
  const { row, live, advisory, updating, mode } = options;
  const key = `${row.instanceId}:${mode}`;
  const open = options.openKey === key;
  const progress = updateProgressOf(m, live, updating);
  const problem = updating ? null : providerUpdateProblem(live);
  const action = advisoryAction(row, live, advisory);
  const status = progress ? m(msg("Updating")) : advisory.title;
  return Popover.Root(h, {
    key: `advisory-${key}`,
    props: { open, side: "bottom", align: "end" },
    onEmit: Popover.events(h, {
      onOpen: () => Msg.ToggledAdvisory({ key, open: true }),
      onClose: () => Msg.ToggledAdvisory({ key, open: false }),
    }),
    view: (popover) =>
      h.span
        .class(
          mode === "list" ? "pointer-events-auto relative inline-flex shrink-0" : "inline-flex",
        )
        .children(
          Tooltip.Trigger(h, {
            key: `advisory-tip-${key}`,
            label: status,
            render: (trigger) =>
              Button(h, {
                variant: "ghost-muted",
                size: mode === "list" ? "icon-micro" : "icon-xs",
                element: popover.trigger({ element: trigger(h.button) }),
              })
                .attr("aria-label", m(msg`${{ status }}, view details`))
                .children(
                  progress
                    ? Spinner(h, { resolve: m, tone: "muted", size: mode === "list" ? 12 : 14 })
                    : h.span
                        .class("inline-flex", advisory.isWarning ? "text-warning" : "")
                        .children(
                          LucideIcon(h, advisory.isWarning ? TriangleAlert : CircleArrowUp, {
                            size: 14,
                          }),
                        ),
                ),
          }),
          Popover.Content(h, popover, {
            popupClass: "w-80",
            children: [
              h.div
                .attr("aria-label", advisory.title)
                .class("grid min-w-0 gap-3")
                .children(
                  h.div
                    .class("grid gap-0.5")
                    .children(
                      h.p
                        .class("text-sm font-semibold leading-tight text-foreground")
                        .children(advisory.title),
                      h.p
                        .class(
                          "text-xs leading-snug [overflow-wrap:anywhere]",
                          advisory.emphasis === "strong" ? "text-warning" : "text-muted-foreground",
                        )
                        .children(advisory.detail),
                    ),
                  action === null
                    ? null
                    : VersionUpdateAction(h, m, {
                        advisory,
                        updating,
                        progress,
                        problem,
                        stretch: true,
                        onRun: action,
                      }),
                  action !== null && advisory.updateCommand
                    ? h.div
                        .class(
                          "flex items-center gap-2 text-3xs font-medium uppercase tracking-wider text-muted-foreground",
                        )
                        .children(
                          h.span.attr("aria-hidden", "true").class("h-px flex-1 bg-border"),
                          m(msg("or, update manually using")),
                          h.span.attr("aria-hidden", "true").class("h-px flex-1 bg-border"),
                        )
                    : null,
                  advisory.updateCommand
                    ? h.div
                        .class(
                          "flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2",
                        )
                        .children(
                          h.code
                            .class("min-w-0 flex-1 truncate font-mono text-2xs text-foreground")
                            .children(advisory.updateCommand),
                          Tooltip.Trigger(h, {
                            key: `copy-update-${key}`,
                            label: m(msg("Copy command")),
                            render: (trigger) =>
                              Button(h, {
                                variant: "ghost-muted",
                                size: "icon-xs",
                                element: trigger(h.button),
                                onPress: Msg.PressedCopyUpdateCommand({
                                  provider: row.displayName,
                                  command: advisory.updateCommand ?? "",
                                }),
                              })
                                .class("shrink-0")
                                .attr("aria-label", m(msg("Copy update command")))
                                .children(LucideIcon(h, Copy, { size: 12 })),
                          }),
                        )
                    : null,
                ),
            ],
          }),
        ),
  });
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

/** apps/web's statusDiagnostic: a compatibility problem's full message, behind its short label. */
const statusDiagnostic = (
  row: AgentsProviderRow,
  live: ProviderVersionFacts | undefined,
  detail: string | null,
) => {
  const key = providerStatusKey(row);
  const compatibility = row.enabled ? live?.compatibilityAdvisory?.status : undefined;
  return compatibility !== undefined &&
    compatibility !== "supported" &&
    compatibility !== "unknown" &&
    (key === "warning" || key === "error")
    ? detail
    : null;
};

/** apps/web's ProviderStatusDiagnostic: the status line is the tooltip's focusable trigger. */
const StatusDiagnostic = (
  h: H,
  options: {
    readonly key: string;
    readonly detail: string | null;
    readonly className: string;
    /** The list row's line sits inside a span, so it stays phrasing content. */
    readonly inline?: boolean;
    readonly children: View.Content<ProvidersMessage>;
  },
) =>
  options.detail === null
    ? (options.inline ? h.span : h.div).class(options.className).children(options.children)
    : Tooltip.Trigger(h, {
        key: options.key,
        label: options.detail,
        render: (trigger) =>
          trigger(h.button.attr("type", "button"))
            .class(
              options.className,
              "cursor-default text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )
            .children(options.children),
      });

const StatusRow = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  live: ProviderVersionFacts | undefined,
  updating: boolean,
) => {
  const summary = providerSummary(row, m);
  const advisory = providerAdvisory(live, row.enabled, m);
  const action = advisory === null ? null : advisoryAction(row, live, advisory);
  const key = providerStatusKey(row);
  const needsAttention = key === "warning" || key === "error";
  const detail = inlineStatusDetail(m, row, live, summary.detail);
  const restartNotice = row.enabled && !updating ? providerRestartNotice(live) : null;
  const detailNode = detail
    ? h.span.class("min-w-0 [overflow-wrap:anywhere]").children(`· ${detail}`)
    : null;
  return Settings.Row(h, {
    title: m(msg("Status")),
    status: [
      StatusDiagnostic(h, {
        key: `status-diagnostic-${row.instanceId}`,
        detail: statusDiagnostic(row, live, summary.detail),
        className: "flex min-w-0 flex-wrap items-baseline gap-x-1.5",
        // `contents` keeps the row's wrapping layout on the parts inside.
        children: h.span
          .class("contents")
          .children(
            row.enabled && row.live?.authStatus === "authenticated" && row.live.authEmail
              ? [
                  needsAttention ? StatusDot(h, row) : null,
                  h.span
                    .class("min-w-0 max-w-full")
                    .children(m(msg`Authenticated as ${{ email: row.live.authEmail }}`)),
                  row.live.authLabel ? h.span.children(`· ${row.live.authLabel}`) : null,
                  detailNode,
                ]
              : [StatusDot(h, row), h.span.children(summary.headline), detailNode],
          ),
      }),
      restartNotice
        ? h.p
            .attr("aria-live", "polite")
            .class("text-xs leading-snug [overflow-wrap:anywhere]")
            .children(restartNotice)
        : null,
      advisory !== null && action !== null
        ? h.div.class("flex flex-wrap items-center gap-2 pt-1").children(
            VersionUpdateAction(h, m, {
              advisory,
              updating,
              progress: updateProgressOf(m, live, updating),
              problem: updating ? null : providerUpdateProblem(live),
              stretch: false,
              onRun: action,
            }),
          )
        : null,
    ],
  });
};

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

const IdentityRows = (h: H, m: M, row: AgentsProviderRow) => [
  Settings.Row(h, {
    title: m(msg("Display name")),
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
  readsUsage(row.driver)
    ? Settings.Row(h, {
        title: m(msg("Usage access")),
        description: usageAccessReadsText(row.driver, m),
        control: Switch(h, {
          checked: row.instance.usageAccess === "allowed",
          label: m(msg`Usage access for ${{ provider: row.displayName }}`),
          onCheckedChange: (allowed) =>
            Msg.ToggledUsageAccess({ instanceId: row.instanceId, allowed }),
        }),
      })
    : null,
];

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
) => {
  const pushedModels = pushed?.models;
  const version = providerVersionLabel(row.live?.version);
  const updating = model.updating.includes(row.instanceId) || isProviderUpdateRunning(row);
  const advisory = providerAdvisory(live, row.enabled, m);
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
  const locks = managedLocks(settings?.managedPolicy ?? null, row.driver, m);
  const codexManaged =
    row.driver === "codex" && configValue(row.instance.config, "setupMode") === "managed";
  // apps/web's setup slot: Antigravity and managed Codex get their own setup, others sign in.
  const setupRows = [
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
            allowExistingCli: true,
          },
          onEmit: (event) =>
            event._tag === "RequestedExistingCli"
              ? Msg.ChangedCodexSetupMode({ instanceId: row.instanceId, mode: "existing" })
              : undefined,
        })
      : null,
    // apps/web's ProviderSetupSection: Antigravity, and any agent the server can install itself.
    ...(row.driver === "antigravity" || (!codexManaged && row.live?.canInstall === true)
      ? [MachineRow(h, m, row, environment.environmentLabel, true), InstallRow(h, m, row, model)]
      : []),
    !codexManaged &&
    row.live &&
    (row.live.canAuthenticate || (row.driver === "acpRegistry" && row.live.installed))
      ? AccountRow(h, m, row, model, environment.environmentLabel)
      : null,
    ...EnvironmentFields(h, m, row, environment, model, locks),
  ].filter((entry) => entry !== null);
  const fields = runtimeFields(row.definition, row.instance.config, m);
  return h.div.class("space-y-6 py-4").children(
    Settings.Section(h, {
      title: row.displayName,
      icon: RowIcon(h, row),
      headerAction: [
        row.definition?.badgeLabel
          ? Badge(h, { variant: "warning", size: "sm" }).children(row.definition.badgeLabel)
          : null,
        version ? h.code.class("text-xs text-muted-foreground").children(version) : null,
        advisory
          ? AdvisoryPopover(h, m, {
              row,
              live,
              advisory,
              updating,
              mode: "editor",
              openKey: model.advisoryOpen,
            })
          : null,
        row.isDirty
          ? Button(h, {
              variant: "ghost-muted",
              size: "icon-xs",
              onPress: Msg.PressedReset({ instanceId: row.instanceId }),
            })
              .attr(
                "aria-label",
                m(msg`Reset ${{ provider: row.driverLabel }} provider settings to default`),
              )
              .children(Icons.rotateCcw(h, 12))
          : null,
        row.isDefault
          ? null
          : Button(h, {
              variant: "ghost-destructive",
              size: "icon-xs",
              onPress: Msg.PressedDelete({ instanceId: row.instanceId }),
            })
              .attr("aria-label", m(msg`Delete instance ${{ instanceId: row.instanceId }}`))
              .children(Icons.trash(h, 12)),
      ],
      children: [
        removal
          ? Alert(h, { variant: "error", size: "sm" })
              .attr("role", "alertdialog")
              .attr("aria-label", m(msg("Confirm removal")))
              .class("m-2 flex flex-wrap items-center justify-between gap-2")
              .children(
                h.span
                  .class("flex min-w-0 flex-col gap-0.5")
                  .children(
                    h.span.class("text-foreground").children(removalPrompt?.question ?? ""),
                    h.span
                      .class("text-muted-foreground")
                      .children(removalPrompt?.consequence ?? ""),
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
              )
          : null,
        StatusRow(h, m, row, live, updating),
        ...IdentityRows(h, m, row),
      ],
    }),
    setupRows.length > 0
      ? Settings.Section(h, { title: m(msg("Setup")), children: setupRows })
      : null,
    row.definition === undefined
      ? Settings.Section(h, {
          title: m(msg("Runtime")),
          children: [
            Settings.Note(h).children(
              m(
                msg`This instance uses ${{ driver: row.driver }}, which is not available in this build. Its configuration is preserved.`,
              ),
            ),
          ],
        })
      : codexManaged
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
        : fields.length > 0 || showsCommandArguments(row.definition, row.instance.config)
          ? Settings.Section(h, {
              title: m(msg("Runtime")),
              children: RuntimeFields(h, m, row, environment, model, locks),
            })
          : null,
    Settings.Section(h, {
      title: m(msg("Environment")),
      children: [VariablesEditor(h, m, row, environment, model, locks)],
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
  advisoryOpen: null,
  confirmSignOut: null,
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
    acpResults: {
      query: SearchAcpRegistry,
      debounce: "300 millis",
      args: ({ model }) =>
        model.adding && model.addShowMore ? { query: model.acpQuery } : undefined,
    },
  },
  restore: restoreProvidersSettings,
});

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
  SaveAgentsSettings.layer,
  SaveServerSettings.layer,
  PrepareAcpAgent.layer,
  UninstallAcpManagedBinary.layer,
  GetTextGeneratorModels.layer,
  LiveProviderUpdateMachines.layer,
  UpdateAllProviders.layer,
] as const;

/** The page without its Layers, for the settings content that provides them. */
export const ProvidersSettingsNoDeps = ProvidersSettingsDefinition.make({
  init: ({ props }) => ({
    selectedInstanceId: props.instanceId ?? null,
    refreshing: false,
    updating: [],
    updatingAll: false,
    advisoryOpen: null,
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
    addShowMore: false,
    addAttempted: false,
    addAccentColor: "",
    addConfig: {},
    addDrafts: {},
    addAcpMode: null,
    addAcpAgent: null,
    addSaving: false,
    addCreatedInstanceId: null,
    addSignIn: false,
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
    overrideProjectId: null,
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
    ToggledProviderEnabled: ($, { instanceId, enabled }) =>
      withRow($, instanceId, (row) => $.run(upsert(row, { ...row.instance, enabled }))),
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
    CompletedRefresh: ($, { error, stamp }) =>
      $.evolve({
        refreshing: false,
        error,
        manualRefresh: (current) => stamp ?? current,
      }),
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
    ToggledAdvisory: ($, { key, open }) =>
      open
        ? $.evolve({ advisoryOpen: key })
        : $.model.advisoryOpen === key
          ? $.evolve({ advisoryOpen: null })
          : $.model,
    PressedCopyUpdateCommand: ($, { provider, command }) =>
      $.run(CopyUpdateCommand.make({ command, provider })),
    CopiedUpdateCommand: ($, { provider }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "provider-update-command-copied",
          variant: "success",
          title: m(msg`${{ provider }} update command copied`),
          description: m(msg("Run it in a terminal when you are ready to update.")),
        }),
      );
    },
    FailedCopyUpdateCommand: ($, { provider, message }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "provider-update-command-copy-failed",
          variant: "error",
          title: m(msg`Could not copy ${{ provider }} update command`),
          description: message,
        }),
      );
    },
    ChangedDisplayName: ($, { instanceId, value }) =>
      withRow($, instanceId, (row) =>
        (row.instance.displayName ?? "") !== value.trim()
          ? $.run(upsert(row, withDisplayName(row.instance, value)))
          : $.model,
      ),
    ChangedAccentColor: ($, { instanceId, value }) =>
      withRow($, instanceId, (row) => $.run(upsert(row, withAccentColor(row.instance, value)))),
    PressedClearAccentColor: ($, { instanceId }) =>
      withRow($, instanceId, (row) => $.run(upsert(row, withAccentColor(row.instance, undefined)))),
    ToggledUsageAccess: ($, { instanceId, allowed }) =>
      withRow($, instanceId, (row) =>
        $.run(upsert(row, { ...row.instance, usageAccess: allowed ? "allowed" : "denied" })),
      ),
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
    PressedDelete: ($, { instanceId }) => $.evolve({ removal: { instanceId, kind: "delete" } }),
    PressedReset: ($, { instanceId }) => $.evolve({ removal: { instanceId, kind: "reset" } }),
    PressedCancelRemoval: ($) => $.evolve({ removal: null }),
    PressedConfirmRemoval: ($) => {
      const removal = $.model.removal;
      if (removal === null) return $.model;
      const row = rowOf(environmentOf($.queries), removal.instanceId);
      const step = $.evolve({
        removal: null,
        selectedInstanceId: (selected) =>
          removal.kind === "delete" && selected === removal.instanceId ? null : selected,
      }).run(mutate({ operation: "remove", instanceId: removal.instanceId }));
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
    CompletedUninstallAcp: ($, { error }) =>
      error === null
        ? $.model
        : $.evolve({
            error: `${messagesFor($.reads.i18n.locale)(msg("Provider deleted, but managed files remain"))}. ${error}`,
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
        authPending: instanceId,
        authWatching: instanceId,
        terminalError: ({ [instanceId]: _cleared, ...rest }) => rest,
      }).run(
        authStep("start", instanceId, undefined, {
          methodId: $.model.authMethod[instanceId] || null,
        }),
      ),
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
    ChangedCodexSetupMode: ($, { instanceId, mode }) =>
      withRow($, instanceId, (row) =>
        $.run(
          upsert(row, {
            ...withConfigValue(row.instance, "setupMode", mode, { clearWhenEmpty: "persist" }),
            enabled: true,
          }),
        ),
      ),
    ChangedOverrideProject: ($, { projectId }) => $.evolve({ overrideProjectId: projectId }),
    ChangedProjectOverride: ($, { instanceId, value }) => {
      const settings = providerSettingsOf($.queries.settings);
      const projectId = $.model.overrideProjectId ?? $.props.projects[0]?.id;
      if (settings === null || projectId === undefined) return $.model;
      return $.run(
        saveSettings(
          overridePatch(
            settings,
            projectId,
            instanceId,
            value === "inherit" ? undefined : value === "on",
          ) as Parameters<typeof saveSettings>[0],
        ),
      );
    },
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
        addShowMore: false,
        addAttempted: false,
        addAccentColor: "",
        addConfig: {},
        addDrafts: {},
        addAcpMode: null,
        addAcpAgent: null,
        addSaving: false,
        addCreatedInstanceId: null,
        addSignIn: false,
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
            addCreatedInstanceId: null,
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
      }),
    PressedAcpLocal: ($) =>
      $.evolve({
        ...switchAddDriver($.model, ACP_REGISTRY_DRIVER),
        addAcpMode: "local",
        addAcpAgent: null,
        addConfig: LOCAL_ACP_DRAFT,
        addLabel: messagesFor($.reads.i18n.locale)(msg("Local ACP")),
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
    PressedAcpSearchRegistry: ($) => $.evolve({ addAcpMode: null, addAttempted: false }),
    ChangedAddLabel: ($, { value }) => $.evolve({ addLabel: value }),
    ChangedAddInstanceId: ($, { value }) => $.evolve({ addInstanceId: value }),
    ToggledAddShowMore: ($) => $.evolve({ addShowMore: !$.model.addShowMore }),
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
      if (model.addSaving || model.acpPreparing !== null || model.addCreatedInstanceId !== null) {
        return model;
      }
      const m = messagesFor($.reads.i18n.locale);
      const environment = environmentOf($.queries);
      const navigation = resolveAddNavigation(model.addStep, step, addWizardSteps(model).length, {
        selectionError: acpSelectionError(model, m),
        instanceIdError:
          environment === null
            ? null
            : addDialogInstanceIdError(m, addInstanceIdOf(model, environment), environment),
      });
      if (navigation.kind === "blocked") {
        return $.evolve({ addStep: navigation.step, addAttempted: true });
      }
      if (!savesBeforeLastStep(model) || navigation.step !== 2) {
        return $.evolve({ addStep: navigation.step });
      }
      const plan = planCreateProvider(model, environment, m);
      return plan.kind === "blocked"
        ? $.evolve({ addStep: plan.step, addAttempted: true })
        : $.evolve({ addSaving: true, addAttempted: true }).run(createProvider(plan));
    },
    // apps/web's Sign in to Codex: saves the instance, then moves on to its sign-in.
    PressedSignInToCodex: ($) => {
      const model = $.model;
      if (model.addSaving || model.addCreatedInstanceId !== null) return model;
      const plan = planCreateProvider(
        model,
        environmentOf($.queries),
        messagesFor($.reads.i18n.locale),
      );
      return plan.kind === "blocked"
        ? $.evolve({ addStep: plan.step, addAttempted: true })
        : $.evolve({ addSaving: true, addAttempted: true, addSignIn: true }).run(
            createProvider(plan),
          );
    },
    PressedCreateProvider: ($) => {
      const model = $.model;
      if (model.addSaving || model.addCreatedInstanceId !== null) return model;
      const plan = planCreateProvider(
        model,
        environmentOf($.queries),
        messagesFor($.reads.i18n.locale),
      );
      return plan.kind === "blocked"
        ? $.evolve({ addStep: plan.step, addAttempted: true })
        : $.evolve({ addSaving: true, addAttempted: true }).run(createProvider(plan));
    },
    CompletedCreateProvider: ($, { instanceId, error }) => {
      const m = messagesFor($.reads.i18n.locale);
      if (error !== null) {
        return $.evolve({ addSaving: false, addSignIn: false }).send(
          Toast.Owner,
          Toast.add({
            id: "provider-instance-add-failed",
            variant: "error",
            title: m(msg("Could not add provider instance")),
            description: error,
          }),
        );
      }
      if (savesBeforeLastStep($.model) || $.model.addSignIn) {
        return $.evolve({
          addSaving: false,
          addSignIn: false,
          addCreatedInstanceId: instanceId,
          addStep: 2,
          selectedInstanceId: instanceId,
          authPending: instanceId,
        }).run(runAuth("read", instanceId, undefined));
      }
      return $.evolve({ adding: false, addSaving: false, selectedInstanceId: instanceId }).send(
        Toast.Owner,
        Toast.add({
          id: "provider-instance-added",
          variant: "success",
          title: m(msg("Provider instance added")),
          description: m(
            msg`${{ provider: driverLabelOf($.model.addDriver) }} instance '${{ instanceId }}' was added.`,
          ),
        }),
      );
    },
    ChangedAcpQuery: ($, { value }) => $.evolve({ acpQuery: value, acpPrepareError: null }),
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
        return $.evolve({ acpPreparing: null, acpPrepareError: error });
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
    model.installWatching === null
      ? null
      : Subscription.make(
          `provider-install:${model.installWatching}`,
          Stream.unwrap(
            Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) => {
              const instanceId = model.installWatching!;
              return api.providerInstallUpdates(instanceId).pipe(
                Stream.map((state) => Msg.ReceivedInstallState({ instanceId, state })),
                Stream.catch(() => Stream.empty),
              );
            }),
          ),
        ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const settings = providerSettingsOf(h.queries.settings);
    const projects = h.props.projects.map((project) => ({ id: project.id, title: project.title }));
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
            return Settings.Section(h, {
              id: "providers",
              title: m(msg("Providers")),
              titleAction: canAdd
                ? Tooltip.Trigger(h, {
                    key: "add-provider-tip",
                    label: m(msg("Add provider")),
                    render: (trigger) =>
                      Button(h, {
                        variant: "ghost-muted",
                        size: "icon-xs",
                        element: trigger(h.button),
                        onPress: Msg.PressedAddProvider(),
                      })
                        .attr("aria-label", m(msg("Add provider")))
                        .children(LucideIcon(h, Plus)),
                  })
                : undefined,
              headerAction: h.div.class("-me-2 flex min-w-0 items-center gap-2").children(
                UpdateAllButton(h, m, h.queries.updateMachines, model.updatingAll),
                Tooltip.Trigger(h, {
                  key: "refresh-providers-tip",
                  label: m(msg("Refresh provider status")),
                  render: (trigger) =>
                    Button(h, {
                      variant: "ghost-muted",
                      size: "xs",
                      element: trigger(h.button),
                      disabled: model.refreshing,
                      onPress: Msg.PressedRefresh(),
                    })
                      .attr("aria-busy", model.refreshing ? "true" : "false")
                      .children(
                        h.span
                          .class(model.refreshing ? "inline-flex animate-spin" : "inline-flex")
                          .children(LucideIcon(h, RefreshCw)),
                        h.span.class("sr-only").children(m(msg("Refresh provider status"))),
                        h.span
                          .class("hidden min-w-0 truncate sm:inline")
                          .children(
                            model.refreshing
                              ? m(msg("Refreshing providers"))
                              : LastChecked(
                                  h,
                                  m,
                                  shownCheckedAt(environment, model.manualRefresh),
                                  Math.max(model.nowMs, appClockMs(h.reads.now)),
                                ),
                          ),
                      ),
                }),
              ),
              children: [
                policy
                  ? h.p
                      .class("px-3 py-2 text-xs text-muted-foreground sm:px-4")
                      .children(m(msg`Managed by ${{ organization: policy.organization }}.`))
                  : null,
                h.div.class(PROVIDER_LIST_CLASS).children(
                  h.div.class(PROVIDER_RAIL_CLASS).children(
                    h.div
                      .attr("data-provider-list", "")
                      .class(
                        "divide-y divide-border/50 overscroll-auto [scrollbar-width:none] @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-1 @min-[48rem]/providers:overflow-y-auto [&::-webkit-scrollbar]:hidden",
                      )
                      .children(
                        rows.map((row) =>
                          ListRow(
                            h,
                            m,
                            row,
                            selected?.instanceId === row.instanceId,
                            model.updating.includes(row.instanceId) || isProviderUpdateRunning(row),
                            !row.enabled && !driverAllowed(policy, row.driver),
                            liveProviderOf(h.queries.config, row),
                            model.advisoryOpen,
                          ),
                        ),
                        !canAdd
                          ? null
                          : h.button
                              .attr("type", "button")
                              .class(
                                "flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground sm:px-4",
                              )
                              .on("click", Msg.PressedAddProvider())
                              .children(LucideIcon(h, Plus), m(msg("Add provider"))),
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
                            AsyncResult.isSuccess(h.queries.config)
                              ? h.queries.config.value.providers.find(
                                  (provider) => provider.instanceId === selected.instanceId,
                                )
                              : undefined,
                          )
                        : h.div
                            .class("p-6 text-sm text-muted-foreground")
                            .children(
                              model.selectedInstanceId !== null
                                ? m(
                                    msg(
                                      "This provider instance is no longer available on this device.",
                                    ),
                                  )
                                : m(msg("No providers configured.")),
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
