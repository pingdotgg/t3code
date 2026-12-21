import { useAtomValue } from "@effect/atom-react";
import {
  canRemoveRoute,
  ConnectionOnboarding,
  type ConnectionRoute,
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
  isLearned,
  isPairedOverConnect,
  isRelayLearnedRoute,
  signsInThroughConnect,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { moveProviderOrder, pendingProviderOrder } from "@t3tools/client-runtime/provider-order";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { sortByProviderOrder } from "@t3tools/shared/serverSettings";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import {
  environmentCatalog,
  environmentPresentations,
  pairRouteDirectly,
} from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  describeOutdatedServer,
  environmentSession,
  serverEnvironment,
  updateOutdatedServer,
  useEnvironmentScope,
} from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, ConfirmRow, Note, TextBlock } from "./controls.tsx";
import { checkEnvironmentUpdate } from "./environmentUpdate.ts";

function failureText(
  result: AtomCommandResult<unknown, unknown>,
  resolve: MessageResolver,
): string | null {
  if (result._tag === "Success") return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error
    ? (errorDisplayMessage(failure, resolve) ?? failure.message)
    : resolve(msg("The action could not be completed. Try again."));
}

function ReorderArrow(props: {
  readonly name: string;
  readonly enabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable onPress={props.enabled ? props.onPress : () => undefined} layout={{ padding: 6 }}>
      <Icon name={props.name} size={15} color={props.enabled ? theme.muted : theme.tertiary} />
    </Pressable>
  );
}

/** The saved routes in the order the client tries them, reorderable and removable. */
export function RoutesSection(props: { readonly environmentId: EnvironmentId }) {
  const theme = useTheme();
  const m = useMessages();
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(props.environmentId);
  const prepared = useAtomValue(
    environmentSession.preparedConnectionValueAtom(props.environmentId),
  );
  const presentation = useAtomValue(environmentPresentations.presentationAtom(props.environmentId));
  const [armed, setArmed] = useState<string | null>(null);
  const [pairing, setPairing] = useState<string | null>(null);
  const [pairFailure, setPairFailure] = useState<string | null>(null);
  if (entry === undefined) return null;
  const routes = connectionRoutes(entry);
  const ids = routes.map((route) => connectionRouteId(route.target));
  const armedRoute = routes.find((route) => connectionRouteId(route.target) === armed);
  if (armed !== null && (armedRoute === undefined || !canRemoveRoute(routes, armedRoute))) {
    setArmed(null);
  }
  const connected = presentation?.connection.phase === "connected";
  const activeId =
    connected && Option.isSome(prepared) ? connectionRouteId(prepared.value.target) : null;
  const refused = new Set(presentation?.refusedRouteIds ?? []);
  // A code is minted over the live session, on a host that can bind it to this device.
  const canMintDirectPairing =
    signsInThroughConnect(routes.find((route) => connectionRouteId(route.target) === activeId)) &&
    Option.isSome(prepared) &&
    ConnectionOnboarding.supportsDirectPairing(prepared.value.descriptor);
  const pairDirectly = (route: ConnectionRoute) => {
    const routeId = connectionRouteId(route.target);
    setPairing(routeId);
    setPairFailure(null);
    void runAtomCommand(appAtomRegistry, pairRouteDirectly, {
      environmentId: props.environmentId,
      routeId,
    }).then((result) => {
      setPairing(null);
      setPairFailure(failureText(result, mNow));
    });
  };

  const move = (from: number, to: number) => {
    if (to < 0 || to >= ids.length) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    void runAtomCommand(appAtomRegistry, environmentCatalog.reorderRoutes, {
      environmentId: props.environmentId,
      routeIds: next,
    });
  };
  const remove = (route: ConnectionRoute) =>
    void runAtomCommand(appAtomRegistry, environmentCatalog.removeRoute, {
      environmentId: props.environmentId,
      routeId: connectionRouteId(route.target),
    });

  return (
    <GroupedSection
      title={m(msg("Routes"))}
      footer={
        pairFailure ??
        m(
          msg(
            "Tried in this order. Add a route by pairing this environment again with a link from another network.",
          ),
        )
      }
    >
      {routes.map((route, index) => {
        const id = ids[index]!;
        const status =
          id === activeId
            ? m(msg("In use"))
            : refused.has(id)
              ? m(msg("Sign-in refused"))
              : undefined;
        const origin = isLearned(route)
          ? m(msg("found automatically"))
          : isPairedOverConnect(route)
            ? m(msg("paired directly"))
            : undefined;
        const subtitle = [connectionRouteAddress(route), origin, status]
          .filter(Boolean)
          .join(" · ");
        return (
          <GroupedRow
            key={id}
            title={connectionRouteLabelText(route, m)}
            {...(subtitle === "" ? {} : { subtitle })}
            accessory={
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                {canMintDirectPairing && isRelayLearnedRoute(route) ? (
                  <Pressable
                    onPress={pairing === null ? () => pairDirectly(route) : () => undefined}
                    layout={{ padding: 6 }}
                  >
                    <Text fontSize={15} color={pairing === id ? theme.tertiary : theme.primaryText}>
                      {pairing === id ? m(msg("Pairing…")) : m(msg("Pair directly"))}
                    </Text>
                  </Pressable>
                ) : null}
                <ReorderArrow
                  name="chevron.up"
                  enabled={index > 0}
                  onPress={() => move(index, index - 1)}
                />
                <ReorderArrow
                  name="chevron.down"
                  enabled={index < routes.length - 1}
                  onPress={() => move(index, index + 1)}
                />
                {canRemoveRoute(routes, route) ? (
                  <Pressable
                    onPress={() => {
                      if (armed === id) {
                        setArmed(null);
                        remove(route);
                      } else setArmed(id);
                    }}
                    layout={{ padding: 6 }}
                  >
                    {armed === id ? (
                      <Text fontSize={15} color={theme.danger}>
                        {m(msg("Remove"))}
                      </Text>
                    ) : (
                      <Icon name="minus.circle" size={17} color={theme.danger} />
                    )}
                  </Pressable>
                ) : null}
              </View>
            }
          />
        );
      })}
    </GroupedSection>
  );
}

