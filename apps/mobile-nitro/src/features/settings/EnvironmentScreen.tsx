import { useAtomValue } from "@effect/atom-react";
import {
  environmentDraftAtom,
  iconPickerAtom,
  renamingAtom,
  savingNameAtom,
} from "@t3tools/client-runtime/environment-editing";
import {
  connectionErrorText,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
  type EnvironmentPresentation,
  hostFreezeNotice,
  pendingRouteOrder,
} from "@t3tools/client-runtime/connection";
import { environmentNameToSave } from "@t3tools/client-runtime/environment-identity";
import {
  connectionRouteStatus,
  CONNECTION_ROUTE_ICONS,
  ENVIRONMENT_ACTIONS,
  environmentPageActions,
  isReachedPastTunnel,
} from "@t3tools/client-runtime/environment-page";
import { Discovery } from "@t3tools/client-runtime/relay";
import { connectionRouteKind } from "@t3tools/client-runtime/connection";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { firstSentence } from "@t3tools/client-runtime/provider-page-text";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View, type ViewRef } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { type PageBlock, ReorderPage } from "../../ui/ReorderPage.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { Note, SETTINGS_SECTION_GAP, SettingsPage } from "./controls.tsx";
import {
  reconnectEnvironment,
  runEnvironmentAction,
  saveEnvironmentIdentity,
  setEnvironmentEnabled,
  setEnvironmentPinned,
  useConnectionDiagnosis,
  useEnvironmentAccess,
  useEnvironmentMcpUrl,
} from "./environmentActions.ts";
import { EnvironmentHeader, toneColor } from "./EnvironmentHeader.tsx";
import { EnvironmentIconPicker } from "./EnvironmentIconPicker.tsx";
import { EnvironmentPageContext, useEnvironmentPage } from "./environmentPage.ts";
import { reviewHostKey } from "./hostKey.ts";
import { showReason } from "./ProblemRow.tsx";
import { useEnvironmentUpdate } from "./useEnvironmentUpdate.ts";

/** One saved environment: the machine on top, then only what belongs to it. */
export function EnvironmentScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["Environment"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  if (presentation === null) {
    return (
      <>
        <NavigationBar itemStyle="standard" />
        <SettingsPage>
          <Note>{m(msg("This environment is no longer saved on this device."))}</Note>
        </SettingsPage>
      </>
    );
  }
  return <Environment presentation={presentation} />;
}

const ROUTE_ROW_HEIGHT = rem(3.5);

// The same nodes for every render: what they show comes from the page's context.
const BEFORE: ReadonlyArray<PageBlock> = [
  { key: "header", node: <EnvironmentHeader /> },
  { key: "update", node: <UpdateBlock />, gap: 0 },
  { key: "problem", node: <ProblemBlock />, gap: 0 },
  { key: "use", node: <UseBlock /> },
  { key: "routes-title", node: <RoutesTitle />, gap: rem(0.5) },
];
const ADD_ROUTE: PageBlock = { key: "add-route", node: <AddRouteRow /> };
const AFTER: ReadonlyArray<PageBlock> = [
  { key: "routes-footer", node: <RoutesFooter /> },
  { key: "about", node: <AboutBlock />, gap: 0 },
];

