import { Command, Component, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  ClientServerSettingsPatch,
  isSecretReference,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInstanceMutation,
  type ProjectId,
  type ProviderInstanceConfig,
  type SecretReference,
} from "@t3tools/contracts";
import { CircleArrowUp, Plus, RefreshCw, TriangleAlert } from "lucide";
import * as Effect from "effect/Effect";
import * as EffectRecord from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { formatRelativeTime, msUntilRelativeTimeChange } from "../../lib/time.ts";
import { messagesFor } from "../../i18n/messages.ts";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { Icons } from "../Icons.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import {
  AccountRow,
  CodexSetupRow,
  CommitInput,
  EnvironmentFields,
  InstallRow,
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
  addDialogInstanceIdError,
  nextInstanceId,
  providerStatusKey,
  providerSummary,
  providerVersionLabel,
  providerVersionPresentation,
  runtimeFields,
  showsCommandArguments,
  STATUS_DOT_CLASS,
  withAccentColor,
  withConfigValue,
  withCustomModels,
  withDisplayName,
  withEnvironmentField,
  withGenericVariables,
  type AgentsProviderRow,
  type AgentsVariable,
} from "./AgentsProviderLogic.ts";
import {
  AcpSessionsSettings,
  AgentsProviderSectionsLayers,
  ProviderAdvancedSettings,
  TextGeneratorsSettings,
  UsageSourcesSettings,
} from "./AgentsProviderSections.ts";
import { GetAcpSessions } from "../../queries/settings/GetAcpSessions.ts";
import { GetTextGeneratorModels } from "../../queries/settings/GetTextGeneratorModels.ts";
import { GetAgentsProviderSettings } from "../../queries/settings/GetAgentsProviderSettings.ts";
import { SearchAcpRegistry } from "../../queries/settings/SearchAcpRegistry.ts";
import type { AgentsProviderSettings } from "../../domain/settings/AgentsProvidersModel.ts";
import {
  ProvidersSettingsMessage,
  ProvidersSettingsModel,
  type ProvidersSettingsMessage as ProvidersMessage,
} from "./AgentsProvidersState.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { AgentsBanner, MONO_SLOT, MonoText } from "./AgentsSettingsUi.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { PROVIDER_PRESENTATION } from "../usage/usagePresentation.ts";
import { usageAccessReadsText } from "../usage/UsageAccess.ts";
import {
  ACP_REGISTRY_DRIVER,
  ADD_STEPS,
  ADDABLE_DRIVERS,
  AddProviderDialog,
  addInstanceIdOf,
  chatGptAccountLabel,
  driverLabelOf,
  WIZARD_DRIVERS,
} from "./AgentsProviderAddDialog.ts";
import {
  acpSelectionError,
  draftConfig,
  invalidDraftField,
  LOCAL_ACP_DRAFT,
} from "./AgentsProviderAddSteps.ts";
import {
  Alert,
  Badge,
  Button,
  LucideIcon,
  Settings,
  Skeleton,
  Switch,
  Tooltip,
  buttonClass,
} from "../../ui/index.ts";
import { agentsResult } from "./agentsResult.ts";
import {
  AgentsAuthState,
  AgentsEnvironmentTag,
  AgentsSettingsPatch,
  type AgentsEnvironment,
} from "../../domain/settings/AgentsModel.ts";
import { AgentsInstallState } from "../../domain/settings/AgentsProvidersModel.ts";
import * as Schema from "effect/Schema";

export { ProvidersSettingsMessage, ProvidersSettingsModel };

type H = Html.H<ProvidersMessage>;
const ProviderAuthAction = Schema.Literals(["read", "start", "accept", "cancel", "logout"]);
const ProviderAuthStep = Schema.Literals(["start", "credentials", "complete", "removeMethod"]);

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

class RefreshProviders extends Command.Service<RefreshProviders>()(
  "settings/ProvidersSettings/RefreshProviders",
  {
    args: { instanceId: Schema.NullOr(ProviderInstanceId) },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ instanceId }) => api.refreshProviders(instanceId).pipe(Effect.asVoid);
    }),
  );
}

