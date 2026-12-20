import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { SettingsGroup } from "./SettingsGroup";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { connectionErrorText, connectionStatusTitle } from "@t3tools/client-runtime/connection";
import {
  errorDisplayMessage,
  safeErrorLogAttributes,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type AcpRegistryUrlAuthAction,
  isManagedSettingPath,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ProjectId,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  ServerSettingsError,
  resolveEnvironmentMachineKind,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts";
import { type UnifiedSettings } from "@t3tools/contracts/settings";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  normalizeProviderInstanceOrder,
  reorderProviderInstanceOrder,
  sortByProviderInstanceOrder,
} from "@t3tools/shared/providerOrder";
import { ArrowLeftIcon, PlusIcon } from "lucide-react";
import { useContext, useRef, useState, type ReactNode } from "react";
import { msg, plural, useGT, useMessages } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
  useUpdateEnvironmentSettings,
  useUpdateEnvironmentModelPreferences,
  useToggleEnvironmentModelFavorite,
} from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ensureLocalApi } from "../../localApi";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { cn } from "../../lib/utils";
import { resolveAppModelSelectionState } from "../../modelSelection";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../state/environments";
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
import {
  ConnectionStatusDot,
  connectionPhaseDotClassName,
  connectionPhasePingClassName,
} from "../ConnectionStatusDot";
import {
  isProviderSettingsUpdateCandidate,
  isProviderUpdateActive,
  type ProviderSettingsUpdateCandidate,
} from "../ProviderUpdateLaunchNotification.logic";
import { ProviderUpdatesAction } from "../ProviderUpdatesAction";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ExpandableText } from "./ExpandableText";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { ProviderInstanceCard, type ProviderListButtonSortable } from "./ProviderInstanceCard";
import { useSecretSources } from "./SecretSourceInput";
import { TextGeneratorsSettings } from "./TextGeneratorsSettings";
import { VirtualModelsSettings } from "./VirtualModelsSettings";
import { UsageProviderSettings } from "./UsageProviderSettings";
import { codexConnectionMode, codexRuntimeSource } from "@t3tools/shared/codexByok";
import { isClaudeByok } from "@t3tools/shared/claudeByok";
import { ProviderSetupSection, readAntigravityAuthMethod } from "./ProviderSetupSection";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { CodexSetupSection, CodexManagedRuntimeFields } from "./CodexSetupSection";
import { readCodexSetupMode } from "./CodexSetupSection.logic";
import { providerClients } from "./providerDriverMeta";
import { getProviderReinstallCommand } from "./providerStatus";
import { useSearchableSetting } from "./settingsSearch";
import { BackgroundCompactionRow, CompactIdleThreadsRow } from "./SettingsPanels";
import {
  backgroundActivityOverrideSettings,
  buildProviderInstanceUpdatePatch,
  durationToSeconds,
  PROVIDER_HEALTH_INTERVAL_STEP_SECONDS,
  textGenerationResetOnProviderDisable,
} from "./SettingsPanels.logic";
import {
  PolicyTooltip,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import {
  buildProviderEnvironmentOptions,
  buildProviderInstanceOverridePatch,
  classifyProviderEnvironmentAccess,
  compareProviderEnvironmentBaseOrder,
  isProviderSettingsEnvironmentAvailable,
  providerInstanceFieldsDropped,
  type ProviderEnvironmentAccess,
  type ProviderOperateAccess,
  resolveRemoteOperateAccess,
  resolveSelectedProviderEnvironmentId,
} from "./ProviderSettingsPanel.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const isServerSettingsError = Schema.is(ServerSettingsError);

function providerInstanceName(instance: ProviderInstanceConfig): string {
  return (
    instance.displayName?.trim() ||
    providerClients.get(instance.driver)?.label ||
    String(instance.driver)
  );
}

const INTERACTIVE_DRAG_IGNORE_SELECTOR =
  '[data-no-dnd="true"], [role="switch"], input, textarea, select';

function shouldIgnoreProviderRowDragStart(target: EventTarget | null): boolean {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return element !== null && element.closest(INTERACTIVE_DRAG_IGNORE_SELECTOR) !== null;
}

class ProviderRowPointerSensor extends PointerSensor {
  static override activators: typeof PointerSensor.activators = [
    {
      eventName: "onPointerDown",
      handler: ({ nativeEvent: event }, { onActivation }) => {
        if (event.pointerType === "touch" || !event.isPrimary || event.button !== 0) {
          return false;
        }
        if (shouldIgnoreProviderRowDragStart(event.target)) {
          return false;
        }
        onActivation?.({ event });
        return true;
      },
    },
  ];
}

class ProviderRowTouchSensor extends TouchSensor {
  static override activators: typeof TouchSensor.activators = [
    {
      eventName: "onTouchStart",
      handler: ({ nativeEvent: event }, { onActivation }) => {
        if (event.touches.length > 1) {
          return false;
        }
        if (shouldIgnoreProviderRowDragStart(event.target)) {
          return false;
        }
        onActivation?.({ event });
        return true;
      },
    },
  ];
}

const PROVIDER_ROW_DRAG_SENSOR_OPTIONS = {
  activationConstraint: { delay: 250, tolerance: 5 },
};
const PROVIDER_ROW_KEYBOARD_SENSOR_OPTIONS = {
  coordinateGetter: sortableKeyboardCoordinates,
  keyboardCodes: { start: ["Space"], end: ["Space"], cancel: ["Escape"] },
};
const PROVIDER_ROW_DND_MODIFIERS = [restrictToVerticalAxis, restrictToParentElement];

function providerInstanceOrdersEqual(
  left: readonly ProviderInstanceId[],
  right: readonly ProviderInstanceId[],
): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function SortableProviderInstanceRow({
  instanceId,
  disabled,
  children,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly disabled: boolean;
  readonly children: (activatorProps?: ProviderListButtonSortable) => ReactNode;
}) {
  const gt = useGT();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: instanceId,
    disabled,
    attributes: {
      roleDescription: gt`sortable provider`,
    },
  });

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        !disabled && "select-none",
        isDragging &&
          "relative z-10 cursor-grabbing touch-none rounded-md bg-card opacity-95 shadow-sm ring-1 ring-border",
      )}
    >
      {children(
        disabled
          ? undefined
          : {
              ref: setActivatorNodeRef,
              attributes: {
                "aria-roledescription": attributes["aria-roledescription"],
                "aria-describedby": attributes["aria-describedby"],
              },
              listeners,
            },
      )}
    </div>
  );
}