function Environment({ presentation }: { readonly presentation: EnvironmentPresentation }) {
  const { entry } = presentation;
  const { environmentId, label } = entry.target;
  const access = useEnvironmentAccess(presentation);
  const { state, diagnosis } = useConnectionDiagnosis(presentation);
  const update = useEnvironmentUpdate({
    environmentId,
    label,
    connected: access.connected,
    outdated: entry.serverUpdateRequired === true,
  });
  const routes = useRouteOrder(entry);
  // The list a launch loads asks too, so only where that got no answer.
  const isTunnelUnknown = useAtomValue(relayEnvironmentDiscovery.stateValueAtom, (discovered) => {
    const availability = discovered.environments.get(environmentId)?.availability;
    return (
      availability !== undefined &&
      availability !== "checking" &&
      Discovery.relayTunnelStatus(discovered, environmentId) === null
    );
  });
  const asksAboutTunnel = isTunnelUnknown && isReachedPastTunnel(entry, access.route);
  const checkTunnel = useEffectEvent(
    (id: EnvironmentId) =>
      void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.check, id, {
        reportFailure: false,
      }),
  );
  // A machine that is connected another way says nothing about its tunnel.
  useEffect(() => {
    if (asksAboutTunnel) checkTunnel(environmentId);
  }, [asksAboutTunnel, environmentId]);
  const pageRef = useRef<ViewRef | null>(null);
  return (
    <EnvironmentPageContext
      value={{ presentation, access, state, diagnosis, update, routeIds: routes.ids, pageRef }}
    >
      <View ref={pageRef} layout={{ flex: 1 }}>
        <EnvironmentBar />
        <ReorderPage
          before={BEFORE}
          rows={routes.ids.map((id) => ({ key: id, node: <RouteRow routeId={id} /> }))}
          rowHeight={ROUTE_ROW_HEIGHT}
          lastRow={ADD_ROUTE}
          after={AFTER}
          sectionGap={SETTINGS_SECTION_GAP}
          onMove={routes.move}
        />
        <EnvironmentIconPicker />
      </View>
    </EnvironmentPageContext>
  );
}

function EnvironmentBar() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { presentation, access, diagnosis } = useEnvironmentPage();
  const { environmentId } = presentation.entry.target;
  const mcpUrl = useEnvironmentMcpUrl(presentation, access.connected);
  const renaming = useAtomValue(renamingAtom(environmentId)) && access.canRename;
  const saving = useAtomValue(savingNameAtom(environmentId));
  if (!renaming) {
    return (
      <NavigationBar
        itemStyle="standard"
        menu={{
          title: m(msg("Environment actions")),
          items: environmentPageActions({
            enabled: access.actions.enabled,
            hasMcpUrl: mcpUrl !== null,
            hasDiagnostics: diagnosis !== null,
          }).map((action) => ({
            id: action,
            title: m(ENVIRONMENT_ACTIONS[action].title),
            icon: ENVIRONMENT_ACTIONS[action].icon,
            destructive: action === "remove",
            onPress: () => {
              appAtomRegistry.set(iconPickerAtom(environmentId), null);
              void runEnvironmentAction(action, environmentId, {
                mcpUrl,
                onRemoved: () => {
                  if (navigation.isFocused()) navigation.goBack();
                },
              });
            },
          })),
        }}
      />
    );
  }
  return (
    <NavigationBar
      itemStyle="standard"
      actions={{
        items: saving ? [] : [{ id: "cancel", title: m(msg("Cancel")), systemImage: "xmark" }],
        onSelect: () => {
          dismissKeyboard();
          appAtomRegistry.set(environmentDraftAtom(environmentId, "name"), null);
        },
      }}
      confirm={{
        label: m(msg("Save")),
        busyLabel: saving ? m(msg("Saving…")) : undefined,
        onPress: () => void saveName(presentation),
      }}
    />
  );
}

async function saveName({ entry }: EnvironmentPresentation) {
  const { environmentId, label } = entry.target;
  const draft = environmentDraftAtom(environmentId, "name");
  const saving = savingNameAtom(environmentId);
  const name = appAtomRegistry.get(draft);
  if (name === null || appAtomRegistry.get(saving)) return;
  dismissKeyboard();
  const next = environmentNameToSave(name, label);
  if (next === null) {
    appAtomRegistry.set(draft, null);
    return;
  }
  appAtomRegistry.set(saving, true);
  const saved = await saveEnvironmentIdentity(
    environmentId,
    { environmentName: next },
    mNow(msg`Could not rename ${{ environment: label }}`),
  );
  appAtomRegistry.set(saving, false);
  // A name typed while this one was saved is kept.
  if (saved && appAtomRegistry.get(draft) === name) appAtomRegistry.set(draft, null);
}