class UpdateProvider extends Command.Service<UpdateProvider>()(
  "settings/ProvidersSettings/UpdateProvider",
  {
    args: { driver: Schema.String, instanceId: ProviderInstanceId },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) => api.updateProvider(input).pipe(Effect.asVoid);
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
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ agentId }) => api.prepareAcpAgent(agentId).pipe(Effect.asVoid);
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

const environmentOf = (
  result: AsyncResult.AsyncResult<AgentsEnvironment, SettingsAgentsApi.SettingsAgentsError>,
) => (AsyncResult.isSuccess(result) ? result.value : null);

const providerSettingsOf = (
  result: AsyncResult.AsyncResult<AgentsProviderSettings, SettingsAgentsApi.SettingsAgentsError>,
) => (AsyncResult.isSuccess(result) ? result.value : null);

const rowOf = (environment: AgentsEnvironment | null, instanceId: ProviderInstanceId) =>
  environment === null
    ? undefined
    : buildProviderRows(environment).find((row) => row.instanceId === instanceId);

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
  step: "start" | "credentials" | "complete" | "removeMethod",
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

const secretSlot = (instanceId: ProviderInstanceId, target: string, key: string) =>
  `${instanceId}:${target}:${key}`;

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
  const field = row.definition?.environmentFields?.find((entry) => entry.name === key);
  return withEnvironmentField(row.instance, { name: key, sensitive: field?.sensitive }, value);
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
) => {
  const summary = providerSummary(row, m);
  const version = providerVersionLabel(row.live?.version);
  const advisory = providerVersionPresentation(row, m);
  const key = providerStatusKey(row);
  const needsAttention = key === "warning" || key === "error";
  return h.div
    .key(row.instanceId)
    .attr("data-slot", "settings-row")
    .class(
      "group relative flex min-h-18 items-center gap-3 px-3 py-3 transition-colors sm:px-4",
      selected ? "bg-foreground/[0.06]" : "hover:bg-muted/25",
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
                .children(row.displayName),
              version
                ? h.code
                    .class("max-w-24 shrink-0 truncate text-xs text-muted-foreground")
                    .children(version)
                : null,
              advisory
                ? h.span
                    .attr("title", advisory.title)
                    .class(
                      "pointer-events-auto relative inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground",
                      row.live?.compatibilityStatus ? "text-warning" : "",
                    )
                    .children(
                      LucideIcon(h, row.live?.compatibilityStatus ? TriangleAlert : CircleArrowUp, {
                        size: 14,
                        label: advisory.title,
                      }),
                    )
                : null,
            ),
            h.span
              .class(
                "mt-0.5 flex items-start gap-1.5 text-xs leading-normal text-muted-foreground/80",
              )
              .children(
                updating ? null : StatusDot(h, row),
                h.span
                  .class("line-clamp-2 [overflow-wrap:anywhere]")
                  .children(
                    updating
                      ? m(
                          msg`Updating · ${{ progress: row.live?.updateMessage ?? m(msg("Starting update")) }}`,
                        )
                      : needsAttention && summary.detail
                        ? `${summary.headline} · ${summary.detail}`
                        : summary.headline,
                  ),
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

const lastCheckedAt = (environment: AgentsEnvironment) =>
  environment.providers.reduce<string | null>(
    (newest, provider) =>
      newest === null || provider.checkedAt > newest ? provider.checkedAt : newest,
    null,
  );

/** apps/web's ProviderLastChecked: "Checked 2m ago" from the newest provider check. */
const LastChecked = (h: H, m: M, environment: AgentsEnvironment, nowMs: number) => {
  const checkedAt = lastCheckedAt(environment);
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

const StatusRow = (h: H, m: M, row: AgentsProviderRow, updating: boolean) => {
  const summary = providerSummary(row, m);
  const advisory = providerVersionPresentation(row, m);
  return Settings.Row(h, {
    title: m(msg("Status")),
    status: [
      h.div
        .class("flex min-w-0 flex-wrap items-baseline gap-x-1.5")
        .children(
          StatusDot(h, row),
          row.enabled && row.live?.authStatus === "authenticated" && row.live.authEmail
            ? [
                h.span
                  .class("min-w-0 max-w-full")
                  .children(m(msg`Authenticated as ${{ email: row.live.authEmail }}`)),
                row.live.authLabel ? h.span.children(`· ${row.live.authLabel}`) : null,
              ]
            : h.span.children(summary.headline),
          (providerStatusKey(row) === "warning" || providerStatusKey(row) === "error") &&
            summary.detail
            ? h.span.class("min-w-0 [overflow-wrap:anywhere]").children(`· ${summary.detail}`)
            : null,
        ),
      advisory
        ? h.span
            .class("mt-2 block")
            .children(
              h.span.class("block font-medium text-warning").children(advisory.title),
              h.span.class("block").children(advisory.detail),
              advisory.updateCommand
                ? h.span
                    .class("mt-1 block")
                    .children(
                      m(msg("or, update manually using")),
                      " ",
                      h.code
                        .class("rounded bg-muted px-1 font-mono text-foreground")
                        .children(advisory.updateCommand),
                    )
                : null,
            )
        : null,
      !updating &&
      (row.live?.updateStatus === "failed" || row.live?.updateStatus === "unchanged") &&
      row.live.updateMessage
        ? h.span.class("mt-1 block text-destructive").children(row.live.updateMessage)
        : null,
    ],
    control: advisory?.canUpdate
      ? Button(h, {
          variant: "default",
          size: "compact",
          disabled: updating,
          onPress: Msg.PressedUpdate({ instanceId: row.instanceId, driver: row.driver }),
        }).children(updating ? m(msg("Updating")) : m(msg("Update now")))
      : undefined,
  });
};

/** apps/web's inline ProviderAccentColorPicker: a plus that becomes a swatch once set. */
const AccentColorPicker = (h: H, m: M, row: AgentsProviderRow) =>
  h.span.class("inline-flex shrink-0 items-center gap-0.5").children(
    h.label
      .class(buttonClass({ variant: "ghost-muted", size: "icon-xs" }), "relative overflow-hidden")
      .children(
        row.instance.accentColor
          ? h.span
              .attr("aria-hidden", "true")
              .attr("style", `background:${row.instance.accentColor}`)
              .class("size-3.5 rounded-full ring-1 ring-border")
          : LucideIcon(h, Plus, { size: 14 }),
        h.input
          .attr("type", "color")
          .attr("aria-label", m(msg("Accent color")))
          .class("absolute inset-0 cursor-pointer opacity-0")
          .value(row.instance.accentColor ?? "#888888")
          .on("change", ({ value }) =>
            Msg.ChangedAccentColor({ instanceId: row.instanceId, value }),
          ),
      ),
    row.instance.accentColor
      ? Settings.ResetButton(h, {
          label: m(msg("Reset accent color")),
          onPress: Msg.PressedClearAccentColor({ instanceId: row.instanceId }),
        })
      : null,
  );

const readsUsage = (driver: string) =>
  Object.values(PROVIDER_PRESENTATION).some((presentation) => presentation.driver === driver);

const IdentityRows = (h: H, m: M, row: AgentsProviderRow) => [
  Settings.Row(h, {
    title: m(msg("Display name")),
    control: h.div.class("flex w-full min-w-0 items-center justify-end gap-2 sm:w-auto").children(
      AccentColorPicker(h, m, row),
      CommitInput(h, m, {
        label: m(msg("Display name")),
        value: row.instance.displayName ?? "",
        placeholder: row.driverLabel,
        onCommit: (value) => Msg.ChangedDisplayName({ instanceId: row.instanceId, value }),
      }),
    ),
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
) => {
  const version = providerVersionLabel(row.live?.version);
  const updating = model.updating.includes(row.instanceId) || isProviderUpdateRunning(row);
  const removal = model.removal?.instanceId === row.instanceId ? model.removal : null;
  const locks = managedLocks(settings?.managedPolicy ?? null, row.driver, m);
  const codexManaged =
    row.driver === "codex" && configValue(row.instance.config, "setupMode") === "managed";
  // apps/web's setup slot: Antigravity and managed Codex get their own setup, others sign in.
  const setupRows = [
    codexManaged ? CodexSetupRow(h, m, row) : null,
    row.driver === "antigravity" || codexManaged ? InstallRow(h, m, row, model) : null,
    row.live && (row.live.canAuthenticate || (row.driver === "acpRegistry" && row.live.installed))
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
                  .class("text-foreground")
                  .children(
                    removal.kind === "delete"
                      ? m(msg`Remove the ${{ provider: row.displayName }} provider instance?`)
                      : `${m(msg`Reset the ${{ provider: row.displayName }} provider to its defaults?`)}${
                          row.enabled &&
                          !buildProviderRows({ ...environment, providerInstances: {} }).find(
                            (entry) => entry.instanceId === row.instanceId,
                          )?.enabled
                            ? ` ${m(msg("It will also be turned off."))}`
                            : ""
                        }`,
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
        StatusRow(h, m, row, updating),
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
    row.driver === "acpRegistry" && row.live
      ? AcpSessionsSettings(h, {
          key: row.instanceId,
          props: { environmentId: environment.environmentId, instanceId: row.instanceId, projects },
        })
      : null,
    row.definition === undefined
      ? null
      : Settings.Section(h, {
          title: m(msg("Models")),
          children: [ModelsList(h, m, row, environment, settings, model)],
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
  nowMs: Date.now(),
  authPending: null,
  authWatching: null,
  installWatching: null,
  terminalError: {},
  acpPreparing: null,
  refreshing: false,
  updating: [],
});

const ProvidersSettingsDefinition = Html.component({
  name: "ProvidersSettings",
  props: SettingsSectionProps,
  model: ProvidersSettingsModel,
  message: ProvidersSettingsMessage,
  reads: { i18n: I18n },
  queries: {
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    settings: {
      query: GetAgentsProviderSettings,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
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
    };
  },
  R,
>(
  $: S,
  instanceId: ProviderInstanceId,
  next: (row: AgentsProviderRow, environment: AgentsEnvironment) => R,
): R | S["model"] => {
  const environment = environmentOf($.queries.environment);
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
  GetAcpSessions.layer,
] as const;

/** The page without its Layers, for the settings content that provides them. */
export const ProvidersSettingsNoDeps = ProvidersSettingsDefinition.make({
  init: () => ({
    selectedInstanceId: null,
    refreshing: false,
    updating: [],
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
    addAcpMode: null,
    chatGptAccountName: null,
    chatGptInstanceId: null,
    chatGptCreating: false,
    acpQuery: "",
    acpPreparing: null,
    removal: null,
    secretSource: {},
    variableDraft: null,
    customModelDraft: null,
    modelFilter: "",
    overrideProjectId: null,
    nowMs: Date.now(),
  }),
  update: {
    PressedProvider: ($, { instanceId }) =>
      $.evolve({
        selectedInstanceId: instanceId,
        removal: null,
        variableDraft: null,
        customModelDraft: null,
        modelFilter: "",
      }),
    ToggledProviderEnabled: ($, { instanceId, enabled }) =>
      withRow($, instanceId, (row) => $.run(upsert(row, { ...row.instance, enabled }))),
    PressedRefresh: ($) =>
      $.model.refreshing
        ? $.model
        : $.evolve({ refreshing: true }).run(
            RefreshProviders.make({ instanceId: null }).pipe(
              agentsResult((error) => Msg.CompletedRefresh({ error })),
            ),
          ),
    CompletedRefresh: ($, { error }) => $.evolve({ refreshing: false, error }),
    PressedUpdate: ($, { instanceId, driver }) =>
      $.model.updating.includes(instanceId)
        ? $.model
        : $.evolve({ updating: (ids) => [...ids, instanceId] }).run(
            UpdateProvider.make({ instanceId, driver }).pipe(
              agentsResult((error) => Msg.CompletedUpdate({ instanceId, error })),
            ),
          ),
    CompletedUpdate: ($, { instanceId, error }) =>
      $.evolve({ updating: (ids) => ids.filter((id) => id !== instanceId), error }),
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
      withRow($, instanceId, (row) =>
        $.evolve({
          secretSource: (sources) => {
            const { [secretSlot(instanceId, "config", key)]: _drop, ...rest } = sources;
            return rest;
          },
        }).run(upsert(row, withConfigValue(row.instance, key, ""))),
      ),
    ChangedSecretSource: ($, { instanceId, target, key, providerId }) => {
      const slot = secretSlot(instanceId, target, key);
      const step = $.evolve({ secretSource: (sources) => ({ ...sources, [slot]: providerId }) });
      if (providerId !== null) return step;
      return withRow($, instanceId, (row) => {
        const current =
          target === "config"
            ? configValue(row.instance.config, key)
            : key.startsWith("variable:")
              ? genericVariables(row).find((entry) => `variable:${entry.name}` === key)?.value
              : row.instance.environment?.find((entry) => entry.name === key)?.value;
        return typeof current === "object" && current !== null
          ? step.run(upsert(row, withSecretValue(row, target, key, "")))
          : step;
      });
    },
    ChangedSecretReference: ($, { instanceId, target, key, value }) =>
      withRow($, instanceId, (row, environment) => {
        const slot = secretSlot(instanceId, target, key);
        const current =
          target === "config"
            ? configValue(row.instance.config, key)
            : key.startsWith("variable:")
              ? genericVariables(row).find((entry) => `variable:${entry.name}` === key)?.value
              : row.instance.environment?.find((entry) => entry.name === key)?.value;
        const provider =
          $.model.secretSource[slot] ||
          (isSecretReference(current) ? current.provider : environment.secretProviders[0]?.id);
        if (!provider) return $.model;
        const trimmed = value.trim();
        return $.run(
          upsert(
            row,
            withSecretValue(
              row,
              target,
              key,
              trimmed.length === 0 ? "" : { provider, reference: trimmed },
            ),
          ),
        );
      }),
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
        const field = row.definition?.environmentFields?.find((entry) => entry.name === name);
        return $.run(
          upsert(
            row,
            withEnvironmentField(row.instance, { name, sensitive: field?.sensitive }, value),
          ),
        );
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
          row.definition?.environmentFields?.some((field) => field.name === name)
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
      const row = rowOf(environmentOf($.queries.environment), removal.instanceId);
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
      $.evolve({ customModelDraft: { instanceId, slug: "", name: "" } }),
    ChangedCustomModelSlug: ($, { value }) =>
      $.evolve({
        customModelDraft: (draft) => (draft === null ? null : { ...draft, slug: value }),
      }),
    ChangedCustomModelName: ($, { value }) =>
      $.evolve({
        customModelDraft: (draft) => (draft === null ? null : { ...draft, name: value }),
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
            : (row.live?.models ?? []).some((model) => model.slug === slug)
              ? t(msg("That model is already built in."))
              : slug.length > MAX_CUSTOM_MODEL_LENGTH
                ? t(
                    msg`Model slugs must be ${{ max: MAX_CUSTOM_MODEL_LENGTH }} characters or less.`,
                  )
                : existing.some((model) => model.slug === slug)
                  ? t(msg("That custom model is already saved."))
                  : null;
        if (error !== null) return $.evolve({ error });
        return $.evolve({ customModelDraft: null, error: null }).run(
          upsert(
            row,
            withCustomModels(row.instance, [
              ...existing,
              { slug, name: draft.name.trim() || slug, capabilities: null },
            ]),
          ),
        );
      });
    },
    PressedRemoveCustomModel: ($, { instanceId, slug }) =>
      withRow($, instanceId, (row) =>
        $.run(
          upsert(
            row,
            withCustomModels(
              row.instance,
              customModels(row).filter((model) => model.slug !== slug),
            ),
          ),
        ),
      ),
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
      $.evolve({ authPending: instanceId }).run(runAuth("logout", instanceId, undefined)),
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
    ChangedCallbackUrl: ($, { instanceId, value }) =>
      $.evolve({ callbackUrl: (urls) => ({ ...urls, [instanceId]: Redacted.value(value) }) }),
    PressedSubmitCallbackUrl: ($, { instanceId }) =>
      $.evolve({ authPending: instanceId }).run(
        authStep("complete", instanceId, $.model.auth[instanceId], {
          text: $.model.callbackUrl[instanceId] ?? "",
        }),
      ),
    CompletedProviderAuth: ($, { instanceId, state, error }) =>
      $.evolve({
        authPending: null,
        error,
        auth: (auth) => (state === null ? auth : { ...auth, [instanceId]: state }),
        authWatching: (watching) =>
          state !== null && AUTH_ACTIVE.has(state.phase)
            ? instanceId
            : watching === instanceId
              ? null
              : watching,
        credentialValues: (values) =>
          state !== null && state.interactionType !== "credentials"
            ? { ...values, [instanceId]: {} }
            : values,
      }),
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
        addAcpMode: null,
        chatGptAccountName: null,
        chatGptInstanceId: null,
        acpQuery: "",
      });
    },
    PressedCancelAdd: ($) =>
      $.model.chatGptCreating
        ? $.model
        : $.evolve({ adding: false, chatGptAccountName: null, chatGptInstanceId: null }),
    ChangedAddDriver: ($, { driver }) =>
      $.evolve({
        addDriver: driver,
        addLabel: driverLabelOf(driver),
        addInstanceId: null,
        addAttempted: false,
        addConfig: {},
        addAcpMode: null,
      }),
    ChangedAddAccentColor: ($, { value }) => $.evolve({ addAccentColor: value }),
    PressedClearAddAccentColor: ($) => $.evolve({ addAccentColor: "" }),
    ChangedAddConfigField: ($, { key, value }) =>
      $.evolve({ addConfig: (config) => ({ ...config, [key]: value }) }),
    ToggledAddConfigField: ($, { key, value }) =>
      $.evolve({ addConfig: (config) => ({ ...config, [key]: value }) }),
    PressedAcpManual: ($) =>
      $.evolve({
        addDriver: ACP_REGISTRY_DRIVER,
        addAcpMode: "manual",
        addConfig: {},
        addLabel: "",
        addInstanceId: null,
        addAttempted: false,
      }),
    PressedAcpLocal: ($) =>
      $.evolve({
        addDriver: ACP_REGISTRY_DRIVER,
        addAcpMode: "local",
        addConfig: LOCAL_ACP_DRAFT,
        addLabel: messagesFor($.reads.i18n.locale)(msg("Local ACP")),
        addInstanceId: null,
        addAttempted: false,
      }),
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
      const environment = environmentOf($.queries.environment);
      const name = $.model.chatGptAccountName?.trim() ?? "";
      if (environment === null || name.length === 0) return $.model;
      if ($.model.chatGptCreating || $.model.chatGptInstanceId !== null) return $.model;
      const displayName = chatGptAccountLabel(name);
      const instanceId = nextInstanceId("codex", displayName, environment);
      return $.evolve({ chatGptCreating: true }).run(
        MutateProviderInstance.make({
          mutation: {
            operation: "create",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              displayName,
              enabled: true,
              config: { enabled: true, setupMode: "managed" },
            },
          },
        }).pipe(agentsResult((error) => Msg.CreatedChatGptAccount({ instanceId, error }))),
      );
    },
    // apps/web's AddCodexAccountDialog keeps the dialog open and starts the new account's sign-in.
    CreatedChatGptAccount: ($, { instanceId, error }) =>
      error !== null
        ? $.evolve({ chatGptCreating: false, error })
        : $.evolve({
            chatGptCreating: false,
            chatGptInstanceId: instanceId,
            selectedInstanceId: instanceId,
            authPending: instanceId,
            authWatching: instanceId,
          }).run(authStep("start", instanceId, undefined)),
    ChangedAddStep: ($, { step }) => {
      const environment = environmentOf($.queries.environment);
      if (
        step > $.model.addStep &&
        step >= 1 &&
        acpSelectionError($.model, messagesFor($.reads.i18n.locale)) !== null
      ) {
        return $.evolve({ addStep: 0, addAttempted: true });
      }
      if (environment === null || step <= 1) return $.evolve({ addStep: Math.max(0, step) });
      const error = addDialogInstanceIdError(
        messagesFor($.reads.i18n.locale),
        addInstanceIdOf($.model, environment),
        environment,
      );
      return error === null
        ? $.evolve({ addStep: Math.min(step, ADD_STEPS.length - 1) })
        : $.evolve({ addStep: 1, addAttempted: true });
    },
    PressedCreateProvider: ($) => {
      const environment = environmentOf($.queries.environment);
      if (environment === null) return $.model;
      const typed = addInstanceIdOf($.model, environment);
      if (addDialogInstanceIdError(messagesFor($.reads.i18n.locale), typed, environment)) {
        return $.evolve({ addStep: 1, addAttempted: true });
      }
      if (acpSelectionError($.model, messagesFor($.reads.i18n.locale)) !== null) {
        return $.evolve({ addStep: 0, addAttempted: true });
      }
      const definition = ADDABLE_DRIVERS.find((option) => option.driverKind === $.model.addDriver);
      if (invalidDraftField(definition, $.model.addConfig) !== null) {
        return $.evolve({ addStep: 2, addAttempted: true });
      }
      // addDialogInstanceIdError has checked the typed or derived id.
      const instanceId = ProviderInstanceId.make(typed);
      const label = $.model.addLabel.trim();
      const drafted = draftConfig(definition, $.model.addConfig);
      const config =
        $.model.addDriver === "codex" ? { ...drafted, setupMode: "existing" } : drafted;
      const accentColor = normalizeProviderAccentColor($.model.addAccentColor);
      return $.evolve({ adding: false, selectedInstanceId: instanceId }).run(
        mutate({
          operation: "create",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make($.model.addDriver),
            enabled: true,
            ...(label.length > 0 ? { displayName: label } : {}),
            ...(accentColor ? { accentColor } : {}),
            ...(Object.keys(config).length > 0 ? { config } : {}),
          },
        }),
      );
    },
    ChangedAcpQuery: ($, { value }) => $.evolve({ acpQuery: value }),
    PressedAddAcpAgent: ($, { agentId, name, icon }) =>
      $.model.acpPreparing !== null
        ? $.model
        : $.evolve({ acpPreparing: agentId }).run(
            PrepareAcpAgent.make({ agentId }).pipe(
              agentsResult((error) => Msg.CompletedPrepareAcp({ agentId, name, icon, error })),
            ),
          ),
    CompletedPrepareAcp: ($, { agentId, name, icon, error }) => {
      const environment = environmentOf($.queries.environment);
      if (error !== null || environment === null) return $.evolve({ acpPreparing: null, error });
      const instanceId = nextInstanceId("acpRegistry", name, environment);
      return $.evolve({ acpPreparing: null, adding: false, selectedInstanceId: instanceId }).run(
        mutate({
          operation: "create",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("acpRegistry"),
            enabled: true,
            displayName: name,
            config: {
              agentId,
              distribution: "auto",
              ...(icon?.startsWith("https://") ? { registryIconUrl: icon } : {}),
            },
          },
        }),
      );
    },
    DismissedBanner: ($) => $.evolve({ error: null, notice: null }),
    Ticked: ($, { nowMs }) => $.evolve({ nowMs }),
  },
  subscriptions: ({ model, queries }) => [
    (() => {
      const environment = environmentOf(queries.environment);
      const checkedAt = environment === null ? null : lastCheckedAt(environment);
      return checkedAt === null
        ? null
        : Subscription.make(
            `provider-last-checked:${checkedAt}`,
            Stream.fromEffectRepeat(
              Effect.suspend(() =>
                Effect.sleep(msUntilRelativeTimeChange(checkedAt) ?? 86_400_000),
              ).pipe(Effect.map(() => Msg.Ticked({ nowMs: Date.now() }))),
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
          onSuccess: ({ value: environment }) => {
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
                              : LastChecked(h, m, environment, model.nowMs),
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
                        ? Editor(h, m, selected, environment, settings, model, projects)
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