function supportsEnvironmentUpdate(capabilities: {
  readonly serverSelfUpdate?: string | undefined;
  readonly desktopAppUpdate?: boolean | undefined;
}) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

/** The T3 Code version on the environment, a release check and the update itself. */
export function ServerUpdateSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly outdated: boolean;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const state = useAtomValue(serverEnvironment.updateStateAtom(props.environmentId));
  const canMaintain = useEnvironmentScope(props.environmentId, AuthEnvironmentMaintainScope);
  const [check, setCheck] = useState<{
    readonly fromVersion: string;
    readonly targetVersion: string | null;
  } | null>(null);
  const [busy, setBusy] = useState<"check" | "update" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const version = config?.environment.serverVersion ?? check?.fromVersion ?? null;
  const capabilities = config?.environment.capabilities;
  const managedPolicy = config?.managedPolicy;
  const supportUrl = managedPolicy?.supportUrl;
  // The server refuses checks and installs; say so instead of offering them.
  const updatesDenial = managedUpdatesDenial(managedPolicy, m);
  const running = state.status === "running";
  const release = check !== null && check.fromVersion === version ? check : null;
  const canUpdate = props.outdated
    ? true
    : props.connected &&
      canMaintain &&
      capabilities !== undefined &&
      supportsEnvironmentUpdate(capabilities);

  const runCheck = async () => {
    if (busy !== null || running) return;
    setBusy("check");
    setError(null);
    setNotice(null);
    let fromVersion = version;
    if (props.outdated || fromVersion === null) {
      const described = await runAtomCommand(
        appAtomRegistry,
        describeOutdatedServer,
        props.environmentId,
      );
      if (described._tag !== "Success") {
        setBusy(null);
        setError(failureText(described, mNow));
        return;
      }
      fromVersion = described.value.serverVersion;
    }
    const result = await runAtomCommand(appAtomRegistry, checkEnvironmentUpdate, fromVersion);
    setBusy(null);
    if (result._tag === "Success") setCheck({ fromVersion, targetVersion: result.value });
    else setError(failureText(result, mNow));
  };

  const runUpdate = async (targetVersion: string, fromVersion: string) => {
    if (busy !== null || running) return;
    setBusy("update");
    setError(null);
    const result = props.outdated
      ? await runAtomCommand(appAtomRegistry, updateOutdatedServer, {
          environmentId: props.environmentId,
          input: { targetVersion },
          fromVersion,
        })
      : await runAtomCommand(appAtomRegistry, serverEnvironment.updateServer, {
          environmentId: props.environmentId,
          input: { targetVersion },
        });
    setBusy(null);
    if (result._tag === "Success") setNotice(mNow(msg`Updated to ${{ version: targetVersion }}.`));
    else setError(failureText(result, mNow));
  };

  const status = running
    ? state.stage === "resuming"
      ? m(msg("Restarting and reconnecting…"))
      : state.stage === "installing"
        ? m(msg("Installing update…"))
        : m(msg("Downloading update…"))
    : props.outdated && release === null
      ? m(msg`This app needs a newer version of ${{ product: "T3 Code" }} on this machine.`)
      : release === null
        ? null
        : release.targetVersion === null
          ? m(msg("You are up to date."))
          : m(msg`Version ${{ version: release.targetVersion }} is available.`);

  return (
    <GroupedSection title="T3 Code">
      <TextBlock
        title={version === null ? m(msg("Update required")) : m(msg`Version ${{ version }}`)}
        lines={[
          managedPolicy === undefined
            ? undefined
            : m(msg`Managed by ${{ organization: managedPolicy.organization }}.`),
          updatesDenial,
          updatesDenial === undefined ? status : undefined,
          notice,
          capabilities?.serverSelfUpdate === "desktop-managed"
            ? m(msg("The desktop app on this machine closes and relaunches to update."))
            : undefined,
        ]}
      />
      {supportUrl === undefined ? null : (
        <ActionRow
          icon="questionmark.bubble"
          title={m(msg`Get help from ${{ organization: managedPolicy?.organization ?? "" }}`)}
          onPress={() => openUrl(supportUrl)}
        />
      )}
      {error !== null || state.status === "failed" ? (
        <TextBlock
          lines={[error ?? (state.status === "failed" ? serverUpdateFailureText(state, m) : null)]}
          tone="danger"
        />
      ) : null}
      {updatesDenial !== undefined ? null : (
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Check for updates"))}
          busyTitle={m(msg("Checking…"))}
          busy={busy === "check"}
          disabled={running || (!props.connected && !props.outdated)}
          onPress={() => void runCheck()}
        />
      )}
      {release?.targetVersion != null && canUpdate && updatesDenial === undefined ? (
        <ConfirmRow
          icon="arrow.up.circle"
          title={
            state.status === "failed"
              ? m(msg("Retry update"))
              : m(msg`Update to ${{ version: release.targetVersion }}`)
          }
          confirmTitle={m(
            msg("Tap again to update and restart. Running threads may be interrupted."),
          )}
          disabled={busy !== null || running}
          onConfirm={() => void runUpdate(release.targetVersion!, release.fromVersion)}
        />
      ) : null}
    </GroupedSection>
  );
}

