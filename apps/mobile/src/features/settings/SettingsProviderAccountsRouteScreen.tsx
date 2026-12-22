import { useNavigation, usePreventRemove } from "@react-navigation/native";
import { ProviderDraftGuard, useProviderDraftGuard } from "./ProviderDraftGuard";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { codexConnectionMode, CODEX_BYOK_LABEL } from "@t3tools/shared/codexByok";
import { CLAUDE_BYOK_LABEL, isClaudeByok } from "@t3tools/shared/claudeByok";
import {
  normalizeProviderInstanceOrder,
  reorderProviderInstanceOrder,
  sortByProviderInstanceOrder,
} from "@t3tools/shared/providerOrder";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  defaultInstanceIdForDriver,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ProviderInstanceId,
  isManagedDriverAllowed,
  isManagedSettingPath,
  type ProviderAuthResponse,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { useAtomValue } from "@effect/atom-react";
import { Fragment, useRef, useState, type ReactNode } from "react";
import { VirtualModelSections } from "./VirtualModelSections";
import { Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { MenuAction } from "@react-native-menu/menu";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListRow } from "../../components/ui/ListRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AddProviderConnection } from "./AddProviderConnection";
import { ClaudeAccount } from "./ClaudeAccounts";
import { CLAUDE_DRIVER } from "./claude-accounts";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { ClaudeByokEditor } from "./ClaudeByokProviderSettings";
import { ClaudeInstallationControls } from "./ClaudeInstallationControls";
import { ProviderSwipeRow, type ProviderRowRenderer } from "./ProviderSwipeRow";
import {
  SortableProviderRows,
  type SortableReorderAccessibilityProps,
} from "./SortableProviderRows";

import {
  canManageProvider,
  needsProviderSummary,
  providerSummaryStatus,
} from "./provider-accounts.logic";

export function SettingsProviderAccountsRouteScreen() {
  return (
    <ProviderDraftGuard>
      <ProviderAccountsScreen />
    </ProviderDraftGuard>
  );
}

