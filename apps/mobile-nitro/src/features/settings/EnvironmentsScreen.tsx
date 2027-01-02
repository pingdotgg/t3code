import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentPresentation, hostFreezeNotice } from "@t3tools/client-runtime/connection";
import {
  availableCloudEnvironmentPresentation,
  type CloudEnvironmentDiscoveryState,
  cloudEnvironmentDiscoveryState,
} from "@t3tools/client-runtime/cloud-environment-presentation";
import {
  ENVIRONMENT_ACTIONS,
  environmentListLine,
  environmentRowActions,
  environmentSwipeActions,
  type EnvironmentAction,
  type EnvironmentTone,
  groupEnvironments,
} from "@t3tools/client-runtime/environment-page";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { pullRequestRoutingSummary } from "@t3tools/client-runtime/pull-request-routing-options";
import type { Discovery } from "@t3tools/client-runtime/relay";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import {
  availableRelayEnvironmentsAtom,
  cloudAccountAtom,
  connectRelayEnvironment,
  relayEnvironmentDiscovery,
} from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { SettingsPage } from "./controls.tsx";
import { runEnvironmentAction, useEnvironmentAccess } from "./environmentActions.ts";
import { toneColor } from "./EnvironmentHeader.tsx";
import { phaseColor } from "./environmentStatus.ts";
import { refreshServerUpdates, UpdateAllServersSection } from "./UpdateAllServersSection.tsx";

/** apps/mobile's Environments page: every machine once, pinned ones first. */
export function EnvironmentsScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()];
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const permissions = useAtomValue(environmentCatalog.pullRequestRoutingPermissionsValueAtom);
  const signedIn = useAtomValue(cloudAccountAtom) !== null;
  const available = useAtomValue(availableRelayEnvironmentsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const accountState = signedIn
    ? cloudEnvironmentDiscoveryState({
        hasRows: available.length > 0,
        refreshing: discovery.refreshing,
        // A list that loaded before the connection dropped still stands.
        offline: discovery.offline && !discovery.listed,
        hasError: Option.isSome(discovery.error),
      })
    : "empty";
  const [refreshing, setRefreshing] = useState(false);
  const { pinned, others } = groupEnvironments(presentations, ({ entry }) => entry.pinned === true);
  const open = (environmentId: EnvironmentId) => navigation.push("Environment", { environmentId });
  const row = (presentation: EnvironmentPresentation) => (
    <EnvironmentRow
      key={presentation.entry.target.environmentId}
      presentation={presentation}
      onOpen={() => open(presentation.entry.target.environmentId)}
    />
  );
  const refreshPending = useRef(false);
  const refresh = async () => {
    if (refreshPending.current) return;
    refreshPending.current = true;
    setRefreshing(true);
    await Promise.all([
      refreshServerUpdates(),
      signedIn
        ? runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined)
        : null,
    ]);
    refreshPending.current = false;
    setRefreshing(false);
  };
  const add = () => navigation.push("AddEnvironment", undefined);

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        actions={{
          items: [{ id: "add", title: m(msg("Add environment")), systemImage: "plus" }],
          onSelect: add,
        }}
      />
      <SettingsPage
        lazy
        {...(signedIn || presentations.length > 0
          ? { refreshControl: { refreshing, onRefresh: () => void refresh() } }
          : {})}
      >
        {presentations.length === 0 && accountState === "empty" ? (
          <NoEnvironments key="empty" onAdd={add} />
        ) : null}
        <UpdateAllServersSection key="update" />
        {pinned.length === 0 ? null : (
          <GroupedSection
            key="pinned"
            separated
            title={m(msg({ context: "section heading for pinned environments" })`Pinned`)}
          >
            {pinned.map(row)}
          </GroupedSection>
        )}
        {others.length === 0 ? null : (
          <GroupedSection key="others" separated title={m(msg("On this device"))}>
            {others.map(row)}
          </GroupedSection>
        )}
        {accountState === "empty" ? null : <AccountSection key="account" state={accountState} />}
        {catalog.entries.size < 2 ? null : (
          <GroupedSection
            key="all"
            title={m(msg({ context: "section of settings for every machine" })`All environments`)}
          >
            <GroupedRow
              icon="arrow.triangle.pull"
              title={m(msg("Pull request routing"))}
              detail={pullRequestRoutingSummary(catalog.entries.values(), permissions, m)}
              chevron
              onPress={() => navigation.push("PullRequestRouting", undefined)}
            />
          </GroupedSection>
        )}
      </SettingsPage>
    </View>
  );
}