/** A block that isn't always there takes its space below along. */
function OptionalBlock(props: { readonly children: ReactNode }) {
  return <View layout={{ paddingBottom: SETTINGS_SECTION_GAP }}>{props.children}</View>;
}

function UpdateBlock() {
  const m = useMessages();
  const { view, check, install } = useEnvironmentPage().update;
  const { offer } = view;
  if (offer === null) return null;
  const press = () => {
    const { targetVersion, problem } = offer;
    if (offer.kind === "install" && targetVersion !== null) {
      if (problem === null) void install(targetVersion);
      else void showReason(m(msg("Not updated")), problem, () => void install(targetVersion));
    } else if (problem !== null) void showReason(offer.title, problem, check);
    else check?.();
  };
  return (
    <OptionalBlock>
      <GroupedSection {...(offer.footer === null ? {} : { footer: offer.footer })}>
        <GroupedRow
          icon="arrow.up.circle"
          title={offer.title}
          {...(offer.line === null ? {} : { subtitle: offer.line, subtitleLines: 1 })}
          {...(offer.kind === "running"
            ? { disabled: true, accessory: <ActivityIndicator /> }
            : { onPress: press })}
        />
      </GroupedSection>
    </OptionalBlock>
  );
}

function ProblemBlock() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { presentation, access, diagnosis } = useEnvironmentPage();
  const { entry, connection, serverConfig } = presentation;
  const { environmentId, label } = entry.target;
  const { connected } = access;
  const outdated = entry.serverUpdateRequired === true;
  const error = connectionErrorText(connection, m);
  const unsupported = connection.phase === "unsupported" && !outdated;
  const awaitingApproval = entry.enabled && connection.awaitingApproval === true;
  const freeze = connected ? hostFreezeNotice(label, serverConfig?.lastEventLoopStall, m) : null;
  const rows: ReactNode[] = [];
  if (freeze !== null) {
    rows.push(
      <ProblemLine key="freeze" title={freeze.title} reason={freeze.description} warning />,
    );
  }
  if (diagnosis !== null && !outdated && !awaitingApproval) {
    rows.push(
      <GroupedRow
        key="diagnosis"
        icon="exclamationmark.triangle"
        title={m(msg("What went wrong"))}
        subtitle={diagnosis.headline}
        subtitleLines={1}
        chevron
        onPress={() => navigation.push("EnvironmentDiagnosis", { environmentId })}
      />,
    );
  } else if (error !== null && entry.enabled && !connected && !outdated) {
    rows.push(
      <ProblemLine
        key="error"
        title={
          unsupported
            ? m(msg("Client not supported"))
            : awaitingApproval
              ? m(msg("Waiting for approval"))
              : m(msg("What went wrong"))
        }
        reason={error}
        traceId={connection.traceId}
        warning={awaitingApproval}
      />,
    );
  }
  if (rows.length === 0) return null;
  const { offeredHostKey } = connection;
  if (entry.enabled && offeredHostKey !== undefined) {
    rows.push(
      <GroupedRow
        key="host-key"
        icon="key"
        title={m(msg("Trust new identity"))}
        chevron
        onPress={() => void reviewHostKey(environmentId, label, offeredHostKey)}
      />,
    );
  } else if (entry.enabled && !connected && !unsupported && !outdated) {
    rows.push(
      <GroupedRow
        key="retry"
        icon="arrow.clockwise"
        title={m(msg("Try now"))}
        onPress={() => reconnectEnvironment(environmentId)}
      />,
    );
  }
  return (
    <OptionalBlock>
      <GroupedSection separated>{rows}</GroupedSection>
    </OptionalBlock>
  );
}