function ProviderAccountsScreen() {
  const guard = useProviderDraftGuard()!;
  const navigation = useNavigation();
  usePreventRemove(guard.protected, ({ data }) => {
    guard.run(() => navigation.dispatch(data.action));
  });
  const t = useUiTranslation();
  const gt = useGT();
  const menu = useSettingsEnvironmentMenu();
  const wrapItems = (items: ReadonlyArray<AppBarMenuItem>): ReadonlyArray<AppBarMenuItem> =>
    items.map((item) =>
      "items" in item
        ? { ...item, items: wrapItems(item.items) }
        : {
            ...item,
            onPress: () => {
              if (item.selected && (item.id === "all" || item.id.startsWith("project:"))) return;
              guard.run(item.onPress);
            },
          },
    );
  const environmentMenu = { ...menu, items: wrapItems(menu.items) };
  const { selectedTargets, configPending } = useSettingsEnvironmentFilter();
  const permittedEnvironments = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const insets = useSafeAreaInsets();
  const [draggingEnvironments, setDraggingEnvironments] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const setEnvironmentDragging = (environmentId: string, active: boolean) =>
    setDraggingEnvironments((current) => {
      const has = current.has(environmentId);
      if (has === active) return current;
      const next = new Set(current);
      if (active) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  return (
    <SettingsScreen title={t("Providers")} menus={[environmentMenu]} guardBack={guard.protected}>
      <ScreenScrollView
        className="flex-1"
        scrollEnabled={draggingEnvironments.size === 0}
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            {configPending ? <T>Loading…</T> : t("Select a connected environment.")}
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <Fragment key={environment.environmentId}>
              {!permittedEnvironments.has(environment.environmentId) ? (
                <SettingsSection title={environment.label}>
                  <View className="gap-1 p-4">
                    <Text className="text-base text-foreground">
                      <T>Limited permissions</T>
                    </Text>
                    <Text className="text-sm text-foreground-muted">
                      {gt`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`}
                    </Text>
                  </View>
                </SettingsSection>
              ) : (
                <EnvironmentProviders
                  key={environment.environmentId}
                  environment={environment}
                  providers={managedProviders(environment, providersByEnvironment)}
                  loading={!providersByEnvironment.has(environment.environmentId)}
                  onDragActiveChange={(active) =>
                    setEnvironmentDragging(environment.environmentId, active)
                  }
                />
              )}
              <VirtualModelSections
                environment={environment}
                providers={managedProviders(environment, providersByEnvironment)}
                canManage={permittedEnvironments.has(environment.environmentId)}
              />
            </Fragment>
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

type VisibleProviderItem =
  | {
      readonly kind: "byok";
      readonly id: ProviderInstanceId;
      readonly instanceId: ProviderInstanceId;
      readonly driver: "claudeAgent" | "codex";
      readonly instance: ProviderInstanceConfig;
      readonly provider: ServerProvider | undefined;
      readonly label: string;
      readonly expanded: boolean;
    }
  | {
      readonly kind: "account" | "claudeAccount" | "summary";
      readonly id: ProviderInstanceId;
      readonly instanceId: ProviderInstanceId;
      readonly provider: ServerProvider;
      readonly label: string;
      readonly expanded: boolean;
    };

function stringArraysEqual(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function driverForVisibleItem(item: VisibleProviderItem): ProviderDriverKind {
  return item.kind === "byok" ? ProviderDriverKind.make(item.driver) : item.provider.driver;
}

function sortByDefaultProviderDriverOrder(
  items: readonly VisibleProviderItem[],
): VisibleProviderItem[] {
  if (items.length <= 1) return [...items];
  const itemsByDriver = new Map<ProviderDriverKind, VisibleProviderItem[]>();
  for (const item of items) {
    const driver = driverForVisibleItem(item);
    const list = itemsByDriver.get(driver) ?? [];
    list.push(item);
    itemsByDriver.set(driver, list);
  }
  const ordered: VisibleProviderItem[] = [];
  const knownDrivers = new Set<ProviderDriverKind>();
  const appendDriverGroup = (driver: ProviderDriverKind, group: readonly VisibleProviderItem[]) => {
    const defaultId = defaultInstanceIdForDriver(driver);
    for (const item of group) {
      if (item.instanceId === defaultId) ordered.push(item);
    }
    for (const item of group) {
      if (item.instanceId !== defaultId) ordered.push(item);
    }
  };
  for (const definition of providerClients.definitions) {
    knownDrivers.add(definition.driverKind);
    const group = itemsByDriver.get(definition.driverKind);
    if (group) appendDriverGroup(definition.driverKind, group);
  }
  for (const [driver, group] of itemsByDriver) {
    if (knownDrivers.has(driver)) continue;
    appendDriverGroup(driver, group);
  }
  return ordered;
}

function EnvironmentProviders({
  environment,
  providers,
  loading,
  onDragActiveChange,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly loading: boolean;
  readonly onDragActiveChange: (active: boolean) => void;
}) {
  const m = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const [removalError, setRemovalError] = useState<string | null>(null);
  const guard = useProviderDraftGuard();
  const [providerState, setProviderState] = useState<"enabled" | "disabled">("enabled");
  const [expandedIds, setExpandedIds] = useState<ReadonlyArray<ProviderInstanceId>>([]);
  const [isDragging, setIsDragging] = useState(false);
  const canMutate = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const showDisabled = providerState === "disabled";
  const openSwipeable = useRef<SwipeableMethods | null>(null);
  const reorderRequestIdRef = useRef(0);
  const normalizedServerOrder = normalizeProviderInstanceOrder(
    environment.serverConfig.settings.providerInstanceOrder,
  );
  const [optimisticOrder, setOptimisticOrder] = useState<{
    readonly requestId: number;
    readonly bases: ReadonlyArray<readonly ProviderInstanceId[]>;
    readonly order: readonly ProviderInstanceId[];
    readonly settled: boolean;
  } | null>(null);
  const activeOptimisticOrder = (() => {
    if (optimisticOrder === null) return null;
    if (stringArraysEqual(normalizedServerOrder, optimisticOrder.order)) {
      return optimisticOrder.settled ? null : optimisticOrder.order;
    }
    return optimisticOrder.bases.some((base) => stringArraysEqual(normalizedServerOrder, base))
      ? optimisticOrder.order
      : null;
  })();
  if (optimisticOrder !== null && activeOptimisticOrder === null) {
    setOptimisticOrder(null);
  }
  const currentOrder = activeOptimisticOrder ?? normalizedServerOrder;

  const setItemExpanded = (instanceId: ProviderInstanceId, expanded: boolean) =>
    setExpandedIds((current) =>
      expanded
        ? current.includes(instanceId)
          ? current
          : [...current, instanceId]
        : current.filter((id) => id !== instanceId),
    );

  const renderProvider = (
    provider: Pick<ServerProvider, "instanceId" | "displayName" | "driver" | "enabled">,
    content: ReactNode,
    onEdit?: () => void,
  ) => (
    <ProviderSwipeRow
      key={provider.instanceId}
      environment={environment}
      provider={{
        ...provider,
        enabled:
          environment.serverConfig.settings.providerInstances[provider.instanceId]?.enabled ??
          provider.enabled,
      }}
      swipeEnabled={!isDragging}
      onError={setRemovalError}
      beforeMutation={(action) =>
        guard ? guard.run(action, environment.environmentId, provider.instanceId) : action()
      }
      onEdit={onEdit}
      onSwipeableClose={(methods) => {
        if (openSwipeable.current === methods) openSwipeable.current = null;
      }}
      onSwipeableWillOpen={(methods) => {
        if (openSwipeable.current !== methods) openSwipeable.current?.close();
        openSwipeable.current = methods;
      }}
    >
      {content}
    </ProviderSwipeRow>
  );
  const visibleProviders = providers.filter(
    (provider) =>
      (environment.serverConfig.settings.providerInstances[provider.instanceId]?.enabled ??
        provider.enabled) !== showDisabled,
  );
  const isByok = (provider: ServerProvider) =>
    provider.driver === "codex"
      ? codexConnectionMode(
          environment.serverConfig.settings.providerInstances[provider.instanceId]?.config,
        ) === "byok"
      : isClaudeByok(
          environment.serverConfig.settings.providerInstances[provider.instanceId]?.config,
        );
  const canAddClaude = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    CLAUDE_DRIVER,
  );
  const canShowCodexByok =
    environment.serverConfig.environment.capabilities?.codexByok === true &&
    isManagedDriverAllowed(
      environment.serverConfig.managedPolicy,
      ProviderDriverKind.make("codex"),
    );
  const byokItems = (driver: "claudeAgent" | "codex"): VisibleProviderItem[] => {
    const fallbackLabel = driver === "codex" ? CODEX_BYOK_LABEL : CLAUDE_BYOK_LABEL;
    return Object.entries(environment.serverConfig.settings.providerInstances)
      .filter(
        ([, instance]) =>
          instance.driver === driver &&
          (instance.enabled ?? true) !== showDisabled &&
          (driver === "codex"
            ? codexConnectionMode(instance.config) === "byok"
            : isClaudeByok(instance.config)),
      )
      .map(([instanceId, instance]) => {
        const id = ProviderInstanceId.make(instanceId);
        return {
          kind: "byok",
          id,
          instanceId: id,
          driver,
          instance,
          provider: providers.find((provider) => provider.instanceId === instanceId),
          label: instance.displayName ?? fallbackLabel,
          expanded: expandedIds.includes(id),
        };
      });
  };
  const accounts: VisibleProviderItem[] = visibleProviders
    .filter((provider) => canManageProvider(provider) && !isByok(provider))
    .map((provider) => ({
      kind: "account",
      id: provider.instanceId,
      instanceId: provider.instanceId,
      provider,
      label: provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver,
      expanded: expandedIds.includes(provider.instanceId),
    }));
  // Claude has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts: VisibleProviderItem[] = visibleProviders
    .filter(
      (provider) =>
        provider.driver === CLAUDE_DRIVER && !canManageProvider(provider) && !isByok(provider),
    )
    .map((provider) => ({
      kind: "claudeAccount",
      id: provider.instanceId,
      instanceId: provider.instanceId,
      provider,
      label: provider.displayName ?? "Claude",
      expanded: expandedIds.includes(provider.instanceId),
    }));
  const summaries: VisibleProviderItem[] = visibleProviders
    .filter((provider) => !isByok(provider) && needsProviderSummary(provider))
    .map((provider) => ({
      kind: "summary",
      id: provider.instanceId,
      instanceId: provider.instanceId,
      provider,
      label: provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver,
      expanded: expandedIds.includes(provider.instanceId),
    }));
  const rawItems: VisibleProviderItem[] = [
    ...(canAddClaude ? byokItems("claudeAgent") : []),
    ...(canShowCodexByok ? byokItems("codex") : []),
    ...accounts,
    ...claudeAccounts,
    ...summaries,
  ];
  const rawItemIds = new Set(rawItems.map((item) => item.instanceId));
  const validExpandedIds = expandedIds.filter((id) => rawItemIds.has(id));
  if (validExpandedIds.length !== expandedIds.length) {
    setExpandedIds(validExpandedIds);
  }
  const validExpandedSet = new Set(validExpandedIds);
  const visibleItems = sortByProviderInstanceOrder(
    sortByDefaultProviderDriverOrder(
      rawItems.map((item) => ({
        ...item,
        expanded: validExpandedSet.has(item.instanceId),
      })),
    ),
    currentOrder,
  );
  const visibleInstanceIds = visibleItems.map((item) => item.instanceId);
  const supportsProviderOrder =
    environment.serverConfig.environment.capabilities.providerInstanceOrder === true;
  const canReorder =
    supportsProviderOrder &&
    canMutate &&
    visibleItems.length > 1 &&
    !guard?.protected &&
    !isManagedSettingPath(environment.serverConfig.managedPolicy, "providerInstanceOrder");
  const handleReorder = (fromIndex: number, toIndex: number) => {
    if (!canReorder) return;
    const nextOrder = reorderProviderInstanceOrder(
      currentOrder,
      visibleInstanceIds,
      fromIndex,
      toIndex,
    );
    if (stringArraysEqual(nextOrder, currentOrder)) return;
    setRemovalError(null);
    const requestId = ++reorderRequestIdRef.current;
    setOptimisticOrder((current) => ({
      requestId,
      bases: current ? [...current.bases, current.order] : [normalizedServerOrder],
      order: nextOrder,
      settled: false,
    }));
    void updateSettings({
      environmentId: environment.environmentId,
      input: { patch: { providerInstanceOrder: nextOrder } },
    }).then((result) => {
      if (reorderRequestIdRef.current !== requestId) return;
      if (result._tag === "Success") {
        setOptimisticOrder((current) =>
          current?.requestId === requestId ? { ...current, settled: true } : current,
        );
        return;
      }
      setOptimisticOrder((current) => (current?.requestId === requestId ? null : current));
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setRemovalError(
          failure instanceof Error
            ? (errorDisplayMessage(failure, m) ?? failure.message)
            : gt`Could not save provider order.`,
        );
      }
    });
  };

  return (
    <SettingsSection
      title={environment.label}
      trailing={
        <AddProviderConnection
          environment={environment}
          providers={providers}
          onCreated={() => {
            if (providerState !== "enabled") {
              setProviderState("enabled");
              setExpandedIds([]);
            }
          }}
        />
      }
    >
      <View className="px-3 pb-2 pt-3">
        <SegmentedControl
          options={[
            { value: "enabled", label: t("Enabled") },
            { value: "disabled", label: t("Disabled") },
          ]}
          selected={providerState}
          onSelect={(value) => {
            if (value === providerState) return;
            const change = () => {
              openSwipeable.current?.close();
              setProviderState(value);
              setExpandedIds([]);
              setRemovalError(null);
            };
            if (guard) guard.run(change, environment.environmentId);
            else change();
          }}
          size="compact"
          role="tab"
        />
      </View>
      {removalError ? (
        <View className="flex-row items-start gap-2 px-4 pb-3 pt-1">
          <SymbolView
            name="exclamationmark.triangle"
            size={16}
            tintColorClassName="accent-danger-foreground"
          />
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="min-w-0 flex-1 text-sm text-danger-foreground"
          >
            {removalError}
          </Text>
        </View>
      ) : null}
      {loading ? (
        <View className="items-center py-8">
          <AppActivityIndicator
            accessibilityLabel={t("Loading providers")}
            colorClassName="accent-icon"
          />
        </View>
      ) : (
        <>
          <SortableProviderRows
            items={visibleItems}
            canReorder={canReorder}
            onBeforeDragStart={() => openSwipeable.current?.close()}
            onDragActiveChange={(active) => {
              setIsDragging(active);
              onDragActiveChange(active);
            }}
            onReorder={handleReorder}
            renderItem={(item, _index, reorderAccessibility) => {
              switch (item.kind) {
                case "byok":
                  return (
                    <ClaudeByokEditor
                      driver={item.driver}
                      environment={environment}
                      instanceId={item.instanceId}
                      instance={item.instance}
                      expanded={item.expanded}
                      onExpandedChange={(expanded) => setItemExpanded(item.instanceId, expanded)}
                      reorderAccessibility={reorderAccessibility}
                      provider={item.provider}
                      renderRow={(content, onEdit) =>
                        renderProvider(
                          {
                            instanceId: item.instanceId,
                            displayName: item.label,
                            driver: ProviderDriverKind.make(item.driver),
                            enabled: !showDisabled,
                          },
                          content,
                          onEdit,
                        )
                      }
                    />
                  );
                case "account":
                  return (
                    <ProviderAccount
                      environment={environment}
                      provider={item.provider}
                      expanded={item.expanded}
                      onExpandedChange={(expanded) => setItemExpanded(item.instanceId, expanded)}
                      reorderAccessibility={reorderAccessibility}
                      renderRow={(content, onEdit) =>
                        renderProvider(item.provider, content, onEdit)
                      }
                    />
                  );
                case "claudeAccount":
                  return (
                    <ClaudeAccount
                      environment={environment}
                      provider={item.provider}
                      expanded={item.expanded}
                      onExpandedChange={(expanded) => setItemExpanded(item.instanceId, expanded)}
                      reorderAccessibility={reorderAccessibility}
                      renderRow={(content, onEdit) =>
                        renderProvider(item.provider, content, onEdit)
                      }
                    />
                  );
                case "summary":
                  return (
                    <ProviderSummary
                      environment={environment}
                      provider={item.provider}
                      expanded={item.expanded}
                      onExpandedChange={(expanded) => setItemExpanded(item.instanceId, expanded)}
                      reorderAccessibility={reorderAccessibility}
                      renderRow={(content, onEdit) =>
                        renderProvider(item.provider, content, onEdit)
                      }
                    />
                  );
              }
            }}
          />
          {visibleItems.length === 0 ? (
            <View className="items-center gap-2 px-6 py-8">
              <View className="mb-1 size-12 items-center justify-center rounded-2xl bg-subtle">
                <SymbolView
                  name={showDisabled ? "pause" : "person.crop.circle"}
                  size={22}
                  tintColorClassName="accent-icon-muted"
                />
              </View>
              <Text textRole="body" className="text-center font-t3-bold text-foreground">
                {showDisabled ? t("No disabled providers.") : t("No providers yet")}
              </Text>
              <Text textRole="footnote" className="text-center text-foreground-muted">
                {showDisabled
                  ? t("Providers you turn off appear here.")
                  : t("Add a provider to sign in and configure its models.")}
              </Text>
              {showDisabled ? null : (
                <View className="mt-2">
                  <AddProviderConnection
                    environment={environment}
                    providers={providers}
                    onCreated={() => {
                      if (providerState !== "enabled") {
                        setProviderState("enabled");
                        setExpandedIds([]);
                      }
                    }}
                    variant="button"
                  />
                </View>
              )}
            </View>
          ) : canMutate ? (
            <Text className="px-4 pb-3 pt-2 text-sm text-foreground-muted">
              {canReorder
                ? gt`Swipe left for actions. Long-press and drag to reorder.`
                : t("Swipe left for provider actions.")}
            </Text>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

function ProviderSummary({
  environment,
  provider,
  renderRow,
  expanded,
  onExpandedChange,
  reorderAccessibility,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly renderRow: ProviderRowRenderer;
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly reorderAccessibility?: SortableReorderAccessibilityProps | undefined;
}) {
  const t = useUiTranslation();
  const hasSettings =
    provider.driver === "codex" && environment.serverConfig.environment.capabilities?.codexByok;
  const email = provider.auth.status === "authenticated" ? provider.auth.email?.trim() : undefined;
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const name = provider.displayName ?? providerName;
  const statusText = providerSummaryStatus(provider, t);
  const subtitle =
    name === providerName || provider.driver === "acpRegistry"
      ? statusText
      : [providerName, statusText].filter(Boolean).join(" · ");
  const content = (
    <View>
      {hasSettings && !expanded ? (
        <ListRow
          leading={<ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />}
          label={name}
          labelNumberOfLines={2}
          description={subtitle}
          descriptionNumberOfLines={2}
          disclosure="expand"
          expanded={expanded}
          onPress={() => onExpandedChange(true)}
          {...reorderAccessibility}
        />
      ) : (
        <View className="min-h-16 flex-row items-center gap-3 px-4 py-3">
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="size-6 items-center justify-center"
          >
            <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />
          </View>
          <ProviderAccountSummary
            key={email}
            name={name}
            status={subtitle}
            email={email}
            reorderAccessibility={hasSettings ? undefined : reorderAccessibility}
          />
          {hasSettings ? (
            <ControlPill label={t("Done")} onPress={() => onExpandedChange(false)} />
          ) : null}
        </View>
      )}
      {hasSettings ? (
        <View className={expanded ? undefined : "hidden"}>
          <ClaudeInstallationControls environment={environment} provider={provider} />
        </View>
      ) : null}
    </View>
  );
  return renderRow(content, hasSettings ? () => onExpandedChange(true) : undefined);
}

/** Providers the environment's managed policy allows; the rest cannot run or sign in. */
function managedProviders(
  environment: SettingsTarget,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
) {
  return (providersByEnvironment.get(environment.environmentId) ?? []).filter((provider) =>
    isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver),
  );
}

function ProviderAccount({
  environment,
  provider,
  renderRow,
  expanded,
  onExpandedChange,
  reorderAccessibility,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly renderRow: ProviderRowRenderer;
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly reorderAccessibility?: SortableReorderAccessibilityProps | undefined;
}) {
  const m = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !auth.error &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const disabled = pending || auth.error !== null || isDiscovering;
  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not update provider sign-in.`,
      );
    }
    return false;
  }
  function send(response: ProviderAuthResponse) {
    if (!state?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: state.flowId!, interactionId: interaction.id, response },
      }),
    );
  }
  const callbackIsCode = interaction?.type === "browser" && interaction.callbackKind === "code";
  function field(name: string, label: string, secret: boolean) {
    const oneTimeCode = name === "callback" && callbackIsCode;
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={label}
        secureTextEntry={secret}
        autoComplete={oneTimeCode ? "off" : undefined}
        textContentType={oneTimeCode ? "none" : undefined}
        importantForAutofill={oneTimeCode ? "no" : undefined}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const name = provider.displayName ?? providerName;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const methods = state?.methods ?? [];
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const canSignOut =
    !active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? gt`Turned off`
        : signedIn
          ? gt`Signed in`
          : isDiscovering
            ? gt`Discovering sign-in methods…`
            : needsExternalSetup
              ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
              : !provider.installed
                ? gt`Not installed`
                : usesCredentials
                  ? gt`Connect to load models`
                  : gt`Not signed in`;
  const statusText = status ? t(status) : undefined;
  const subtitle =
    name === providerName || provider.driver === "acpRegistry"
      ? statusText
      : [providerName, statusText].filter(Boolean).join(" · ");
  // A provider with several sign-in methods picks one from a menu on the same control.
  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const removableMethods = methods.filter((method) => method.canRemove);
  const removeActions: MenuAction[] = removableMethods.length
    ? [
        {
          id: "remove",
          title: gt`Remove incomplete connection`,
          attributes: { disabled: disabled || active || !canRemoveMethod },
          subactions: removableMethods.map((method) => ({
            id: `remove:${method.id}`,
            title: method.name,
            attributes: { destructive: true, disabled: disabled || active || !canRemoveMethod },
          })),
        },
      ]
    : [];
  function startSignIn(methodId?: string) {
    void run(() => start(methodId ? { environmentId, input: { instanceId, methodId } } : target));
  }
  function signOut() {
    Dialog.alert(
      t("Sign out?"),
      t("Running threads sharing this sign-in on {name} will stop. Thread history is kept.", {
        name: environment.label,
      }),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Sign out"),
          style: "destructive",
          onPress: () => {
            void run(() => logout(target));
          },
        },
      ],
    );
  }
  function onMenuAction(id: string) {
    if (id === "signOut") signOut();
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(canSignIn
      ? [
          {
            id: "change",
            title: t("Change account"),
            image: "person.crop.circle",
            attributes: { disabled: signInDisabled },
            ...(methodActions.length > 1
              ? {
                  subactions: methodActions.map((action) => ({
                    ...action,
                    attributes: { disabled: signInDisabled },
                  })),
                }
              : {}),
          },
        ]
      : []),
    ...(canSignOut
      ? [
          {
            id: "signOut",
            title: t("Sign out"),
            image: "rectangle.portrait.and.arrow.right",
            attributes: { destructive: true, disabled: disabled || state === null },
          },
        ]
      : []),
  ];
  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : needsExternalSetup && provider.setup?.documentationUrl ? (
    <ControlPill
      variant="pill"
      label={t("Docs")}
      onPress={() => {
        void tryOpenExternalUrl(provider.setup!.documentationUrl!).then((opened) => {
          if (!opened) setError(gt`Could not open the provider docs.`);
        });
      }}
    />
  ) : active && state?.flowId ? (
    <ControlPill
      variant="pill"
      label={t("Cancel")}
      accessibilityLabel={t("Cancel {name} sign-in", { name })}
      disabled={disabled}
      onPress={() => {
        void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
      }}
    />
  ) : signedIn && !active && accountActions.length > 0 ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={t("{name} account options", { name })}
      title={name}
      actions={accountActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill icon="ellipsis" accessibilityLabel={t("{name} account options", { name })} />
    </Menu>
  ) : canSignIn && !signedIn && methodActions.length > 1 && !signInDisabled ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={t("Sign in to {name}", { name })}
      title={t("Sign in with")}
      actions={methodActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        variant="primary"
        label={t("Sign in")}
        accessibilityLabel={t("Sign in to {name}", { name })}
      />
    </Menu>
  ) : canSignIn && !signedIn ? (
    <ControlPill
      variant="primary"
      label={usesCredentials ? gt`Connect` : gt`Sign in`}
      accessibilityLabel={
        usesCredentials
          ? gt`Connect to ${{ provider: name }}`
          : gt`Sign in to ${{ provider: name }}`
      }
      disabled={signInDisabled}
      onPress={() => startSignIn()}
    />
  ) : null;
  const showDetails = expanded || active || pending || Boolean(error || auth.error);
  const content = (
    <View>
      {!showDetails ? (
        <ListRow
          leading={<ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />}
          label={name}
          labelNumberOfLines={2}
          description={subtitle || undefined}
          descriptionNumberOfLines={2}
          disclosure="expand"
          expanded={expanded}
          onPress={() => onExpandedChange(true)}
          {...reorderAccessibility}
        />
      ) : null}
      <View className={showDetails ? undefined : "hidden"}>
        <View
          className={
            stacked
              ? "min-h-16 items-start gap-3 px-4 py-3"
              : "min-h-16 flex-row items-center gap-3 px-4 py-3"
          }
        >
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="size-6 items-center justify-center"
          >
            <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />
          </View>
          <ProviderAccountSummary
            key={email}
            name={name}
            status={subtitle || undefined}
            email={email}
          />
          <View className="flex-row flex-wrap items-center gap-2">
            {trailing}
            <ControlPill
              label={t("Done")}
              disabled={active || pending}
              onPress={() => onExpandedChange(false)}
            />
          </View>
        </View>
        {interaction?.type === "deviceCode" ||
        interaction?.type === "terminal" ||
        interaction?.type === "credentials" ||
        showCallback ||
        error ||
        auth.error ? (
          <View className="gap-2 px-4 pb-3">
            {interaction?.type === "deviceCode" ? (
              <Text selectable className="text-foreground">
                {t("Enter code")}
                {interaction.userCode}
                {t("on the sign-in page.")}
              </Text>
            ) : null}
            {interaction?.type === "terminal" ? (
              <>
                <ScrollView className="max-h-64" nestedScrollEnabled>
                  <Text selectable className="font-mono text-sm text-foreground">
                    {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
                  </Text>
                </ScrollView>
                {field("input", t("Terminal response"), true)}
                <SettingsActionRow
                  icon="arrow.up"
                  label={t("Send response")}
                  disabled={disabled}
                  onPress={() => {
                    void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then(
                      (sent) => {
                        if (sent) setDraft({ id: "", values: {} });
                      },
                    );
                  }}
                />
              </>
            ) : null}
            {interaction?.type === "credentials" ? (
              <>
                {interaction.fields.map((entry) => (
                  <View key={entry.name}>{field(entry.name, entry.label, entry.secret)}</View>
                ))}
                <SettingsActionRow
                  icon="person.crop.circle"
                  label={t("Connect")}
                  disabled={disabled}
                  onPress={() => {
                    void send({ type: "credentials", values }).then((sent) => {
                      if (sent) setDraft({ id: "", values: {} });
                    });
                  }}
                />
              </>
            ) : null}
            {showCallback ? (
              <>
                {callbackIsCode
                  ? field("callback", gt`Paste the code`, true)
                  : field("callback", t("Final localhost URL"), false)}
                <SettingsActionRow
                  icon="arrow.right"
                  label={t("Continue")}
                  disabled={disabled || !values.callback?.trim()}
                  onPress={() => {
                    if (!state?.flowId) return;
                    void run(() =>
                      complete({
                        environmentId,
                        input: { instanceId, flowId: state.flowId!, callbackUrl: values.callback! },
                      }),
                    ).then((sent) => {
                      if (sent) setDraft({ id: "", values: {} });
                    });
                  }}
                />
              </>
            ) : null}
            {error || auth.error ? (
              <Text accessibilityRole="alert" className="text-danger-foreground">
                {t(error ?? auth.error ?? "")}
              </Text>
            ) : null}
          </View>
        ) : null}
        {url ? (
          <SettingsActionRow
            icon="globe"
            label={t("Open sign-in page")}
            disabled={disabled}
            onPress={() => {
              void (async () => {
                if (
                  interaction?.type === "browser" &&
                  interaction.requiresConsent &&
                  !(await send({ type: "browser", action: "accept" }))
                )
                  return;
                if (!(await tryOpenExternalUrl(url, "provider-auth")))
                  setError(t("Could not open the sign-in page."));
              })().catch(() => setError(t("Could not open the sign-in page.")));
            }}
          />
        ) : null}
        {provider.driver === CLAUDE_DRIVER ||
        (provider.driver === "codex" &&
          environment.serverConfig.environment.capabilities?.codexByok) ? (
          <ClaudeInstallationControls environment={environment} provider={provider} />
        ) : null}
      </View>
    </View>
  );
  return renderRow(content, () => onExpandedChange(true));
}

function ProviderAccountSummary({
  name,
  status,
  email,
  reorderAccessibility,
}: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
  readonly reorderAccessibility?: SortableReorderAccessibilityProps | undefined;
}) {
  const t = useUiTranslation();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <>
      <Text textRole="body" className="text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Text accessibilityLiveRegion="polite" textRole="footnote" className="text-foreground-muted">
        {email ? `${status} · ${revealed ? email : "••••••@••••••"}` : status}
      </Text>
    </>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, status].filter(Boolean).join(", ")}
        {...reorderAccessibility}
        className="min-w-0 shrink grow gap-0.5"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, status, revealed ? email : null].filter(Boolean).join(", ")}
      accessibilityHint={t(revealed ? "Hides the account email" : "Reveals the account email")}
      {...reorderAccessibility}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow gap-0.5"
    >
      {content}
    </Pressable>
  );
}