function canUpdateProvider(provider: ServerProvider) {
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "running" &&
    provider.updateState?.status !== "queued"
  );
}

const PROVIDER_UPDATE_LABELS = {
  idle: undefined,
  queued: msg("Update queued"),
  running: msg("Update running"),
  succeeded: msg("Update succeeded"),
  failed: msg("Update failed"),
  unchanged: msg("Update unchanged"),
} as const;

/** Each enabled provider's version, with refresh, ordering, and in-place updates. */
export function ProvidersSection(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const canManage = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const [pendingOrder, setPendingOrder] = useState<{
    readonly ids: ReadonlyArray<string>;
    readonly baseKey: string;
  } | null>(null);
  const [updatingProviders, setUpdatingProviders] = useState<
    ReadonlySet<ServerProvider["instanceId"]>
  >(() => new Set());
  const updatingProvidersRef = useRef(new Set<ServerProvider["instanceId"]>());
  const [error, setError] = useState<string | null>(null);
  if (config === null) return null;
  const providerBusy = config.providers.some(
    (provider) =>
      provider.updateState?.status === "running" || provider.updateState?.status === "queued",
  );
  const savedEnabledProviders = config.providers.filter((provider) => provider.enabled);
  const savedEnabledIds = savedEnabledProviders.map((provider) => provider.instanceId);
  const savedOrderKey = savedEnabledIds.join("\0");
  const shownPendingOrder =
    pendingOrder !== null && pendingOrder.baseKey === savedOrderKey
      ? pendingProviderOrder(pendingOrder.ids, savedEnabledIds)
      : null;
  if (pendingOrder !== null && shownPendingOrder === null) setPendingOrder(null);
  const enabledProviders =
    shownPendingOrder === null
      ? savedEnabledProviders
      : sortByProviderOrder(
          savedEnabledProviders,
          shownPendingOrder,
          (provider) => provider.instanceId,
        );
  const enabledIds = enabledProviders.map((provider) => provider.instanceId);
  const canReorderProviders =
    canWriteSettings &&
    config.environment.capabilities.providerOrder === true &&
    !refreshing &&
    !providerBusy &&
    updatingProviders.size === 0;
  const reorderProvider = (from: number, to: number) => {
    if (!canReorderProviders) return;
    const allIds = config.providers.map((provider) => provider.instanceId);
    const nextOrder = moveProviderOrder(allIds, enabledIds, from, to);
    const enabledIdSet = new Set<string>(enabledIds);
    setPendingOrder({
      ids: nextOrder.filter((id) => enabledIdSet.has(id)),
      baseKey: savedOrderKey,
    });
    setError(null);
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId: props.environmentId,
      input: { patch: { providerOrder: nextOrder } },
    }).then((result) => {
      if (result._tag === "Failure") {
        setPendingOrder(null);
        setError(failureText(result, mNow));
      }
    });
  };
  const resetProviderOrder = () => {
    if (!canReorderProviders) return;
    setPendingOrder(null);
    setError(null);
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId: props.environmentId,
      input: { patch: { providerOrder: [] } },
    }).then((result) => {
      setError(failureText(result, mNow));
    });
  };
  const runRefresh = async () => {
    if (refreshingRef.current || providerBusy || updatingProvidersRef.current.size > 0) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.refreshProviders, {
      environmentId: props.environmentId,
      input: { refreshModels: true, reloadSecrets: true },
    });
    refreshingRef.current = false;
    setRefreshing(false);
    setError(failureText(result, mNow));
  };
  // Provider updates run concurrently on the server; only environment-wide refresh waits for them.
  const runProviderUpdate = (provider: ServerProvider) => {
    const instanceId = provider.instanceId;
    if (refreshingRef.current || updatingProvidersRef.current.has(instanceId) || !canManage) return;
    updatingProvidersRef.current.add(instanceId);
    setUpdatingProviders((previous) => new Set(previous).add(instanceId));
    setError(null);
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateProvider, {
      environmentId: props.environmentId,
      input: { provider: provider.driver, instanceId },
    }).then((result) => {
      updatingProvidersRef.current.delete(instanceId);
      setUpdatingProviders((previous) => {
        const next = new Set(previous);
        next.delete(instanceId);
        return next;
      });
      setError(failureText(result, mNow));
    });
  };

  return (
    <GroupedSection title={m(msg("Providers"))}>
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg("Refresh providers"))}
        busyTitle={m(msg("Refreshing…"))}
        busy={refreshing}
        disabled={!canRead || refreshing || providerBusy || updatingProviders.size > 0}
        onPress={() => void runRefresh()}
      />
      {canReorderProviders && config.settings.providerOrder.length > 0 ? (
        <ActionRow
          icon="arrow.uturn.backward"
          title={m(msg("Reset provider order"))}
          disabled={!canReorderProviders}
          onPress={resetProviderOrder}
        />
      ) : null}
      {enabledProviders.map((provider, index) => {
        const name = provider.displayName ?? provider.driver;
        const installed = provider.installed
          ? (provider.version ?? m(msg("Version unknown")))
          : m(msg("Not installed"));
        const latest = provider.versionAdvisory?.latestVersion;
        const update = provider.updateState;
        const providerUpdating = updatingProviders.has(provider.instanceId);
        return (
          <View key={provider.instanceId}>
            <TextBlock
              title={name}
              accessory={
                canReorderProviders && enabledProviders.length > 1 ? (
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                    <ReorderArrow
                      name="chevron.up"
                      enabled={index > 0}
                      onPress={() => reorderProvider(index, index - 1)}
                    />
                    <ReorderArrow
                      name="chevron.down"
                      enabled={index < enabledProviders.length - 1}
                      onPress={() => reorderProvider(index, index + 1)}
                    />
                  </View>
                ) : undefined
              }
              lines={[
                latest == null
                  ? installed
                  : m(msg`${{ version: installed }} · Latest ${{ latest }}`),
                update === undefined || update.status === "idle"
                  ? undefined
                  : (update.message ?? m(PROVIDER_UPDATE_LABELS[update.status])),
                provider.compatibilityAdvisory?.message,
                provider.unavailableReason ?? provider.message,
                provider.versionAdvisory?.status === "behind_latest" &&
                !provider.versionAdvisory.canUpdate
                  ? m(msg("Update this provider on the environment's machine."))
                  : undefined,
              ]}
            />
            {canUpdateProvider(provider) ? (
              <ActionRow
                icon="arrow.up.circle"
                title={m(msg`Update ${{ provider: name }}`)}
                busy={providerUpdating}
                disabled={!canManage || refreshing || providerUpdating}
                onPress={() => runProviderUpdate(provider)}
              />
            ) : null}
          </View>
        );
      })}
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </GroupedSection>
  );
}