async function confirmProviderInstanceRemoval(
  question: string,
  description: string,
): Promise<boolean> {
  const message = `${question}\n${description}`;
  const confirmed = await settlePromise(() =>
    ensureLocalApi().dialogs.confirm(message, { variant: "destructive" }),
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

const PROVIDER_SETTINGS = providerClients.definitions.map((definition) => ({
  provider: definition.driverKind,
  hasDefaultInstance: definition.hasDefaultInstance !== false,
}));

function configuredBinaryPath(config: unknown): string {
  if (config === null || typeof config !== "object" || !("binaryPath" in config)) return "";
  return typeof config.binaryPath === "string" ? config.binaryPath.trim() : "";
}

// Subscribe only in the label so checkedAt updates and manual refreshes do not rerender the panel.
function ProviderLastChecked({ environmentId }: { environmentId: EnvironmentId }) {
  const t = useUiTranslation();
  const lastCheckedAt = useAtomValue(providerLastCheckedAtAtom(environmentId));
  const lastCheckedRelative = useRelativeTimeState(lastCheckedAt);

  if (lastCheckedRelative.status === "missing") {
    return null;
  }

  if (lastCheckedRelative.status === "invalid") {
    return <span>{t("Checked unavailable")}</span>;
  }

  const time = lastCheckedRelative.suffix
    ? t("{value} {suffix}", {
        value: lastCheckedRelative.value,
        suffix: lastCheckedRelative.suffix,
      })
    : lastCheckedRelative.value;
  return <span>{t("Checked {time}", { time })}</span>;
}

const T3_CONNECT_NAME = "T3 Connect";

function providerEnvironmentDetail(
  environment: EnvironmentPresentation,
  resolve: MessageResolver,
): string {
  if (environment.entry.target._tag === "PrimaryConnectionTarget")
    return resolve(msg("Primary device"));
  if (environment.relayManaged) return T3_CONNECT_NAME;
  if (environment.entry.target._tag === "SshConnectionTarget") return "SSH";
  if (environment.entry.target._tag === "BridgedConnectionTarget")
    return resolve(msg("SSH bridge"));
  if (isDesktopLocalConnectionTarget(environment.entry.target)) return resolve(msg("Local device"));
  return environment.displayUrl ?? resolve(msg("Remote device"));
}

const providerCardHeightClassName =
  "@min-[48rem]/providers:h-[min(44rem,calc(100dvh-13.5rem))] @min-[48rem]/providers:min-h-[28rem]";

function ProviderSettingsPlaceholder({
  deviceTabs,
  headerAction,
  icon,
  title,
  description,
  children,
}: {
  readonly deviceTabs?: ReactNode;
  readonly headerAction?: ReactNode;
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsSection
      {...searchableSetting("providers")}
      variant="plain"
      headerAction={headerAction}
    >
      {deviceTabs ? (
        <div className="flex min-h-11 min-w-0 items-center px-3 sm:px-4">{deviceTabs}</div>
      ) : null}
      <SettingsGroup
        divided={false}
        className={cn(
          providerCardHeightClassName,
          "scrollbar-gutter-both flex overflow-x-hidden overflow-y-auto",
        )}
      >
        <Empty>
          <EmptyMedia variant="icon">{icon}</EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{title}</EmptyTitle>
            <EmptyDescription>{description}</EmptyDescription>
          </EmptyHeader>
          {children ? <EmptyContent className="max-w-xl">{children}</EmptyContent> : null}
        </Empty>
      </SettingsGroup>
    </SettingsSection>
  );
}

function EnvironmentUnavailablePlaceholder({
  environment,
  access,
  deviceTabs,
  headerAction,
}: {
  readonly environment: EnvironmentPresentation;
  readonly access: Exclude<ProviderEnvironmentAccess, { kind: "editable" | "read-only" }>;
  readonly deviceTabs?: ReactNode;
  readonly headerAction?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const isLoading = access.kind === "loading";
  const title = isLoading
    ? gt`Loading provider settings`
    : access.kind === "error"
      ? gt`Could not connect to this device`
      : gt`Provider settings are unavailable`;
  const description = isLoading
    ? access.reason === "permissions"
      ? gt`Checking what this session is allowed to change.`
      : gt`Waiting for ${{ environment: environment.label }}'s configuration.`
    : connectionStatusTitle(environment.connection, m);
  const error = isLoading ? null : connectionErrorText(environment.connection, m);
  // Wedged devices can remain here indefinitely; a spinner would continuously repaint.
  return (
    <ProviderSettingsPlaceholder
      deviceTabs={deviceTabs}
      headerAction={headerAction}
      icon={
        <EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(environment.serverConfig)} />
      }
      title={title}
      description={description}
    >
      {error ? (
        <ExpandableText
          key={environment.environmentId}
          text={error}
          className="w-full text-left font-mono text-xs leading-relaxed text-muted-foreground"
        />
      ) : null}
    </ProviderSettingsPlaceholder>
  );
}

interface ProviderSettingsTarget {
  readonly environmentId?: EnvironmentId;
  readonly instanceId?: ProviderInstanceId;
  readonly scoped?: boolean;
  readonly environmentIds?: readonly EnvironmentId[];
  readonly projectIds?: readonly ProjectId[];
  readonly projectIdsByEnvironment?: Readonly<Record<EnvironmentId, readonly ProjectId[]>>;
  readonly headerAction?: ReactNode;
}

export function ProviderSettingsPanel(target: ProviderSettingsTarget) {
  return (
    <SettingsPageContainer
      className="@container/providers gap-8"
      searchTargetFallbacks={{ "background-compaction-beta": "background-compaction" }}
    >
      <ProviderSettingsPanelContent
        key={`${target.environmentId ?? ""}:${target.instanceId ?? ""}`}
        {...target}
      />
    </SettingsPageContainer>
  );
}

function ProviderSettingsPanelContent(target: ProviderSettingsTarget) {
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { environments, isReady } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const searchTargetId = useSettingsSearchTargetId();
  const options = buildProviderEnvironmentOptions(
    environments,
    primaryEnvironmentId,
    target.environmentIds,
  );
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(
    target.environmentId ?? primaryEnvironmentId,
  );
  const targetEnvironmentMissing =
    target.environmentId !== undefined &&
    selectedEnvironmentId === target.environmentId &&
    !options.some((environment) => environment.environmentId === target.environmentId);
  const effectiveEnvironmentId =
    target.scoped || targetEnvironmentMissing
      ? target.environmentId
      : resolveSelectedProviderEnvironmentId(options, selectedEnvironmentId, primaryEnvironmentId);
  const selectedEnvironment =
    options.find((environment) => environment.environmentId === effectiveEnvironmentId) ?? null;
  const selectedEnvironmentCanRenderSettings =
    selectedEnvironment !== null &&
    isProviderSettingsEnvironmentAvailable({
      connectionPhase: selectedEnvironment.connection.phase,
      hasServerConfig: selectedEnvironment.serverConfig !== null,
    });
  const searchableEnvironmentId = options
    .filter((environment) =>
      isProviderSettingsEnvironmentAvailable({
        connectionPhase: environment.connection.phase,
        hasServerConfig: environment.serverConfig !== null,
      }),
    )
    .toSorted((left, right) =>
      compareProviderEnvironmentBaseOrder(left, right, primaryEnvironmentId),
    )[0]?.environmentId;
  let searchRedirectEnvironmentId: EnvironmentId | undefined;
  {
    if (
      !target.scoped &&
      (searchTargetId === searchableSetting("provider-health-check-interval").id ||
        searchTargetId === searchableSetting("provider-auto-update").id ||
        searchTargetId === searchableSetting("usage-providers").id ||
        searchTargetId === searchableSetting("compact-idle-threads").id ||
        searchTargetId === searchableSetting("background-compaction").id) &&
      !selectedEnvironmentCanRenderSettings &&
      searchableEnvironmentId !== undefined
    ) {
      searchRedirectEnvironmentId = searchableEnvironmentId;
    }
  }
  if (
    searchRedirectEnvironmentId !== undefined &&
    searchRedirectEnvironmentId !== selectedEnvironmentId
  ) {
    setSelectedEnvironmentId(searchRedirectEnvironmentId);
  }
  const onlyPrimaryDevice =
    options.length === 1 && options[0]?.entry.target._tag === "PrimaryConnectionTarget";
  const deviceTabs =
    !target.scoped && !onlyPrimaryDevice && options.length > 0 ? (
      <ScrollArea radius="none" hideScrollbars scrollFade className="h-11 min-w-0 flex-1">
        <ToggleGroup
          aria-label={t("Devices")}
          variant="segmented"
          className="my-2"
          value={effectiveEnvironmentId ? [effectiveEnvironmentId] : []}
          onValueChange={(next) => {
            const environment = options.find((option) => option.environmentId === next[0]);
            if (environment) setSelectedEnvironmentId(environment.environmentId);
          }}
        >
          {options.map((environment) => {
            const machine = resolveEnvironmentMachineKind(environment.serverConfig);
            const detail = providerEnvironmentDetail(environment, m);
            const statusText = connectionStatusTitle(environment.connection, t);
            return (
              <SharedTooltipTrigger
                key={environment.environmentId}
                render={
                  <Toggle value={environment.environmentId}>
                    <EnvironmentMachineIcon
                      kind={machine}
                      className="size-3.5 shrink-0"
                      aria-hidden
                    />
                    <span className="max-w-40 truncate">{environment.label}</span>
                    {environment.connection.phase !== "connected" ? (
                      <ConnectionStatusDot
                        dotClassName={connectionPhaseDotClassName(environment.connection.phase)}
                        pingClassName={connectionPhasePingClassName(environment.connection.phase)}
                      />
                    ) : null}
                    <span className="sr-only">
                      {detail}, {statusText}
                    </span>
                  </Toggle>
                }
                label={
                  <>
                    {detail} · {statusText}
                  </>
                }
              />
            );
          })}
        </ToggleGroup>
      </ScrollArea>
    ) : null;

  return (
    <>
      {targetEnvironmentMissing ? (
        <ProviderSettingsPlaceholder
          deviceTabs={deviceTabs}
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title={t("Device unavailable")}
          description={t("Reconnect this device to set up its provider, or select another device.")}
        />
      ) : null}
      {options.length === 0 && !targetEnvironmentMissing ? (
        <ProviderSettingsPlaceholder
          icon={<EnvironmentMachineIcon kind={resolveEnvironmentMachineKind(null)} />}
          title={isReady ? gt`No connected devices` : gt`Loading devices`}
          description={
            isReady
              ? gt`Connect an execution environment before configuring providers.`
              : gt`Reading connected execution environments.`
          }
        />
      ) : null}

      {selectedEnvironment ? (
        <RemoteSessionGatedProviderSettings
          key={selectedEnvironment.environmentId}
          environment={selectedEnvironment}
          deviceTabs={deviceTabs}
          targetInstanceId={
            target.environmentId === undefined ||
            selectedEnvironment.environmentId === target.environmentId
              ? target.instanceId
              : undefined
          }
          projectIds={
            target.projectIdsByEnvironment?.[selectedEnvironment.environmentId] ??
            target.projectIds ??
            []
          }
          headerAction={target.headerAction}
        />
      ) : null}
    </>
  );
}

function RemoteSessionGatedProviderSettings({
  environment,
  deviceTabs,
  targetInstanceId,
  projectIds,
  headerAction,
}: {
  readonly environment: EnvironmentPresentation;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
  readonly headerAction?: ReactNode;
}) {
  const sessionState = useEnvironmentSessionState(environment.environmentId);
  const operateAccess = resolveRemoteOperateAccess({
    session: sessionState.data,
    isPending: sessionState.isPending,
    hasError: sessionState.hasError,
  });
  return (
    <AccessGatedProviderSettings
      environment={environment}
      operateAccess={operateAccess}
      deviceTabs={deviceTabs}
      targetInstanceId={targetInstanceId}
      projectIds={projectIds}
      headerAction={headerAction}
    />
  );
}

function AccessGatedProviderSettings({
  environment,
  operateAccess,
  deviceTabs,
  targetInstanceId,
  projectIds,
  headerAction,
}: {
  readonly environment: EnvironmentPresentation;
  readonly operateAccess: ProviderOperateAccess;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds: readonly ProjectId[];
  readonly headerAction?: ReactNode;
}) {
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess,
  });
  if (access.kind !== "editable" && access.kind !== "read-only") {
    return (
      <EnvironmentUnavailablePlaceholder
        environment={environment}
        access={access}
        deviceTabs={deviceTabs}
        headerAction={headerAction}
      />
    );
  }
  return (
    <EnvironmentProviderSettings
      environmentId={environment.environmentId}
      environmentLabel={environment.label}
      readOnly={access.kind === "read-only"}
      deviceTabs={deviceTabs}
      targetInstanceId={targetInstanceId}
      projectIds={projectIds}
      headerAction={headerAction}
    />
  );
}