function NoEnvironments(props: { readonly onAdd: () => void }) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View layout={{ alignItems: "center", gap: 10, paddingTop: 72 }}>
      <View
        layout={{ width: 72, height: 72, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.groupedCard, cornerRadius: 18 }}
      >
        <Icon name="server.rack" size={34} color={theme.muted} />
      </View>
      <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
        {m(msg("No machines yet"))}
      </Text>
      <Text fontSize={15} color={theme.muted} numberOfLines={0} textAlign="center">
        {m(msg("Add the computer where your agents run."))}
      </Text>
      <Button label={m(msg("Add environment"))} tone="contrast" onPress={props.onAdd} />
    </View>
  );
}

/** A machine's icon on a tile, with its connection as a dot on the corner. */
function MachineTile(props: {
  readonly kind: EnvironmentMachineKind;
  readonly dot: string | null;
  readonly dimmed?: boolean;
}) {
  const theme = useTheme();
  return (
    <View layout={{ width: 40, height: 40 }} style={{ opacity: props.dimmed === true ? 0.5 : 1 }}>
      <View
        layout={{ width: 38, height: 38, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.iconTile, cornerRadius: 10 }}
      >
        <Icon name={MACHINE_SYMBOLS[props.kind]} size={20} color={theme.foreground} />
      </View>
      {props.dot === null ? null : (
        <View
          layout={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: 15,
            height: 15,
            alignItems: "center",
            justifyContent: "center",
          }}
          // The ring is the card showing around the dot.
          style={{ background: theme.groupedCard, cornerRadius: 7.5 }}
        >
          <View
            layout={{ width: 10, height: 10 }}
            style={{ background: props.dot, cornerRadius: 5 }}
          />
        </View>
      )}
    </View>
  );
}