function UseBlock() {
  const m = useMessages();
  const { presentation, access } = useEnvironmentPage();
  const { entry } = presentation;
  const { environmentId } = entry.target;
  return (
    <GroupedSection
      separated
      {...(entry.enabled
        ? {}
        : {
            footer: m(
              msg("Its threads are hidden on this device. Nothing changes on the machine."),
            ),
          })}
    >
      <SwitchRow
        icon="power"
        title={m(msg("Use on this device"))}
        value={access.actions.enabled}
        disabled={!access.actions.canSwitch}
        onChange={(enabled) => setEnvironmentEnabled(environmentId, enabled)}
      />
      <SwitchRow
        icon="pin"
        title={m(msg("Pin to top"))}
        value={entry.pinned === true}
        onChange={(pinned) => setEnvironmentPinned(environmentId, pinned)}
      />
    </GroupedSection>
  );
}

function RoutesTitle() {
  return <SectionTitle>{useMessages()(msg("Routes"))}</SectionTitle>;
}

function RoutesFooter() {
  const m = useMessages();
  return useEnvironmentPage().routeIds.length > 1 ? (
    <SectionFooter>{m(msg("Tried from top to bottom. Hold and drag to reorder."))}</SectionFooter>
  ) : null;
}

function AddRouteRow() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId } = useEnvironmentPage().presentation.entry.target;
  return (
    <GroupedRow
      icon="plus"
      title={m(msg("Add route"))}
      onPress={() => navigation.push("AddEnvironment", { routeFor: environmentId })}
    />
  );
}

function RouteRow({ routeId }: { readonly routeId: string }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { presentation, access, state } = useEnvironmentPage();
  const { entry, refusedRouteIds } = presentation;
  const { environmentId } = entry.target;
  const relayStatus = useAtomValue(relayEnvironmentDiscovery.stateValueAtom, (state) =>
    Discovery.relayTunnelStatus(state, environmentId),
  );
  const route = connectionRoutes(entry).find(({ target }) => connectionRouteId(target) === routeId);
  if (route === undefined) return null;
  const status = connectionRouteStatus(
    route,
    {
      enabled: entry.enabled,
      connected: access.route !== null,
      active: access.route,
      refusedRouteIds,
      failure: state.lastFailure,
      relayStatus,
    },
    m,
  );
  return (
    <GroupedRow
      icon={CONNECTION_ROUTE_ICONS[connectionRouteKind(route)]}
      title={connectionRouteLabelText(route, m)}
      {...(status === null
        ? {}
        : { detail: status.text, detailColor: toneColor(theme, status.tone) })}
      chevron
      onPress={() => navigation.push("EnvironmentRoute", { environmentId, routeId })}
    />
  );
}

function AboutBlock() {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { presentation, access, update } = useEnvironmentPage();
  const { environmentId } = presentation.entry.target;
  const canReadLinks = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const offersLinks = canReadLinks && offersLinkedEnvironments(presentation.serverConfig);
  const { version, note } = update.view;
  if (!access.connected || (!offersLinks && version === null)) return null;
  return (
    <OptionalBlock>
      <GroupedSection separated>
        {offersLinks ? (
          <LinkedEnvironmentsRow
            environmentId={environmentId}
            onOpen={() => navigation.push("LinkedEnvironments", { environmentId })}
          />
        ) : null}
        {version === null ? null : (
          <VersionRow version={version} note={note} onCheck={update.check} />
        )}
      </GroupedSection>
    </OptionalBlock>
  );
}

function SectionTitle(props: { readonly children: string }) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <Text
      fontSize={size("footnote")}
      fontWeight="medium"
      color={theme.muted}
      layout={{ paddingLeft: rem(0.5) }}
    >
      {props.children}
    </Text>
  );
}

function SectionFooter(props: { readonly children: string }) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <Text
      fontSize={size("footnote")}
      color={theme.muted}
      numberOfLines={0}
      layout={{ paddingTop: rem(0.5), paddingLeft: rem(1), paddingRight: rem(1) }}
    >
      {props.children}
    </Text>
  );
}