const NO_PROJECT_IDS: readonly ProjectId[] = [];
const NO_FAVORITES: UnifiedSettings["favorites"] = [];

export function EnvironmentProviderSettings({
  environmentId,
  environmentLabel,
  readOnly = false,
  deviceTabs,
  targetInstanceId,
  projectIds = NO_PROJECT_IDS,
  headerAction,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly deviceTabs?: ReactNode;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly projectIds?: readonly ProjectId[];
  readonly readOnly?: boolean;
  readonly headerAction?: ReactNode;
}) {
  const resolveNow = useMessages();
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const settings = useEnvironmentSettings(environmentId);
  const managedPolicy = useManagedPolicy(environmentId);
  // A policy that allows no provider leaves nothing to add.
  const canAddProvider =
    !readOnly && managedPolicy?.limits?.providers?.allowedDrivers?.length !== 0;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canRefreshProviders = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const updateModelPreferences = useUpdateEnvironmentModelPreferences(environmentId);
  const toggleModelFavorite = useToggleEnvironmentModelFavorite(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const serverProviders = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  // Hide overrides on older servers that silently ignore providerInstances patches.
  const supportsProjectProviderOverrides = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectProviderInstanceOverrides === true,
  );
  const supportsProviderDeletion = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.providerInstanceDeletion === true,
  );
  const supportsProviderOrder = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.providerInstanceOrder === true,
  );
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const acceptAcpRegistryUrlAuth = useAtomCommand(serverEnvironment.acceptAcpRegistryUrlAuth, {
    reportFailure: false,
  });
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [isAddInstanceDialogOpen, setIsAddInstanceDialogOpen] = useState(false);
  const [selectedInstanceId, setSelectedInstanceId] = useState<ProviderInstanceId | null>(
    targetInstanceId ?? null,
  );
  const [pendingOrder, setPendingOrder] = useState<{
    readonly environmentId: EnvironmentId;
    readonly nextOrder: readonly ProviderInstanceId[];
  } | null>(null);
  const [updatingProviderInstanceIds, setUpdatingProviderInstanceIds] = useState<
    ReadonlySet<ProviderInstanceId>
  >(() => new Set());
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
            title: t("Authentication request expired"),
            description: t("Refresh the provider and start the authentication flow again."),
          });
          return;
        }
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: t("Could not continue authentication"),
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, resolveNow) ?? error.message)
                : gt`The authentication request expired.`,
          });
        }
      });
    },
  );

  const visibleProviderSettings = PROVIDER_SETTINGS.filter(
    (providerSettings) =>
      providerSettings.provider !== "cursor" ||
      serverProviders.some(
        (provider) =>
          provider.instanceId === defaultInstanceIdForDriver(ProviderDriverKind.make("cursor")),
      ),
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
        console.warn("Failed to refresh providers", {
          operation: "refresh-providers",
          environmentId: refreshedEnvironmentId,
          ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
        });
      }
    })();
  };

  const runProviderUpdate = useStableCallback(
    async (
      candidate: Pick<ProviderSettingsUpdateCandidate, "driver" | "instanceId">,
      targetVersion?: string,
    ) => {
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

  interface InstanceRow {
    readonly instanceId: ProviderInstanceId;
    /** Undefined for a default slot the user never configured. */
    readonly explicitInstance: ProviderInstanceConfig | undefined;
    readonly driver: ProviderDriverKind;
    readonly isDefault: boolean;
    readonly isDirty?: boolean;
  }

  const instancesByDriver = new Map<
    ProviderDriverKind,
    Array<[ProviderInstanceId, ProviderInstanceConfig]>
  >();
  for (const [rawId, instance] of Object.entries(settings.providerInstances ?? {})) {
    const driver = instance.driver;
    const list = instancesByDriver.get(driver) ?? [];
    list.push([rawId as ProviderInstanceId, instance]);
    instancesByDriver.set(driver, list);
  }

  const rows: InstanceRow[] = [];
  const visibleDriverKinds = new Set<ProviderDriverKind>(
    visibleProviderSettings.map((providerSettings) => providerSettings.provider),
  );

  for (const providerSettings of visibleProviderSettings) {
    const driver = providerSettings.provider;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    const explicitInstance = settings.providerInstances?.[defaultInstanceId];
    // An instance of another driver can own this id; it is listed under its own driver.
    const slotTakenByOtherDriver =
      explicitInstance !== undefined && explicitInstance.driver !== driver;
    const isDirty = explicitInstance !== undefined;
    const hasDefaultSlot = providerSettings.hasDefaultInstance || explicitInstance !== undefined;
    if (
      !settings.removedProviderInstances?.includes(defaultInstanceId) &&
      hasDefaultSlot &&
      !slotTakenByOtherDriver &&
      (driver === "codex" ||
        driver === "claudeAgent" ||
        isDirty ||
        resolveProviderInstanceEnabled(explicitInstance ?? { driver }) ||
        defaultInstanceId === targetInstanceId)
    ) {
      rows.push({
        instanceId: defaultInstanceId,
        explicitInstance,
        driver,
        isDefault: true,
        isDirty,
      });
    }
    for (const [id, instance] of instancesByDriver.get(providerSettings.provider) ?? []) {
      if (id === defaultInstanceId) continue;
      rows.push({
        instanceId: id,
        explicitInstance: instance,
        driver: instance.driver,
        isDefault: false,
      });
    }
  }
  for (const [driver, list] of instancesByDriver) {
    if (visibleDriverKinds.has(driver)) continue;
    for (const [id, instance] of list) {
      rows.push({
        instanceId: id,
        explicitInstance: instance,
        driver: instance.driver,
        isDefault: false,
      });
    }
  }

  const persistedOrder = normalizeProviderInstanceOrder(settings.providerInstanceOrder);
  const activePendingOrder =
    pendingOrder !== null &&
    pendingOrder.environmentId === environmentId &&
    !providerInstanceOrdersEqual(persistedOrder, pendingOrder.nextOrder)
      ? pendingOrder.nextOrder
      : null;
  if (pendingOrder !== null && activePendingOrder === null) {
    setPendingOrder(null);
  }
  const effectiveProviderInstanceOrder = activePendingOrder ?? persistedOrder;
  const sortedRows = sortByProviderInstanceOrder(rows, effectiveProviderInstanceOrder);
  const orderedInstanceIds = sortedRows.map((row) => row.instanceId);
  const canReorder =
    !readOnly &&
    supportsProviderOrder &&
    sortedRows.length >= 2 &&
    !isManagedSettingPath(managedPolicy, "providerInstanceOrder");
  const sensors = useSensors(
    useSensor(ProviderRowPointerSensor, PROVIDER_ROW_DRAG_SENSOR_OPTIONS),
    useSensor(ProviderRowTouchSensor, PROVIDER_ROW_DRAG_SENSOR_OPTIONS),
    useSensor(KeyboardSensor, PROVIDER_ROW_KEYBOARD_SENSOR_OPTIONS),
  );

  const targetInstanceMissing =
    targetInstanceId !== undefined &&
    selectedInstanceId === targetInstanceId &&
    !sortedRows.some((row) => row.instanceId === targetInstanceId);
  const selectedRow =
    sortedRows.find((row) => row.instanceId === selectedInstanceId) ??
    (targetInstanceMissing ? null : (sortedRows[0] ?? null));

  const handleProviderDragStart = () => {
    if (selectedInstanceId === null && selectedRow !== null) {
      setSelectedInstanceId(selectedRow.instanceId);
    }
  };

  const handleProviderDragEnd = (event: DragEndEvent) => {
    if (!canReorder || event.over === null || event.active.id === event.over.id) {
      return;
    }
    const activeId = event.active.id as ProviderInstanceId;
    const overId = event.over.id as ProviderInstanceId;
    const oldIndex = orderedInstanceIds.indexOf(activeId);
    const newIndex = orderedInstanceIds.indexOf(overId);
    if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) {
      return;
    }
    if (selectedInstanceId === null && selectedRow !== null) {
      setSelectedInstanceId(selectedRow.instanceId);
    }
    const nextOrder = reorderProviderInstanceOrder(
      effectiveProviderInstanceOrder,
      orderedInstanceIds,
      oldIndex,
      newIndex,
    );
    if (providerInstanceOrdersEqual(nextOrder, persistedOrder)) {
      setPendingOrder(null);
    } else {
      setPendingOrder({ environmentId, nextOrder });
    }
    updateSettings(
      { providerInstanceOrder: [...nextOrder] },
      {
        onFailed: () =>
          setPendingOrder((current) =>
            current !== null &&
            current.environmentId === environmentId &&
            providerInstanceOrdersEqual(current.nextOrder, nextOrder)
              ? null
              : current,
          ),
      },
    );
  };

  const handleProviderDragCancel = () => {};

  const persistInstance = async (
    instanceId: ProviderInstanceId,
    next: ProviderInstanceConfig,
    textGenerationModelSelection?: Parameters<
      typeof buildProviderInstanceUpdatePatch
    >[0]["textGenerationModelSelection"],
  ) => {
    const { providerInstances: _providerInstances, ...patch } = buildProviderInstanceUpdatePatch({
      settings,
      instanceId,
      instance: next,
      textGenerationModelSelection,
    });
    const result = await persistProviderInstance(
      { operation: "upsert", instanceId, instance: next },
      patch,
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update provider instance`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`The settings update failed.`,
      });
      return false;
    }
    if (
      result._tag === "Success" &&
      providerInstanceFieldsDropped(next, result.value.providerInstances?.[instanceId])
    ) {
      toastManager.add({
        type: "error",
        title: gt`Could not update provider instance`,
        description: gt`This environment does not support this setting. Update T3 Code on it.`,
      });
      return false;
    }
    return result._tag !== "Failure";
  };

  const updateInstance = useStableCallback(
    (
      instanceId: ProviderInstanceId,
      previous: ProviderInstanceConfig,
      next: ProviderInstanceConfig,
    ) => {
      const isDisabling = next.enabled === false && resolveProviderInstanceEnabled(previous);
      const textGenerationModelSelection =
        isDisabling && readEnvironmentScope(environmentId, AuthSettingsWriteScope)
          ? textGenerationResetOnProviderDisable({
              settings,
              resolvedInstanceId: resolveAppModelSelectionState(settings, serverProviders)
                .instanceId,
              disabledInstanceId: instanceId,
            })
          : undefined;
      return persistInstance(instanceId, next, textGenerationModelSelection);
    },
  );

  const enableInstance = useStableCallback(
    (instanceId: ProviderInstanceId, next: ProviderInstanceConfig) =>
      persistInstance(instanceId, next),
  );

  const deleteInstance = useStableCallback(
    async (instanceId: ProviderInstanceId, instance: ProviderInstanceConfig) => {
      if (!supportsProviderDeletion) {
        toastManager.add({
          type: "error",
          title: t("Update this environment's server to remove providers."),
        });
        return;
      }
      const confirmed = await confirmProviderInstanceRemoval(
        t("Remove {name}?", { name: providerInstanceName(instance) }),
        t(
          "Active sessions will be stopped. Saved settings and unused T3-managed resources will be removed. Personal CLI installations and configuration will be kept.",
        ),
      );
      if (!confirmed) return;
      const updateResult = await persistProviderInstance({
        operation: "delete",
        instanceId,
      });
      if (updateResult._tag === "Failure") {
        if (isAtomCommandInterrupted(updateResult)) return;
        const error = squashAtomCommandFailure(updateResult);
        const cleanupFailed =
          isServerSettingsError(error) && error.operation === "remove-provider-resources";
        toastManager.add({
          type: cleanupFailed ? "warning" : "error",
          title: t(
            cleanupFailed
              ? "Provider deleted, but managed files remain"
              : "Could not delete provider instance",
          ),
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, resolveNow) ?? error.message)
              : cleanupFailed
                ? gt`Managed binary cleanup failed.`
                : t("The settings update failed."),
        });
        return;
      }
    },
  );

  const resetDefaultInstance = useStableCallback(async (driverKind: ProviderDriverKind) => {
    const instanceId = defaultInstanceIdForDriver(driverKind);
    const instance = settings.providerInstances?.[instanceId] ?? { driver: driverKind };
    const turnsOff =
      resolveProviderInstanceEnabled(instance) &&
      !resolveProviderInstanceEnabled({ driver: driverKind });
    const confirmed = await confirmProviderInstanceRemoval(
      t("Reset the {name} provider to its defaults?", { name: providerInstanceName(instance) }),
      t("Its saved settings, including any custom binary path, will be removed.") +
        (turnsOff ? ` ${t("It will also be turned off.")}` : ""),
    );
    if (!confirmed) return;
    const result = await persistProviderInstance({ operation: "remove", instanceId });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not reset provider instance`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : gt`The settings update failed.`,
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

  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const stableUpdateModelPreferences = useStableCallback(updateModelPreferences);
  const stableToggleModelFavorite = useStableCallback(toggleModelFavorite);
  const selectInstance = (nextInstanceId: ProviderInstanceId) => {
    setSelectedInstanceId(nextInstanceId);
    setMobileDetailOpen(true);
  };
  const actions: ProviderInstanceRowActions = {
    acceptUrlAuthentication,
    runProviderUpdate,
    updateInstance,
    enableInstance,
    deleteInstance,
    resetDefaultInstance,
    writeProjectOverride,
    updateModelPreferences: stableUpdateModelPreferences,
    toggleModelFavorite: stableToggleModelFavorite,
    selectInstance,
  };
  // resolveModelPreferences falls back to a fresh `[]`; keep it stable for the rows.
  const favorites = settings.favorites.length > 0 ? settings.favorites : NO_FAVORITES;

  const representativeProjectId = projectIds[0];
  const renderProviderInstance = (
    row: InstanceRow,
    mode: "list" | "editor",
    listButtonSortable?: ProviderListButtonSortable,
  ) => {
    const showProjectOverride =
      representativeProjectId !== undefined && supportsProjectProviderOverrides;
    return (
      <ProviderInstanceRow
        key={row.instanceId}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        instanceId={row.instanceId}
        driver={row.driver}
        explicitInstance={row.explicitInstance}
        isDefault={row.isDefault}
        isDirty={row.isDirty === true}
        mode={mode}
        selected={mode === "list" && selectedRow?.instanceId === row.instanceId}
        listButtonSortable={listButtonSortable}
        readOnly={readOnly}
        canWriteSettings={canWriteSettings}
        liveProvider={serverProviders.find((candidate) => candidate.instanceId === row.instanceId)}
        isUpdateDispatching={updatingProviderInstanceIds.has(row.instanceId)}
        showProjectOverride={showProjectOverride}
        projectOverrideValue={
          showProjectOverride
            ? settings.projectSettingsOverrides[representativeProjectId]?.providerInstances?.[
                row.instanceId
              ]?.enabled
            : undefined
        }
        projectOverrideEffectiveEnabled={
          showProjectOverride
            ? resolveProjectProviderInstanceEnabled(
                settings,
                representativeProjectId,
                row.instanceId,
              )
            : false
        }
        modelPreferences={settings.providerModelPreferences?.[row.instanceId]}
        favorites={favorites}
        actions={actions}
      />
    );
  };

  const rowLabelById = new Map(
    sortedRows.map((row) => [
      row.instanceId,
      row.explicitInstance?.displayName?.trim() ||
        serverProviders.find((candidate) => candidate.instanceId === row.instanceId)?.displayName ||
        providerClients.get(row.driver)?.label ||
        String(row.driver),
    ]),
  );
  const providerDisplayNameFor = (id: string | number) =>
    rowLabelById.get(id as ProviderInstanceId) ?? String(id);

  return (
    <>
      <SettingsSection
        {...searchableSetting("providers")}
        variant="plain"
        headerAction={
          headerAction ?? (
            <div className="flex min-w-0 items-center gap-2 sm:-me-2">
              <ProviderUpdatesAction environmentIds={[environmentId]} />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={isRefreshingProviders || !canRefreshProviders}
                      aria-busy={isRefreshingProviders}
                      onClick={() => void refreshProviders()}
                    >
                      <RefreshIcon refreshing={isRefreshingProviders} />
                      <span className="sr-only">{t("Refresh provider status")}</span>
                      <span className="hidden min-w-0 truncate sm:inline">
                        {isRefreshingProviders ? (
                          t("Refreshing providers")
                        ) : (
                          <ProviderLastChecked environmentId={environmentId} />
                        )}
                      </span>
                    </Button>
                  }
                />
                <TooltipPopup side="top">{t("Refresh provider status")}</TooltipPopup>
              </Tooltip>
            </div>
          )
        }
      >
        {deviceTabs ? (
          <div className="flex min-h-11 min-w-0 items-center gap-2 px-3 sm:px-4">{deviceTabs}</div>
        ) : null}
        {readOnly ? (
          <SettingsGroup divided={false} className="overflow-hidden">
            <SettingsRow
              title={gt`Limited permissions`}
              description={gt`This session can view ${{ environment: environmentLabel }}'s providers but can't change their settings.`}
            />
          </SettingsGroup>
        ) : null}
        <SettingsGroup
          divided={false}
          className={cn(
            providerCardHeightClassName,
            "min-w-0 overflow-hidden @min-[48rem]/providers:grid @min-[48rem]/providers:grid-cols-[17rem_minmax(0,1fr)] @min-[48rem]/providers:grid-rows-[minmax(0,1fr)]",
          )}
        >
          <div
            className={cn(
              "min-w-0 border-b border-border/60 bg-muted/10 @min-[48rem]/providers:flex @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-col @min-[48rem]/providers:border-r @min-[48rem]/providers:border-b-0",
              mobileDetailOpen && "@max-[48rem]/providers:hidden",
            )}
          >
            <ScrollArea
              scrollFade
              chainVerticalScroll
              className="@min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-1"
            >
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                modifiers={PROVIDER_ROW_DND_MODIFIERS}
                accessibility={{
                  screenReaderInstructions: {
                    draggable: gt`Press Space to reorder, arrow keys to move, Space to drop, or Escape to cancel. Press Enter to select.`,
                  },
                  announcements: {
                    onDragStart: ({ active }) =>
                      gt`Picked up ${{ provider: providerDisplayNameFor(active.id) }}.`,
                    onDragOver: ({ active, over }) =>
                      over
                        ? gt`Moved ${{ provider: providerDisplayNameFor(active.id) }} to position ${{
                            position: orderedInstanceIds.indexOf(over.id as ProviderInstanceId) + 1,
                          }} of ${{ total: orderedInstanceIds.length }}.`
                        : gt`${{ provider: providerDisplayNameFor(active.id) }} is no longer over a droppable area.`,
                    onDragEnd: ({ active, over }) =>
                      over
                        ? gt`Dropped ${{ provider: providerDisplayNameFor(active.id) }} at position ${{
                            position: orderedInstanceIds.indexOf(over.id as ProviderInstanceId) + 1,
                          }} of ${{ total: orderedInstanceIds.length }}.`
                        : gt`Dropped ${{ provider: providerDisplayNameFor(active.id) }}.`,
                    onDragCancel: ({ active }) =>
                      gt`Reordering ${{ provider: providerDisplayNameFor(active.id) }} cancelled.`,
                  },
                }}
                onDragStart={handleProviderDragStart}
                onDragEnd={handleProviderDragEnd}
                onDragCancel={handleProviderDragCancel}
              >
                <SortableContext items={orderedInstanceIds} strategy={verticalListSortingStrategy}>
                  <div className="divide-y divide-border/50">
                    {sortedRows.map((row) => (
                      <SortableProviderInstanceRow
                        key={row.instanceId}
                        instanceId={row.instanceId}
                        disabled={!canReorder}
                      >
                        {(activatorProps) => renderProviderInstance(row, "list", activatorProps)}
                      </SortableProviderInstanceRow>
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
              {canAddProvider ? (
                <button
                  type="button"
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground sm:px-4",
                    sortedRows.length > 0 && "border-t border-border/50",
                  )}
                  onClick={() => setIsAddInstanceDialogOpen(true)}
                >
                  <PlusIcon className="size-4 shrink-0" />
                  {t("Add provider")}
                </button>
              ) : null}
            </ScrollArea>
            {canReorder ? (
              <p className="shrink-0 border-t border-border/50 px-3 py-2 text-2xs text-muted-foreground/80 sm:px-4">
                {gt`Long-press and drag to reorder providers.`}
              </p>
            ) : null}
          </div>

          <div
            data-provider-detail
            className={cn(
              "min-w-0 @min-[48rem]/providers:min-h-0",
              !mobileDetailOpen && "@max-[48rem]/providers:hidden",
            )}
          >
            {mobileDetailOpen ? (
              <div className="flex items-center border-b border-border/50 px-3 py-2 @min-[48rem]/providers:hidden">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-ms-1"
                  onClick={() => setMobileDetailOpen(false)}
                >
                  <ArrowLeftIcon aria-hidden className="size-4" />
                  <span>{t("Providers")}</span>
                </Button>
              </div>
            ) : null}
            {selectedRow ? (
              <ScrollArea scrollFade chainVerticalScroll className="@min-[48rem]/providers:h-full">
                {/* Flat sections separate major groups with one hairline and keep inner rows airy. */}
                <div data-provider-detail-sections className="divide-y divide-border/50 pb-6">
                  {renderProviderInstance(selectedRow, "editor")}
                </div>
              </ScrollArea>
            ) : (
              <div className="p-6 text-sm text-muted-foreground">
                {targetInstanceMissing
                  ? t("This provider instance is no longer available on this device.")
                  : t("No providers configured.")}
              </div>
            )}
          </div>
        </SettingsGroup>
      </SettingsSection>

      <UsageProviderSettings
        key={`usage-providers:${environmentId}`}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        sources={settings.usageLimitSources}
        readOnly={readOnly}
      />

      {/* The server drops text generators under a provider allow-list. */}
      {managedPolicy?.limits?.providers?.allowedDrivers === undefined ? (
        <TextGeneratorsSettings
          key={`text-generators:${environmentId}`}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          providers={serverProviders}
          readOnly={readOnly}
        />
      ) : null}

      <VirtualModelsSettings
        key={`virtual-models:${environmentId}`}
        environmentId={environmentId}
        providers={serverProviders}
        readOnly={readOnly}
      />
      <SettingsSection title={t("Advanced")}>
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
        <SettingsRow
          id={searchableSetting("provider-health-check-interval").id}
          title={
            <span className="inline-flex items-center gap-1.5">
              {t(searchableSetting("provider-health-check-interval").title)}
              <PolicyTooltip>
                {t(
                  "This interval is configured here, then the shared Background activity policy decides whether provider probes may run when the timer fires. Custom intervals appear as Advanced in Maintenance settings.",
                )}
              </PolicyTooltip>
            </span>
          }
          description={t(
            "Refresh provider status, versions, and models in the background. Set to 0 to disable.",
          )}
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
        <CompactIdleThreadsRow />
        <BackgroundCompactionRow />
      </SettingsSection>

      {isAddInstanceDialogOpen && !readOnly ? (
        <AddProviderInstanceDialog
          open
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          onOpenChange={setIsAddInstanceDialogOpen}
          onCreated={setSelectedInstanceId}
        />
      ) : null}
    </>
  );
}

interface ProviderInstanceRowActions {
  readonly acceptUrlAuthentication: (
    instanceId: ProviderInstanceId,
    action: AcpRegistryUrlAuthAction,
  ) => void;
  readonly runProviderUpdate: (
    candidate: Pick<ProviderSettingsUpdateCandidate, "driver" | "instanceId">,
    targetVersion?: string,
  ) => Promise<void>;
  readonly updateInstance: (
    instanceId: ProviderInstanceId,
    previous: ProviderInstanceConfig,
    next: ProviderInstanceConfig,
  ) => Promise<boolean>;
  readonly enableInstance: (
    instanceId: ProviderInstanceId,
    next: ProviderInstanceConfig,
  ) => Promise<boolean>;
  readonly deleteInstance: (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  ) => Promise<void>;
  readonly resetDefaultInstance: (driverKind: ProviderDriverKind) => Promise<void>;
  readonly writeProjectOverride: (
    instanceId: ProviderInstanceId,
    next: boolean | undefined,
  ) => void;
  readonly updateModelPreferences: ReturnType<typeof useUpdateEnvironmentModelPreferences>;
  readonly toggleModelFavorite: ReturnType<typeof useToggleEnvironmentModelFavorite>;
  readonly selectInstance: (instanceId: ProviderInstanceId) => void;
}

const NO_MODELS: ReadonlyArray<string> = [];

/** Stable props let this boundary return cached cards even when settings rebuild parent row elements. */
function ProviderInstanceRow({
  environmentId,
  environmentLabel,
  instanceId,
  driver,
  explicitInstance,
  isDefault,
  isDirty,
  mode,
  selected,
  listButtonSortable,
  readOnly,
  canWriteSettings,
  liveProvider,
  isUpdateDispatching,
  showProjectOverride,
  projectOverrideValue,
  projectOverrideEffectiveEnabled,
  modelPreferences,
  favorites,
  actions,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly explicitInstance: ProviderInstanceConfig | undefined;
  readonly isDefault: boolean;
  readonly isDirty: boolean;
  readonly mode: "list" | "editor";
  readonly selected: boolean;
  readonly listButtonSortable?: ProviderListButtonSortable | undefined;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly liveProvider: ServerProvider | undefined;
  readonly isUpdateDispatching: boolean;
  readonly showProjectOverride: boolean;
  readonly projectOverrideValue: boolean | undefined;
  readonly projectOverrideEffectiveEnabled: boolean;
  readonly modelPreferences:
    | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
    | undefined;
  readonly favorites: UnifiedSettings["favorites"];
  readonly actions: ProviderInstanceRowActions;
}) {
  const resolveNow = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const canRefreshModels = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [isSyncingModels, setIsSyncingModels] = useState(false);
  const syncingRef = useRef(false);
  const syncModels = async () => {
    if (syncingRef.current || !readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return;
    syncingRef.current = true;
    setIsSyncingModels(true);
    const result = await refreshServerProviders({
      environmentId,
      input: { instanceId, refreshModels: true },
    }).finally(() => {
      syncingRef.current = false;
      setIsSyncingModels(false);
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not sync models`,
        description: thrownErrorMessage(error, resolveNow) ?? gt`The model sync failed.`,
      });
    } else if (result._tag === "Success") {
      const provider = result.value.providers.find(
        (candidate) => candidate.instanceId === instanceId,
      );
      if (provider?.status !== "ready" && provider?.message) {
        toastManager.add({
          type: "error",
          title: gt`Could not sync models`,
          description: provider.message,
        });
      }
    }
  };
  const allProjects = useProjects();
  const secretSources = useSecretSources(environmentId);
  const acpProjects =
    mode === "editor" && liveProvider?.driver === "acpRegistry"
      ? allProjects.filter((project) => project.environmentId === environmentId)
      : undefined;
  const instance = explicitInstance ?? { driver };
  const driverOption = providerClients.get(driver);
  const updateCandidate =
    liveProvider !== undefined &&
    (isProviderSettingsUpdateCandidate(liveProvider) ||
      getProviderReinstallCommand(liveProvider) !== null)
      ? liveProvider
      : undefined;
  const isInstanceUpdateRunning =
    isUpdateDispatching || (liveProvider !== undefined && isProviderUpdateActive(liveProvider));
  const hiddenModels = modelPreferences?.hiddenModels ?? NO_MODELS;
  const modelOrder = modelPreferences?.modelOrder ?? NO_MODELS;
  const favoriteModels = Arr.filterMap(favorites, (favorite) =>
    favorite.provider === instanceId ? Result.succeed(favorite.model) : Result.failVoid,
  );
  const resetLabel = driverOption?.label ?? String(driver);
  const projectOverride = showProjectOverride
    ? {
        value: projectOverrideValue,
        effectiveEnabled: projectOverrideEffectiveEnabled,
        onChange: (next: boolean) => actions.writeProjectOverride(instanceId, next),
        onReset: () => actions.writeProjectOverride(instanceId, undefined),
      }
    : undefined;
  const environmentCapabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))
    ?.environment.capabilities;
  const showsConnectionControls = Boolean(
    (driver === "codex" || driver === "claudeAgent") &&
    (environmentCapabilities?.providerConnectionProfiles ||
      (driver === "codex" && environmentCapabilities?.codexByok)),
  );
  const codexSetupMode = driver === "codex" ? readCodexSetupMode(instance.config) : null;
  const codexManaged = driver === "codex" && codexSetupMode === "managed";
  const codexByok = driver === "codex" && codexConnectionMode(instance.config) === "byok";
  const codexSource = driver === "codex" ? codexRuntimeSource(instance.config) : null;
  const claudeByok = driver === "claudeAgent" && isClaudeByok(instance.config);
  const claudeManaged =
    driver === "claudeAgent" &&
    instance.config !== null &&
    typeof instance.config === "object" &&
    "setupMode" in instance.config &&
    instance.config.setupMode === "managed";
  const showCodexRuntimeInstall =
    mode === "editor" &&
    driver === "codex" &&
    !readOnly &&
    Boolean(liveProvider?.setup?.canInstall);
  const showClaudeRuntimeInstall =
    mode === "editor" &&
    driver === "claudeAgent" &&
    !readOnly &&
    Boolean(claudeManaged || liveProvider?.setup?.canInstall);
  const showsAccountInSetup =
    mode === "editor" &&
    !readOnly &&
    liveProvider !== undefined &&
    (codexManaged
      ? Boolean(liveProvider.setup?.canAuthenticate)
      : driver === "codex" || driver === "claudeAgent"
        ? !codexByok && !claudeByok && Boolean(liveProvider.setup?.canAuthenticate)
        : driver === "antigravity"
          ? liveProvider.setup !== undefined && liveProvider.setup.canAuthenticate !== false
          : Boolean(liveProvider.setup?.canAuthenticate));
  const recommendedVersion = liveProvider?.compatibilityAdvisory?.recommendedVersion;
  const canInstallRecommended =
    !readOnly &&
    liveProvider !== undefined &&
    Boolean(liveProvider.compatibilityAdvisory?.message) &&
    Boolean(recommendedVersion) &&
    liveProvider.versionAdvisory?.canInstallVersion === true;

  return (
    <ProviderInstanceCard
      environmentId={environmentId}
      secretSources={secretSources}
      acpProjects={acpProjects}
      projectOverride={projectOverride}
      onAcceptUrlAuth={
        readOnly ? undefined : (action) => actions.acceptUrlAuthentication(instanceId, action)
      }
      instanceId={instanceId}
      instance={instance}
      driverOption={driverOption}
      liveProvider={liveProvider}
      mode={mode}
      selected={selected}
      listButtonSortable={listButtonSortable}
      onSelect={mode === "list" ? () => actions.selectInstance(instanceId) : undefined}
      readOnly={readOnly}
      showsConnectionControls={showsConnectionControls}
      showsAccountInSetup={showsAccountInSetup}
      runtime={
        mode === "editor" && codexManaged ? (
          <CodexManagedRuntimeFields
            environmentId={environmentId}
            instanceId={instanceId}
            provider={liveProvider}
            hideRuntimeUpdate={showCodexRuntimeInstall}
          />
        ) : undefined
      }
      canWriteSettings={canWriteSettings}
      account={
        mode === "editor" && codexManaged ? (
          <CodexSetupSection
            environmentId={environmentId}
            instanceId={instanceId}
            provider={liveProvider}
            mode={codexSetupMode}
            enabled={resolveProviderInstanceEnabled(instance)}
            readOnly={readOnly}
            allowExistingCli={!showsConnectionControls}
            hideRuntimeUpdate={showCodexRuntimeInstall}
            onModeChange={(setupMode) =>
              actions.enableInstance(instanceId, {
                ...instance,
                enabled: true,
                config: {
                  ...(instance.config !== null && typeof instance.config === "object"
                    ? instance.config
                    : {}),
                  enabled: true,
                  setupMode,
                  ...(instance.config !== null &&
                  typeof instance.config === "object" &&
                  "connectionMode" in instance.config
                    ? { connectionMode: setupMode === "managed" ? "chatgpt" : "existing" }
                    : {}),
                },
              })
            }
          />
        ) : mode === "editor" &&
          (driver === "codex" || driver === "claudeAgent") &&
          !codexByok &&
          !claudeByok &&
          !readOnly &&
          liveProvider?.setup?.canAuthenticate ? (
          <ProviderAuthenticationSection
            key={`${environmentId}:${instanceId}`}
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={liveProvider}
            readOnly={readOnly}
          />
        ) : null
      }
      runtimeInstall={
        showCodexRuntimeInstall || showClaudeRuntimeInstall ? (
          <ProviderSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={liveProvider}
            binaryPath={
              driver === "codex"
                ? codexSource === "managed"
                  ? undefined
                  : configuredBinaryPath(instance.config)
                : claudeManaged
                  ? undefined
                  : configuredBinaryPath(instance.config)
            }
            enabled={resolveProviderInstanceEnabled(instance)}
            readOnly={readOnly}
            onEnable={() => actions.enableInstance(instanceId, { ...instance, enabled: true })}
            displayName={driverOption?.label ?? liveProvider?.displayName ?? String(driver)}
            managedRuntime={driver === "codex" ? codexSource === "managed" : claudeManaged}
            showEnvironmentRow={false}
            showAuthentication={false}
          />
        ) : null
      }
      setup={
        mode === "editor" && driver === "antigravity" ? (
          <ProviderSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={liveProvider}
            binaryPath={configuredBinaryPath(instance.config)}
            authMethod={readAntigravityAuthMethod(instance.config)}
            enabled={resolveProviderInstanceEnabled(instance)}
            readOnly={readOnly}
            onEnable={() => actions.enableInstance(instanceId, { ...instance, enabled: true })}
            displayName={driverOption?.label ?? "Antigravity"}
            managedRuntime
            showEnvironmentRow={false}
          />
        ) : mode === "editor" &&
          driver !== "codex" &&
          driver !== "claudeAgent" &&
          !readOnly &&
          liveProvider?.setup?.canInstall ? (
          // The server offers install only for the default command, so no binary path is custom here.
          <ProviderSetupSection
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={liveProvider}
            enabled={resolveProviderInstanceEnabled(instance)}
            readOnly={readOnly}
            onEnable={() => actions.enableInstance(instanceId, { ...instance, enabled: true })}
            displayName={driverOption?.label ?? liveProvider.displayName ?? String(driver)}
            showEnvironmentRow={false}
          />
        ) : mode === "editor" &&
          driver !== "codex" &&
          driver !== "claudeAgent" &&
          !readOnly &&
          liveProvider &&
          (liveProvider.setup?.canAuthenticate ||
            (liveProvider.driver === "acpRegistry" &&
              liveProvider.installed &&
              (liveProvider.nativeSessions === undefined ||
                Boolean(liveProvider.setup?.documentationUrl)))) ? (
          <ProviderAuthenticationSection
            key={`${environmentId}:${instanceId}`}
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            provider={liveProvider}
            readOnly={readOnly}
          />
        ) : mode === "editor" &&
          !readOnly &&
          driver === "cursor" &&
          liveProvider?.setup?.canAuthenticate === false ? (
          <SettingsRow
            title={t("Grok Build account")}
            description={t(
              "Using CURSOR_API_KEY. Remove it from this provider's environment to use browser sign-in.",
            )}
          />
        ) : null
      }
      onUpdate={(next) => actions.updateInstance(instanceId, instance, next)}
      onDelete={mode === "editor" ? () => actions.deleteInstance(instanceId, instance) : undefined}
      headerAction={
        mode === "editor" && isDefault && isDirty ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ provider: resetLabel }} provider settings to default`}
            onClick={() => actions.resetDefaultInstance(driver)}
          />
        ) : null
      }
      hiddenModels={hiddenModels}
      favoriteModels={favoriteModels}
      modelOrder={modelOrder}
      onSyncModels={
        mode === "editor" &&
        canRefreshModels &&
        driver === "codex" &&
        codexSetupMode !== "managed" &&
        liveProvider?.enabled &&
        liveProvider.installed
          ? () => void syncModels()
          : undefined
      }
      isSyncingModels={isSyncingModels}
      onHiddenModelsChange={(next, affectedModels) => {
        const hidden = new Set(next);
        void actions.updateModelPreferences({
          setModelsHidden: affectedModels.map((model) => ({
            provider: instanceId,
            model,
            hidden: hidden.has(model),
          })),
        });
      }}
      onToggleFavorite={(model) => {
        void actions.toggleModelFavorite(instanceId, model);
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
      onInstallRecommended={
        canInstallRecommended
          ? () => {
              void actions.runProviderUpdate(liveProvider, recommendedVersion ?? undefined);
            }
          : undefined
      }
      onRunUpdate={
        !readOnly && updateCandidate
          ? () => {
              if (!isInstanceUpdateRunning) void actions.runProviderUpdate(updateCandidate);
            }
          : undefined
      }
      isUpdating={isInstanceUpdateRunning}
    />
  );
}
