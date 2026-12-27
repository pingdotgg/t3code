import { backgroundActivityOverrideSettings } from "@t3tools/client-runtime/provider-advanced";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { isProviderUpdateActive } from "@t3tools/client-runtime/provider-update";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import type { AcpRegistryUrlAuthAction } from "@t3tools/contracts/acpRegistry";
import {
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProviderInstanceEnabled,
  type ServerSettings,
  type ServerSettingsPatch,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import {
  type ModelPreferenceWrite,
  outstandingModelWrites,
  settleModelWrite,
} from "@t3tools/client-runtime/provider-models";
import {
  finishProviderInstanceSave,
  observeProviderInstance,
  rebaseProviderInstance,
  startProviderInstanceSave,
  trackProviderInstance,
} from "@t3tools/client-runtime/provider-instance-saves";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { providerAccountStatus } from "@t3tools/client-runtime/provider-sign-in";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  buildProviderInstanceOverridePatch,
  canManageProviderAccount,
  canWriteProviderOverride,
  classifyProviderEnvironmentAccess,
  deriveProviderInstanceRows,
  planProviderInstanceUpdate,
  type ProviderEnvironmentAccess,
  providerEnvironmentUnavailableText,
  providerInstanceFailureText,
  providerInstanceName,
  type ProviderInstanceSave,
  type ProviderInstanceRow as ProviderInstanceRowModel,
  providerInstanceRemovalPrompt,
  readCodexSetupMode,
  removedInstanceManagedAgent,
  resolveProviderInstanceEnablement,
  resolveRemoteOperateAccess,
  settleProviderInstanceSave,
  withCodexSetupMode,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Result from "effect/Result";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { type ComponentProps, useContext, useRef, useState, type ReactNode } from "react";
import { getMessages, msg, plural, T, useGT, useMessages, Var } from "gt-react";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
  useUpdateEnvironmentSettings,
  useUpdateEnvironmentModelPreferences,
} from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import {
  EMPTY_SERVER_PROVIDERS,
  latestProviderCheckedAt,
  providerLastCheckedAtAtom,
  providerManualRefreshStampAtom,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../../state/server";
import { useEnvironmentSessionState } from "../../state/session";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { ProviderUpdatesAction, UncheckedProvidersNote } from "../ProviderUpdatesAction";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ExpandableText } from "./ExpandableText";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { ProviderInstanceDetail } from "./ProviderInstanceDetail";
import { type ProjectOverrideControl, providerBadgeTexts } from "./ProviderInstanceParts";
import { ProviderInstanceRow } from "./ProviderInstanceRow";
import { useSettingsDetail } from "./SettingsDetail";
import { rememberSettingsListRow, settingsListRowRef } from "./settingsListReturn";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsNote } from "./SettingsNote";
import { useSecretSources } from "./SecretSourceInput";
import { UsageProviderSettings, UsageShownRow } from "./UsageProviderSettings";
import { ProviderSetupSection, useProviderProgramActions } from "./ProviderSetupSection";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { CodexSetupSection, CodexManagedRuntimeFields } from "./CodexSetupSection";
import { providerClients } from "./providerDriverMeta";
import { useSearchableSetting } from "./settingsSearch";
import { durationToSeconds, PROVIDER_HEALTH_INTERVAL_STEP_SECONDS } from "./SettingsPanels.logic";
import {
  PolicyTooltip,
  SettingResetButton,
  SettingsMachineGroupContext,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";

async function confirmProviderInstanceRemoval(
  row: ProviderInstanceRowModel,
  environment: string,
): Promise<boolean> {
  const resolve = await getMessages();
  const { question, consequence } = providerInstanceRemovalPrompt(row, resolve);
  const reach = resolve(msg`This affects every project on ${{ environment }}.`);
  const confirmed = await settlePromise(() =>
    ensureLocalApi().dialogs.confirm(`${question}\n${consequence} ${reach}`, {
      variant: "destructive",
    }),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

function modelListChanges(current: ReadonlyArray<string>, next: ReadonlyArray<string>) {
  const currentSet = new Set(current);
  const nextSet = new Set(next.map((model) => model.trim()).filter(Boolean));
  return [...new Set([...currentSet, ...nextSet])]
    .filter((model) => currentSet.has(model) !== nextSet.has(model))
    .map((model) => ({ model, selected: nextSet.has(model) }));
}

function configuredBinaryPath(config: unknown): string {
  if (config === null || typeof config !== "object" || !("binaryPath" in config)) return "";
  return typeof config.binaryPath === "string" ? config.binaryPath.trim() : "";
}

// Subscribe only in the label so checkedAt updates and manual refreshes do not rerender the panel.
function ProviderLastChecked({
  environmentId,
  isRefreshing,
}: {
  readonly environmentId: EnvironmentId;
  readonly isRefreshing: boolean;
}) {
  const lastCheckedAt = useAtomValue(providerLastCheckedAtAtom(environmentId));
  const lastCheckedRelative = useRelativeTimeState(lastCheckedAt);
  const gt = useGT();

  if (!isRefreshing && lastCheckedRelative.status !== "relative") return gt`Not checked yet`;

  return (
    <span aria-live="polite">
      {isRefreshing || lastCheckedRelative.status !== "relative" ? (
        <T>Checking…</T>
      ) : lastCheckedRelative.suffix ? (
        <T context="the time is an elapsed time such as 5m">
          Checked{" "}
          <span className="tabular-nums">
            <Var>{lastCheckedRelative.value}</Var>
          </span>{" "}
          ago
        </T>
      ) : (
        gt`Checked ${{ time: lastCheckedRelative.value }}`
      )}
    </span>
  );
}

function ProviderSettingsPlaceholder({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  return (
    <SettingsNote id={useSearchableSetting()("providers").id} title={title}>
      <p>{description}</p>
      {children}
    </SettingsNote>
  );
}

function EnvironmentUnavailablePlaceholder({
  environment,
  access,
}: {
  readonly environment: EnvironmentPresentation;
  readonly access: Exclude<ProviderEnvironmentAccess, { kind: "editable" | "read-only" }>;
}) {
  const m = useMessages();
  const { title, description, error } = providerEnvironmentUnavailableText(access, environment, m);
  // Wedged devices can remain here indefinitely; a spinner would continuously repaint.
  return (
    <ProviderSettingsPlaceholder title={title} description={description}>
      {error ? (
        <ExpandableText
          key={environment.environmentId}
          text={error}
          className="font-mono text-xs"
        />
      ) : null}
    </ProviderSettingsPlaceholder>
  );
}

export function ProviderSettingsPanel({
  environmentId,
  instanceId,
  projectIds,
}: {
  readonly environmentId: EnvironmentId;
  /** The open provider, or undefined for the list. */
  readonly instanceId: ProviderInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
}) {
  const gt = useGT();
  const navigate = useNavigate({ from: "/settings/providers" });
  const { environments, isReady } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const router = useRouter();
  const oneOfSeveral = useContext(SettingsMachineGroupContext) !== null;
  const [addOpen, setAddOpen] = useState(false);
  const openInstance = (next: ProviderInstanceId | null) => {
    // A save can finish after the user left for another page.
    if (router.state.location.pathname !== "/settings/providers") return;
    void navigate({
      search: (previous) => {
        // A provider opened from the list of every machine names its own, and gives it back after.
        if (next !== null)
          return { ...previous, instanceId: next, ...(oneOfSeveral ? { environmentId } : {}) };
        return {
          ...previous,
          instanceId: undefined,
          ...(previous.environmentId === undefined
            ? {}
            : { environmentId: undefined, machine: undefined }),
        };
      },
      replace: next === null,
      resetScroll: false,
    });
  };
  return (
    <SettingsPageContainer
      key={environmentId}
      action={
        environment ? (
          <AddProviderAction environment={environment} onAdd={() => setAddOpen(true)} />
        ) : null
      }
    >
      {environment ? (
        <AccessGatedProviderSettings
          environment={environment}
          openInstanceId={instanceId}
          onOpenInstance={openInstance}
          addOpen={addOpen}
          onAddOpenChange={setAddOpen}
          projectIds={projectIds}
        />
      ) : (
        <ProviderSettingsPlaceholder
          title={isReady ? gt`Device unavailable` : gt`Loading devices`}
          description={
            isReady
              ? gt`Reconnect this device to set up its provider, or select another device.`
              : gt`Reading connected execution environments.`
          }
        />
      )}
    </SettingsPageContainer>
  );
}

function useProviderEnvironmentAccess(environment: EnvironmentPresentation) {
  const sessionState = useEnvironmentSessionState(environment.environmentId);
  return classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
}

function AddProviderAction({
  environment,
  onAdd,
}: {
  readonly environment: EnvironmentPresentation;
  readonly onAdd: () => void;
}) {
  const access = useProviderEnvironmentAccess(environment);
  const policy = useManagedPolicy(environment.environmentId);
  // A policy that allows no provider leaves nothing to add.
  if (access.kind !== "editable" || policy?.limits?.providers?.allowedDrivers?.length === 0) {
    return null;
  }
  return (
    <Button size="sm" variant="outline" onClick={onAdd}>
      <PlusIcon />
      <T>Add provider</T>
    </Button>
  );
}

function AccessGatedProviderSettings({
  environment,
  openInstanceId,
  onOpenInstance,
  addOpen,
  onAddOpenChange,
  projectIds,
}: {
  readonly environment: EnvironmentPresentation;
  readonly openInstanceId: ProviderInstanceId | undefined;
  readonly onOpenInstance: (instanceId: ProviderInstanceId | null) => void;
  readonly addOpen: boolean;
  readonly onAddOpenChange: (open: boolean) => void;
  readonly projectIds: readonly ProjectId[];
}) {
  const access = useProviderEnvironmentAccess(environment);
  if (access.kind !== "editable" && access.kind !== "read-only") {
    return <EnvironmentUnavailablePlaceholder environment={environment} access={access} />;
  }
  return (
    <EnvironmentProviderSettings
      environmentId={environment.environmentId}
      environmentLabel={environment.label}
      readOnly={access.kind === "read-only"}
      openInstanceId={openInstanceId}
      onOpenInstance={onOpenInstance}
      addOpen={addOpen}
      onAddOpenChange={onAddOpenChange}
      projectIds={projectIds}
    />
  );
}

const noop = () => undefined;
const NO_PROJECT_IDS: readonly ProjectId[] = [];
const NO_FAVORITES: UnifiedSettings["favorites"] = [];

export function EnvironmentProviderSettings({
  environmentId,
  environmentLabel,
  readOnly = false,
  openInstanceId,
  onOpenInstance,
  addOpen = false,
  onAddOpenChange = noop,
  projectIds = NO_PROJECT_IDS,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** The open provider, or undefined for the list. */
  readonly openInstanceId?: ProviderInstanceId | undefined;
  readonly onOpenInstance: (instanceId: ProviderInstanceId | null) => void;
  readonly addOpen?: boolean;
  readonly onAddOpenChange?: (open: boolean) => void;
  readonly projectIds?: readonly ProjectId[];
  readonly readOnly?: boolean;
}) {
  const resolveNow = useMessages();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const settings = useEnvironmentSettings(environmentId);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const session = useEnvironmentSessionState(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canRefreshProviders = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const saveModelPreferences = useUpdateEnvironmentModelPreferences(environmentId);
  const [storedModelWrites, setModelWrites] = useState<ReadonlyArray<ModelPreferenceWrite>>([]);
  const modelWrites = outstandingModelWrites(storedModelWrites, settings);
  if (modelWrites !== storedModelWrites) setModelWrites(modelWrites);
  // Shows a change at once and takes it back if it fails, so quick changes build on each other.
  const modelSettings: Pick<ServerSettings, "favorites" | "providerModelPreferences"> =
    modelWrites.reduce<ServerSettings>(
      (applied, { patch }) => applyServerSettingsPatch(applied, patch),
      settings,
    );
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const serverProviders = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  // Hide overrides on older servers that silently ignore providerInstances patches.
  const supportsProjectProviderOverrides = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectProviderInstanceOverrides === true,
  );
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const uninstallAcpRegistryManagedBinary = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    { reportFailure: false },
  );
  const acceptAcpRegistryUrlAuth = useAtomCommand(serverEnvironment.acceptAcpRegistryUrlAuth, {
    reportFailure: false,
  });
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [updatingProviderInstanceIds, setUpdatingProviderInstanceIds] = useState<
    ReadonlySet<ProviderInstanceId>
  >(() => new Set());
  const createdInstanceId = useRef<ProviderInstanceId | null>(null);
  // A row that was just switched keeps its place until focus leaves the list.
  const [heldPlacements, setHeldPlacements] = useState<ReadonlyMap<ProviderInstanceId, boolean>>(
    () => new Map(),
  );
  const readOpenInstance = useStableCallback(() => openInstanceId);
  const refreshingRef = useRef(false);
  const updatingInstanceIdsRef = useRef<Set<ProviderInstanceId>>(new Set());

  const acceptUrlAuthentication = useStableCallback(
    (instanceId: ProviderInstanceId, action: AcpRegistryUrlAuthAction) => {
      void acceptAcpRegistryUrlAuth({
        environmentId,
        input: { instanceId, elicitationId: action.elicitationId },
      }).then((result) => {
        if (result._tag === "Success" && !result.value.accepted) {
          toastManager.add({
            type: "warning",
            title: gt`Authentication request expired`,
            description: gt`Refresh the provider and start the authentication flow again.`,
          });
          return;
        }
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Could not continue authentication`,
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, resolveNow) ?? error.message)
                : gt`The authentication request expired.`,
          });
        }
      });
    },
  );

  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const providerHealthPreset = getBackgroundActivityPresetSettings(
    resolvedBackgroundActivity.profile,
  ).providerHealthRefreshInterval;
  const providerHealthRefreshIntervalSeconds = durationToSeconds(
    resolvedBackgroundActivity.providerHealthRefreshInterval,
  );
  const defaultProviderHealthRefreshIntervalSeconds = durationToSeconds(providerHealthPreset);

  const refreshProviders = () => {
    if (refreshingRef.current || !readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return;
    refreshingRef.current = true;
    setIsRefreshingProviders(true);
    const refreshedEnvironmentId = environmentId;
    void (async () => {
      const result = await refreshServerProviders({
        environmentId: refreshedEnvironmentId,
        input: { refreshModels: true, reloadSecrets: true },
      });
      refreshingRef.current = false;
      setIsRefreshingProviders(false);
      if (result._tag === "Success") {
        const serverCheckedAt = latestProviderCheckedAt(
          registry.get(serverEnvironment.providersValueAtom(refreshedEnvironmentId)) ??
            EMPTY_SERVER_PROVIDERS,
        );
        registry.set(providerManualRefreshStampAtom(refreshedEnvironmentId), {
          refreshedAt: new Date().toISOString(),
          serverCheckedAt,
        });
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not refresh providers`,
          description:
            error instanceof Error
              ? (errorDisplayMessage(error, resolveNow) ?? error.message)
              : gt`The environment did not answer.`,
        });
      }
    })();
  };

  const runProviderUpdate = useStableCallback(
    async (candidate: Pick<ServerProvider, "driver" | "instanceId">, targetVersion?: string) => {
      if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
      // Guard re-entry with a ref; deferred state updates cannot gate dispatch.
      if (updatingInstanceIdsRef.current.has(candidate.instanceId)) {
        return;
      }
      updatingInstanceIdsRef.current.add(candidate.instanceId);
      setUpdatingProviderInstanceIds((previous) => new Set(previous).add(candidate.instanceId));

      const result = await updateProvider({
        environmentId,
        input: {
          provider: candidate.driver,
          instanceId: candidate.instanceId,
          ...(targetVersion ? { targetVersion } : {}),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not update ${{ provider: PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver }}`,
            description:
              error instanceof Error
                ? (errorDisplayMessage(error, resolveNow) ?? error.message)
                : gt`The provider update command could not be started.`,
          }),
        );
      }
      updatingInstanceIdsRef.current.delete(candidate.instanceId);
      setUpdatingProviderInstanceIds((previous) => {
        if (!previous.has(candidate.instanceId)) {
          return previous;
        }
        const next = new Set(previous);
        next.delete(candidate.instanceId);
        return next;
      });
    },
  );

  const rows = deriveProviderInstanceRows(settings, serverProviders, openInstanceId);
  const badgeTexts = providerBadgeTexts(serverProviders, settings);
  const openRow = rows.find((row) => row.instanceId === openInstanceId);
  useSettingsDetail(
    openInstanceId === undefined
      ? null
      : openRow
        ? providerInstanceName(openRow.explicitInstance ?? { driver: openRow.driver })
        : gt`Not available`,
    () => onOpenInstance(null),
  );

  const updateInstance = useStableCallback(
    async (
      instanceId: ProviderInstanceId,
      previous: ProviderInstanceConfig,
      next: ProviderInstanceConfig,
    ) => {
      const { patch, providerInstanceMutation } = planProviderInstanceUpdate({
        settings,
        providers: serverProviders,
        instanceId,
        previous,
        next,
        canWriteSettings: readEnvironmentScope(environmentId, AuthSettingsWriteScope),
      });
      const save = settleProviderInstanceSave(
        await persistProviderInstance(providerInstanceMutation, patch),
        providerInstanceMutation,
        resolveNow,
      );
      if (!save.saved && save.error !== null) {
        toastManager.add({
          type: "error",
          title: gt`Could not save provider settings`,
          description: save.error,
        });
      }
      return save;
    },
  );

  const removeInstance = useStableCallback(async (row: ProviderInstanceRowModel) => {
    if (!(await confirmProviderInstanceRemoval(row, environmentLabel))) return;
    const { instanceId } = row;
    const result = await persistProviderInstance({ operation: "remove", instanceId });
    if (result._tag === "Failure") {
      const error = providerInstanceFailureText(result, resolveNow);
      if (error === null) return;
      toastManager.add({
        type: "error",
        title: row.isDefault ? gt`Could not reset provider` : gt`Could not remove provider`,
        description: error,
      });
      return;
    }
    const name = providerInstanceName(row.explicitInstance ?? { driver: row.driver });
    toastManager.add({
      type: "success",
      title: row.isDefault
        ? gt`${{ provider: name }} reset to its defaults`
        : gt`Removed ${{ provider: name }}`,
    });
    // The confirm and the save may outlast the page they were started from.
    if (!row.isDefault && readOpenInstance() === instanceId) onOpenInstance(null);
    const agentId =
      row.isDefault || row.explicitInstance === undefined
        ? null
        : removedInstanceManagedAgent(row.explicitInstance);
    if (agentId === null) return;

    // Concurrent removals race client snapshots; let the server decide whether the agent remains in use.
    const uninstallResult = await uninstallAcpRegistryManagedBinary({
      environmentId,
      input: { agentId },
    });
    if (uninstallResult._tag === "Failure" && !isAtomCommandInterrupted(uninstallResult)) {
      const error = squashAtomCommandFailure(uninstallResult);
      toastManager.add({
        type: "warning",
        title: gt`Provider removed, but its installed files remain`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`Managed binary cleanup failed.`,
      });
    }
  });

  const writeProjectOverride = useStableCallback(
    (instanceId: ProviderInstanceId, next: boolean | undefined) => {
      updateSettings({
        projectSettingsOverrides: buildProviderInstanceOverridePatch(
          settings,
          projectIds,
          instanceId,
          next,
        ),
      });
    },
  );

  const readSettings = useStableCallback(() => settings);
  const updateModelPreferences = useStableCallback(async (patch: ServerSettingsPatch) => {
    setModelWrites((current) => [...current, { patch, saved: null }]);
    const result = await saveModelPreferences(patch);
    const saved = result?._tag === "Success";
    const latest = readSettings();
    setModelWrites((current) => settleModelWrite(current, patch, saved ? latest : null));
    return saved;
  });
  const actions: ProviderInstanceRowActions = {
    acceptUrlAuthentication,
    runProviderUpdate,
    updateInstance,
    removeInstance,
    writeProjectOverride,
    updateModelPreferences,
  };
  // resolveModelPreferences falls back to a fresh `[]`; keep it stable for the rows.
  const favorites = modelSettings.favorites?.length ? modelSettings.favorites : NO_FAVORITES;

  const enablementOf = (row: ProviderInstanceRowModel) =>
    resolveProviderInstanceEnablement(
      settings,
      row,
      projectIds.length > 0 ? projectIds : null,
      supportsProjectProviderOverrides,
    );

  const projectOverrideOf = (row: ProviderInstanceRowModel): ProjectOverrideControl | undefined => {
    const enablement = enablementOf(row);
    if (!enablement.projectScoped) return undefined;
    const denied = enablement.projectDenial !== undefined;
    return {
      overridden: enablement.overridden,
      mixed: enablement.mixed,
      effectiveEnabled: enablement.enabled,
      disabled:
        denied ||
        !canWriteProviderOverride(
          session.hasError ? null : session.data,
          settings,
          projectIds,
          row.instanceId,
        ),
      denial: denied
        ? gt`This environment does not support this setting. Update T3 Code on it.`
        : undefined,
      onChange: (next) => writeProjectOverride(row.instanceId, next),
      onReset: () => writeProjectOverride(row.instanceId, undefined),
    };
  };

  const readOnlyNotice = readOnly ? (
    <SettingsNote>
      {gt`This session can view ${{ environment: environmentLabel }}'s providers but can't change their settings.`}
    </SettingsNote>
  ) : null;

  if (openInstanceId !== undefined) {
    return (
      <>
        {readOnlyNotice}
        {openRow ? (
          <ProviderInstanceEntry
            key={openRow.instanceId}
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            row={openRow}
            badgeText={badgeTexts.get(openRow.instanceId)}
            readOnly={readOnly}
            canWriteSettings={canWriteSettings}
            liveProvider={serverProviders.find(
              (candidate) => candidate.instanceId === openRow.instanceId,
            )}
            isUpdateDispatching={updatingProviderInstanceIds.has(openRow.instanceId)}
            projectOverride={projectOverrideOf(openRow)}
            modelPreferences={modelSettings.providerModelPreferences?.[openRow.instanceId]}
            favorites={favorites}
            actions={actions}
          />
        ) : (
          <SettingsEmpty
            action={
              <Button size="sm" variant="outline" onClick={() => onOpenInstance(null)}>
                <T>All providers</T>
              </Button>
            }
          >
            {gt`This provider is no longer available on this device.`}
          </SettingsEmpty>
        )}
      </>
    );
  }

  const isListedOn = (row: ProviderInstanceRowModel) => {
    const enablement = enablementOf(row);
    return heldPlacements.get(row.instanceId) ?? (enablement.enabled || enablement.mixed);
  };
  const onRows = rows.filter(isListedOn);
  const offRows = rows.filter((row) => !isListedOn(row));
  const listEntry = (row: ProviderInstanceRowModel) => (
    <ProviderInstanceListEntry
      key={row.instanceId}
      environmentId={environmentId}
      row={row}
      badgeText={badgeTexts.get(row.instanceId)}
      readOnly={readOnly}
      liveProvider={serverProviders.find((candidate) => candidate.instanceId === row.instanceId)}
      isUpdateDispatching={updatingProviderInstanceIds.has(row.instanceId)}
      projectOverride={projectOverrideOf(row)}
      actions={actions}
      onOpen={() => {
        rememberSettingsListRow("providers", `${environmentId}:${row.instanceId}`);
        onOpenInstance(row.instanceId);
      }}
      onSwitch={() =>
        setHeldPlacements((current) =>
          current.has(row.instanceId)
            ? current
            : new Map(current).set(row.instanceId, isListedOn(row)),
        )
      }
    />
  );
  // One keyed list, so a row that changes group keeps the save it has under way.
  const listed = [
    ...(onRows.length > 0
      ? [<ProviderGroupLabel key="group:on">{gt`Turned on`}</ProviderGroupLabel>]
      : []),
    ...onRows.map(listEntry),
    ...(offRows.length > 0
      ? [
          <ProviderGroupLabel key="group:off" spaced={onRows.length > 0}>
            {gt`Turned off`}
          </ProviderGroupLabel>,
        ]
      : []),
    ...offRows.map(listEntry),
  ];

  return (
    <>
      {readOnlyNotice}
      <SettingsSection
        {...searchableSetting("providers")}
        hideTitle
        variant="plain"
        description={<UncheckedProvidersNote />}
        onBlur={(event) => {
          if (heldPlacements.size === 0 || event.currentTarget.contains(event.relatedTarget))
            return;
          // Waits out the click that took the focus, so no row moves from under the pointer.
          setTimeout(() => setHeldPlacements(new Map()), 300);
        }}
      >
        {rows.length === 0 ? (
          <SettingsEmpty
            action={
              readOnly ? null : (
                <Button size="sm" variant="outline" onClick={() => onAddOpenChange(true)}>
                  <PlusIcon />
                  <T>Add provider</T>
                </Button>
              )
            }
          >
            <T>No providers yet. Add one to start working with an agent.</T>
          </SettingsEmpty>
        ) : null}
        {listed}
      </SettingsSection>

      <SettingsSection
        title={gt`Status and updates`}
        description={
          projectIds.length > 0
            ? gt`This and everything below applies to every project.`
            : undefined
        }
      >
        <SettingsRow
          title={gt`Provider status`}
          description={
            <ProviderLastChecked
              environmentId={environmentId}
              isRefreshing={isRefreshingProviders}
            />
          }
          control={
            <>
              <ProviderUpdatesAction />
              <Button
                size="sm"
                variant="outline"
                disabled={isRefreshingProviders || !canRefreshProviders}
                aria-busy={isRefreshingProviders}
                onClick={refreshProviders}
                aria-label={gt`Refresh provider status`}
              >
                <RefreshIcon refreshing={isRefreshingProviders} />
                <T>Refresh</T>
              </Button>
            </>
          }
        />
        <SettingsRow
          {...searchableSetting("provider-auto-update")}
          settingKeys={["autoUpdateProviders"]}
          description={gt`Install newer provider CLIs when no agent is working. Needs provider update checks; pinned or manually installed CLIs are left alone.`}
          control={
            <Switch
              checked={settings.autoUpdateProviders}
              disabled={readOnly || !canManageProviders}
              onCheckedChange={(checked) =>
                updateSettings({ autoUpdateProviders: Boolean(checked) })
              }
              aria-label={gt`Automatically update provider CLIs`}
            />
          }
        />
      </SettingsSection>

      <UsageProviderSettings
        key={environmentId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        sources={settings.usageLimitSources}
        readOnly={readOnly}
      />

      <SettingsSection
        title={gt({ context: "section of rarely changed provider settings" })`Advanced`}
        collapsible
        summary={
          providerHealthRefreshIntervalSeconds !== defaultProviderHealthRefreshIntervalSeconds
            ? gt`Health check interval changed`
            : undefined
        }
      >
        <SettingsRow
          settingKeys={["enableProviderUpdateChecks"]}
          {...searchableSetting("provider-update-checks")}
          description={gt`Looks for new CLI versions and new models. Off can hide new models.`}
          resetAction={
            settings.enableProviderUpdateChecks !==
            DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks ? (
              <SettingResetButton
                ariaLabel={gt`Reset provider update checks to default`}
                onClick={() =>
                  updateSettings({
                    enableProviderUpdateChecks: DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.enableProviderUpdateChecks}
              disabled={readOnly}
              onCheckedChange={(checked) =>
                updateSettings({ enableProviderUpdateChecks: Boolean(checked) })
              }
              aria-label={gt`Check provider versions`}
            />
          }
        />
        <SettingsRow
          id={searchableSetting("provider-health-check-interval").id}
          title={
            <span className="inline-flex items-center gap-1.5">
              {searchableSetting("provider-health-check-interval").title}
              <PolicyTooltip>
                {gt`This interval is configured here, then the shared Background activity policy decides whether provider probes may run when the timer fires. Your own intervals show as Custom in Maintenance settings.`}
              </PolicyTooltip>
            </span>
          }
          description={gt`Refresh provider status, versions, and models in the background. Set to 0 to disable.`}
          resetAction={
            providerHealthRefreshIntervalSeconds !== defaultProviderHealthRefreshIntervalSeconds ? (
              <span
                inert={!canWriteSettings}
                className={!canWriteSettings ? "opacity-50" : undefined}
              >
                <SettingResetButton
                  ariaLabel={gt`Reset provider health check interval to default`}
                  onClick={() =>
                    updateSettings(
                      backgroundActivityOverrideSettings(
                        settings.backgroundActivity,
                        resolvedBackgroundActivity,
                        { providerHealthRefreshInterval: undefined },
                      ),
                    )
                  }
                />
              </span>
            ) : null
          }
          control={
            <div
              inert={!canWriteSettings}
              aria-disabled={!canWriteSettings || undefined}
              className={cn(
                "flex shrink-0 items-center gap-2",
                !canWriteSettings && "opacity-50 select-none",
              )}
            >
              <IntervalSecondsField
                labels={{
                  decrease: gt`Decrease provider health check interval`,
                  input: gt`Provider health check interval in seconds`,
                  increase: gt`Increase provider health check interval`,
                }}
                value={providerHealthRefreshIntervalSeconds}
                min={0}
                step={PROVIDER_HEALTH_INTERVAL_STEP_SECONDS}
                onCommit={(seconds, options) =>
                  updateSettings(
                    backgroundActivityOverrideSettings(
                      settings.backgroundActivity,
                      resolvedBackgroundActivity,
                      { providerHealthRefreshInterval: Duration.seconds(seconds) },
                    ),
                    options,
                  )
                }
              />
              <span className="text-xs text-muted-foreground">
                {gt`${plural(
                  { count: providerHealthRefreshIntervalSeconds },
                  { one: "second", other: "seconds" },
                )}`}
              </span>
            </div>
          }
        />
        <UsageShownRow />
      </SettingsSection>

      {addOpen && !readOnly ? (
        <AddProviderInstanceDialog
          open
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          onOpenChange={(open) => {
            onAddOpenChange(open);
            if (open || createdInstanceId.current === null) return;
            onOpenInstance(createdInstanceId.current);
            createdInstanceId.current = null;
          }}
          // Opened once the dialog closes, since it may still be signing the new account in.
          onCreated={(instanceId) => {
            createdInstanceId.current = instanceId;
          }}
          signInAfterAdding={false}
        />
      ) : null}
    </>
  );
}

function ProviderGroupLabel({
  spaced = false,
  children,
}: {
  /** Below another group. */
  readonly spaced?: boolean;
  readonly children: string;
}) {
  return (
    <p
      className={cn(
        "border-b border-border/60 pb-2 text-xs font-medium text-muted-foreground",
        spaced && "mt-6",
      )}
    >
      {children}
    </p>
  );
}

interface ProviderInstanceRowActions {
  readonly acceptUrlAuthentication: (
    instanceId: ProviderInstanceId,
    action: AcpRegistryUrlAuthAction,
  ) => void;
  readonly runProviderUpdate: (
    candidate: Pick<ServerProvider, "driver" | "instanceId">,
    targetVersion?: string,
  ) => Promise<void>;
  readonly updateInstance: (
    instanceId: ProviderInstanceId,
    previous: ProviderInstanceConfig,
    next: ProviderInstanceConfig,
  ) => Promise<ProviderInstanceSave>;
  readonly removeInstance: (row: ProviderInstanceRowModel) => Promise<void>;
  readonly writeProjectOverride: (
    instanceId: ProviderInstanceId,
    next: boolean | undefined,
  ) => void;
  readonly updateModelPreferences: (patch: ServerSettingsPatch) => Promise<boolean>;
}

const NO_MODELS: ReadonlyArray<string> = [];

/** One account's settings as last saved from here, and saving on top of them. */
function useProviderInstanceSaves(
  { instanceId, driver, explicitInstance }: ProviderInstanceRowModel,
  actions: ProviderInstanceRowActions,
) {
  const [storedSaves, setSaves] = useState(() => trackProviderInstance(explicitInstance));
  const saves = observeProviderInstance(storedSaves, explicitInstance);
  if (saves !== storedSaves) setSaves(saves);
  const instance = (saves.reply ? saves.reply.instance : explicitInstance) ?? { driver };
  const readInstance = useStableCallback(() => instance);
  const lastSave = useRef<Promise<ProviderInstanceConfig | undefined> | null>(null);
  // One save at a time, each on top of the one before: a save replaces the whole instance.
  const onUpdate = async (next: ProviderInstanceConfig) => {
    const previousSave = lastSave.current;
    let saved = false;
    const save = (async () => {
      const latest = (await previousSave) ?? readInstance();
      setSaves(startProviderInstanceSave);
      const result = await actions.updateInstance(
        instanceId,
        latest,
        rebaseProviderInstance(instance, next, latest),
      );
      saved = result.saved;
      const reply = result.saved ? result.instance : undefined;
      setSaves((current) =>
        finishProviderInstanceSave(current, reply ? { instance: reply } : null),
      );
      return reply;
    })();
    lastSave.current = save;
    await save;
    if (lastSave.current === save) lastSave.current = null;
    return saved;
  };
  return { instance, onUpdate };
}

interface ProviderInstanceEntryProps {
  readonly environmentId: EnvironmentId;
  readonly row: ProviderInstanceRowModel;
  readonly readOnly: boolean;
  readonly badgeText: string | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly isUpdateDispatching: boolean;
  readonly projectOverride: ProjectOverrideControl | undefined;
  readonly actions: ProviderInstanceRowActions;
}

function providerUpdateRunner({
  readOnly,
  liveProvider,
  isUpdateDispatching,
  actions,
}: ProviderInstanceEntryProps) {
  return readOnly || liveProvider === undefined
    ? undefined
    : (targetVersion: string | undefined) => {
        if (!isUpdateDispatching && !isProviderUpdateActive(liveProvider)) {
          void actions.runProviderUpdate(liveProvider, targetVersion);
        }
      };
}

function ProviderInstanceListEntry(
  props: ProviderInstanceEntryProps & {
    readonly onOpen: () => void;
    /** Before the switch changes, so the row can keep its place. */
    readonly onSwitch: () => void;
  },
) {
  const { row, projectOverride, onSwitch } = props;
  const { instance, onUpdate } = useProviderInstanceSaves(row, props.actions);
  return (
    <ProviderInstanceRow
      ref={settingsListRowRef("providers", `${props.environmentId}:${row.instanceId}`)}
      environmentId={props.environmentId}
      instance={instance}
      badgeText={props.badgeText}
      provider={props.liveProvider}
      projectOverride={
        projectOverride && {
          ...projectOverride,
          onChange: (next) => {
            onSwitch();
            projectOverride.onChange(next);
          },
          onReset: () => {
            onSwitch();
            projectOverride.onReset();
          },
        }
      }
      isUpdateDispatching={props.isUpdateDispatching}
      readOnly={props.readOnly}
      onOpen={props.onOpen}
      onUpdate={(next) => {
        onSwitch();
        return onUpdate(next);
      }}
      onRunUpdate={providerUpdateRunner(props)}
    />
  );
}

function ProviderInstanceEntry(
  props: ProviderInstanceEntryProps & {
    readonly environmentLabel: string;
    readonly canWriteSettings: boolean;
    readonly modelPreferences:
      | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
      | undefined;
    readonly favorites: UnifiedSettings["favorites"];
  },
) {
  const {
    environmentId,
    environmentLabel,
    row,
    readOnly,
    canWriteSettings,
    liveProvider,
    isUpdateDispatching,
    projectOverride,
    modelPreferences,
    favorites,
    actions,
  } = props;
  const { instanceId, driver, explicitInstance, isDefault } = row;
  const gt = useGT();
  const m = useMessages();
  const allProjects = useProjects();
  const secretSources = useSecretSources(environmentId);
  const acpProjects =
    liveProvider?.driver === "acpRegistry"
      ? allProjects.filter((project) => project.environmentId === environmentId)
      : undefined;
  const { instance, onUpdate } = useProviderInstanceSaves(row, actions);
  const driverOption = providerClients.get(driver);
  const hiddenModels = modelPreferences?.hiddenModels ?? NO_MODELS;
  const modelOrder = modelPreferences?.modelOrder ?? NO_MODELS;
  const favoriteModels = Arr.filterMap(favorites, (favorite) =>
    favorite.provider === instanceId ? Result.succeed(favorite.model) : Result.failVoid,
  );

  const enabled = resolveProviderInstanceEnabled(instance);
  const codexSetupMode = driver === "codex" ? readCodexSetupMode(instance.config) : null;
  const setupProps = {
    environmentId,
    environmentLabel,
    instanceId,
    provider: liveProvider,
    enabled,
    readOnly,
    displayName: driverOption?.label ?? liveProvider?.displayName ?? String(driver),
    ...(driver === "antigravity"
      ? { binaryPath: configuredBinaryPath(instance.config), managedRuntime: true }
      : {}),
  };
  // Managed Codex installs with its sign-in, and the others only where the server offers it.
  const programActions = useProviderProgramActions({
    ...setupProps,
    readOnly:
      readOnly ||
      codexSetupMode === "managed" ||
      (driver !== "antigravity" && liveProvider?.setup?.canInstall !== true),
  });
  const account: ComponentProps<typeof ProviderInstanceDetail>["account"] = ({
    signInKey,
    keyRow,
  }) =>
    driver === "antigravity" ? (
      <ProviderSetupSection {...setupProps} />
    ) : codexSetupMode === "managed" ? (
      <CodexSetupSection
        environmentId={environmentId}
        instanceId={instanceId}
        provider={liveProvider}
        mode={codexSetupMode}
        enabled={enabled}
        readOnly={readOnly}
        onModeChange={(setupMode) => onUpdate(withCodexSetupMode(instance, setupMode))}
      />
    ) : readOnly ? (
      keyRow
    ) : liveProvider?.setup?.canInstall ? (
      // The server offers install only for the default command, so no binary path is custom here.
      <ProviderSetupSection {...setupProps} signInKey={signInKey} keyRow={keyRow} />
    ) : keyRow ? (
      keyRow
    ) : liveProvider && canManageProviderAccount(liveProvider) ? (
      <ProviderAuthenticationSection
        key={`${environmentId}:${instanceId}`}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={instanceId}
        provider={liveProvider}
        readOnly={readOnly}
        signInKey={signInKey}
      />
    ) : signInKey ? (
      <SettingsRow
        title={gt`Account`}
        description={
          driver === "cursor" && liveProvider?.setup?.canAuthenticate === false
            ? gt`Uses the CURSOR_API_KEY set on ${{ environment: environmentLabel }}.`
            : liveProvider && !liveProvider.enabled
              ? providerAccountStatus(liveProvider, null, { discovering: false }, m)
              : undefined
        }
        control={
          <Button size="sm" variant="outline" onClick={signInKey.onUse}>
            {signInKey.action}
          </Button>
        }
      />
    ) : null;

  return (
    <ProviderInstanceDetail
      environmentId={environmentId}
      instanceId={instanceId}
      instance={instance}
      badgeText={props.badgeText}
      driverOption={driverOption}
      provider={liveProvider}
      readOnly={readOnly}
      canWriteSettings={canWriteSettings}
      projectOverride={projectOverride}
      secretSources={secretSources}
      account={account}
      managedRuntime={
        codexSetupMode === "managed" ? (
          <CodexManagedRuntimeFields
            environmentId={environmentId}
            instanceId={instanceId}
            provider={liveProvider}
          />
        ) : null
      }
      acpProjects={acpProjects}
      hiddenModels={hiddenModels}
      favoriteModels={favoriteModels}
      modelOrder={modelOrder}
      isUpdateDispatching={isUpdateDispatching}
      onUpdate={onUpdate}
      onRemove={
        isDefault && explicitInstance === undefined
          ? undefined
          : {
              kind: isDefault ? "reset" : "remove",
              run: () => void actions.removeInstance(row),
            }
      }
      programActions={programActions}
      onRunUpdate={providerUpdateRunner(props)}
      onAcceptUrlAuth={
        readOnly ? undefined : (action) => actions.acceptUrlAuthentication(instanceId, action)
      }
      onHiddenModelsChange={(next, affectedModels) => {
        const hidden = new Set(next);
        return actions.updateModelPreferences({
          setModelsHidden: affectedModels.map((model) => ({
            provider: instanceId,
            model,
            hidden: hidden.has(model),
          })),
        });
      }}
      onToggleFavorite={(model) => {
        void actions.updateModelPreferences({
          setModelFavorites: [
            { provider: instanceId, model, favorite: !favoriteModels.includes(model) },
          ],
        });
      }}
      onFavoriteModelsChange={(next) => {
        void actions.updateModelPreferences({
          setModelFavorites: modelListChanges(favoriteModels, next).map(({ model, selected }) => ({
            provider: instanceId,
            model,
            favorite: selected,
          })),
        });
      }}
      onModelOrderChange={(nextOrder) => {
        void actions.updateModelPreferences({
          setProviderModelOrder: { provider: instanceId, modelOrder: nextOrder },
        });
      }}
    />
  );
}