/** A switch as the page's other rows look. The whole row flips it. */
function SwitchRow(props: {
  readonly icon: string;
  readonly title: string;
  readonly value: boolean;
  readonly disabled?: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const disabled = props.disabled === true;
  return (
    <GroupedRow
      icon={props.icon}
      title={props.title}
      disabled={disabled}
      accessory={
        <Switch
          inRow
          value={props.value}
          disabled={disabled}
          accessibilityTitle={props.title}
          onChange={props.onChange}
        />
      }
      onPress={() => props.onChange(!props.value)}
    />
  );
}

/** What is wrong in one line; a tap shows all of it. */
function ProblemLine(props: {
  readonly title: string;
  readonly reason: string;
  readonly traceId?: string | null;
  readonly warning?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { title, reason } = props;
  const traceId = props.traceId ?? null;
  const show = async () => {
    const choice = await showAlert(
      title,
      traceId === null ? reason : `${reason}\n\n${m(msg("Trace ID:"))} ${traceId}`,
      [
        { title: m(msg("Close")), style: "cancel" },
        ...(traceId === null ? [] : [{ title: m(msg("Copy trace ID")) }]),
      ],
    );
    if (choice === 1 && traceId !== null) copyText(traceId);
  };
  return (
    <GroupedRow
      icon="exclamationmark.triangle"
      iconColor={props.warning === true ? theme.warningForeground : theme.danger}
      title={title}
      subtitle={firstSentence(reason)}
      subtitleLines={1}
      chevron
      onPress={() => void show()}
    />
  );
}

function LinkedEnvironmentsRow({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentPresentation["entry"]["target"]["environmentId"];
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  // The names, since a full list makes the environment ask every linked machine whether it answers.
  const result = useAtomValue(peerLinkEnvironment.names({ environmentId, input: {} }));
  const links = AsyncResult.getOrElse(result, () => null)?.links ?? null;
  return (
    <GroupedRow
      icon="link"
      title={m(msg("Linked environments"))}
      // Expired links have no name here, so without any name there can still be links to renew.
      detail={links === null || links.length === 0 ? "" : String(links.length)}
      chevron
      onPress={onOpen}
    />
  );
}

function VersionRow(props: {
  readonly version: string;
  readonly note: ReturnType<typeof useEnvironmentUpdate>["view"]["note"];
  readonly onCheck: (() => void) | undefined;
}) {
  const m = useMessages();
  const { note, onCheck } = props;
  const show = async () => {
    if (note === null) return;
    const actions = [
      ...(note.link === undefined
        ? []
        : [{ title: note.link.title, run: () => openUrl(note.link!.url) }]),
      ...(onCheck === undefined ? [] : [{ title: m(msg("Check again")), run: onCheck }]),
    ];
    const choice = await showAlert(note.title, note.text, [
      { title: m(msg("Close")), style: "cancel" },
      ...actions,
    ]);
    actions[choice - 1]?.run();
  };
  return (
    <GroupedRow
      icon="cube"
      title="T3 Code"
      detail={props.version}
      {...(note === null ? {} : { chevron: true, onPress: () => void show() })}
    />
  );
}

/** The saved routes in the order they are tried, and how a drag changes it. */
function useRouteOrder(entry: EnvironmentPresentation["entry"]) {
  const { environmentId } = entry.target;
  const savedIds = connectionRoutes(entry).map((route) => connectionRouteId(route.target));
  const [pending, setPending] = useState<ReadonlyArray<string> | null>(null);
  const shownPending = pendingRouteOrder(pending, savedIds);
  // Dropped during render so a stale order never outlives the save it was for.
  if (pending !== null && shownPending === null) setPending(null);
  const ids = shownPending ?? savedIds;
  return {
    ids,
    move: (id: string, by: number) => {
      const from = ids.indexOf(id);
      const to = from + by;
      if (from === -1 || by === 0 || to < 0 || to >= ids.length) return;
      const next = [...ids];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      setPending(next);
      void runAtomCommand(appAtomRegistry, environmentCatalog.reorderRoutes, {
        environmentId,
        routeIds: next,
      }).then((result) => {
        if (result._tag === "Failure") setPending(null);
      });
    },
  };
}