function EnvironmentRow(props: {
  readonly presentation: EnvironmentPresentation;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { presentation, onOpen } = props;
  const { entry, connection, serverConfig } = presentation;
  const { environmentId, label } = entry.target;
  const access = useEnvironmentAccess(presentation);
  const off = !entry.enabled && connection.phase !== "unsupported";
  // The last freeze stays known after a machine drops; the drop is what matters then.
  const freeze = access.connected
    ? hostFreezeNotice(label, serverConfig?.lastEventLoopStall, m)
    : null;
  const line: { readonly text: string; readonly tone: EnvironmentTone } =
    entry.serverUpdateRequired === true && !off
      ? { text: m(msg("Update required")), tone: "warning" }
      : freeze !== null
        ? { text: freeze.title, tone: "warning" }
        : environmentListLine(presentation, access.route, m);
  const run = (action: EnvironmentAction) =>
    runEnvironmentAction(action, environmentId, { onRename: onOpen });
  const swipeTitles: Partial<Record<EnvironmentAction, string>> = {
    remove: m(msg({ context: "verb, swipe action" })`Remove`),
  };
  return (
    <SwipeActions
      resetKey={environmentId}
      background={theme.groupedCard}
      actions={environmentSwipeActions(access.actions).map((action) => {
        const title = swipeTitles[action] ?? m(ENVIRONMENT_ACTIONS[action].title);
        return {
          id: action,
          title,
          accessibilityLabel: `${title}, ${label}`,
          systemImage: ENVIRONMENT_ACTIONS[action].icon,
          tone:
            action === "remove"
              ? ("danger" as const)
              : action === "pin" || action === "unpin"
                ? ("secondary" as const)
                : ("primary" as const),
          fullSwipe:
            action === "turn-off" || action === "turn-on" ? ("close" as const) : ("none" as const),
        };
      })}
      onAction={async (id) => {
        const action = id as EnvironmentAction;
        const done = await run(action);
        // The row stays, or its removal takes it away; either way it slides back.
        return done && action === "remove";
      }}
    >
      <ContextMenu
        items={environmentRowActions({ ...access.actions, canRename: access.canRename }).map(
          (action) => ({
            id: action,
            title: m(ENVIRONMENT_ACTIONS[action].title),
            systemImage: ENVIRONMENT_ACTIONS[action].icon,
            destructive: action === "remove",
          }),
        )}
        onSelect={(id) => void run(id as EnvironmentAction)}
      >
        <GroupedRow
          leading={
            <MachineTile
              kind={resolveEnvironmentMachineKind(serverConfig)}
              dot={off ? null : phaseColor(theme, connection.phase)}
              dimmed={off}
            />
          }
          title={label}
          {...(off ? { tint: theme.tertiary } : {})}
          subtitle={line.text}
          subtitleLines={1}
          subtitleColor={off ? theme.tertiary : toneColor(theme, line.tone)}
          chevron
          onPress={onOpen}
        />
      </ContextMenu>
    </SwipeActions>
  );
}

/** The account's machines that aren't on this device yet, or why they can't be listed. */
function AccountSection({ state }: { readonly state: CloudEnvironmentDiscoveryState }) {
  const m = useMessages();
  const theme = useTheme();
  const available = useAtomValue(availableRelayEnvironmentsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const error = discovery.refreshing ? null : Option.getOrNull(discovery.error);
  const message =
    state === "offline"
      ? m(msg("You appear to be offline."))
      : error === null
        ? null
        : (errorDisplayMessage(error, m) ?? error.message);
  const showError = async () => {
    if (message === null) return;
    const traceId = error?.traceId;
    const choice = await showAlert(
      m(msg`Could not load ${{ product: "T3 Connect" }} environments`),
      message,
      [
        { title: m(msg("Close")), style: "cancel" },
        { title: m(msg("Try again")) },
        ...(traceId ? [{ title: m(msg("Copy trace ID")) }] : []),
      ],
    );
    if (choice === 1) {
      void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined);
    } else if (choice === 2 && traceId) void copyText(traceId).catch(() => undefined);
  };
  return (
    <GroupedSection separated title={m(msg`On your ${{ product: "T3 Connect" }} account`)}>
      {available.map((entry) => (
        <AvailableRow key={entry.environment.environmentId} entry={entry} />
      ))}
      {state === "loading" ? (
        <GroupedRow key="loading" title={m(msg("Looking for machines…"))} disabled />
      ) : null}
      {message === null ? null : (
        <GroupedRow
          key="error"
          title={m(msg("Could not load this list"))}
          tint={theme.danger}
          chevron
          onPress={() => void showError()}
        />
      )}
    </GroupedSection>
  );
}

function AvailableRow({ entry }: { readonly entry: Discovery.RelayDiscoveredEnvironment }) {
  const m = useMessages();
  const theme = useTheme();
  // Until the environment moves to the ones on this device, or fails.
  const [adding, setAdding] = useState(false);
  const { label, environmentId } = entry.environment;
  const status = Option.getOrNull(entry.status);
  const failure = Option.getOrNull(entry.error);
  const presented = availableCloudEnvironmentPresentation(
    {
      isStatusPending: entry.availability === "checking",
      status,
      statusError: failure === null ? null : (errorDisplayMessage(failure, m) ?? failure.message),
      statusErrorTraceId: failure?.traceId ?? null,
    },
    m,
  );
  const { connectionError, connectionErrorTraceId: traceId } = presented;
  const unsupported = presented.connectionState === "unsupported";
  const add = () => {
    setAdding(true);
    void connectRelayEnvironment(environmentId, label).catch((error: unknown) => {
      setAdding(false);
      void showAlert(
        mNow(msg("Could not connect")),
        error instanceof Error ? error.message : String(error),
      );
    });
  };
  const explain = async () => {
    if (connectionError === null) return;
    const choice = await showAlert(label, connectionError, [
      { title: m(msg("Close")), style: "cancel" },
      ...(traceId === null ? [] : [{ title: m(msg("Copy trace ID")) }]),
    ]);
    if (choice === 1 && traceId !== null) void copyText(traceId).catch(() => undefined);
  };
  return (
    <GroupedRow
      leading={
        <MachineTile
          kind={resolveEnvironmentMachineKind(
            status?.descriptor === undefined ? null : { environment: status.descriptor },
          )}
          dot={null}
        />
      }
      title={label}
      subtitle={presented.summary}
      subtitleLines={1}
      {...(connectionError === null || unsupported ? {} : { subtitleColor: theme.danger })}
      accessory={
        unsupported ? undefined : (
          <Button
            label={adding ? m(msg("Adding…")) : m(msg({ context: "verb" })`Add`)}
            tone="text"
            compact
            disabled={adding}
            onPress={add}
          />
        )
      }
      {...(connectionError === null ? {} : { onPress: () => void explain() })}
    />
  );
}
