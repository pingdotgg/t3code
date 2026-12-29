import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  connectionErrorText,
  type ConnectionRoute,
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
  environmentDraftKey,
  environmentPageActions,
  environmentPageLine,
} from "@t3tools/client-runtime/environment-page";
import { connectionRouteKind } from "@t3tools/client-runtime/connection";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { firstSentence } from "@t3tools/client-runtime/provider-page-text";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentDraftAtom } from "../../state/environmentDraft.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { type PageBlock, ReorderPage } from "../../ui/ReorderPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { ActionRow, Note, SETTINGS_SECTION_GAP, SettingsPage, ToggleRow } from "./controls.tsx";
import {
  reconnectEnvironment,
  runEnvironmentAction,
  saveEnvironmentIdentity,
  setEnvironmentEnabled,
  setEnvironmentPinned,
  startRenaming,
  useConnectionDiagnosis,
  useEnvironmentAccess,
  useEnvironmentMcpUrl,
} from "./environmentActions.ts";
import { EnvironmentHeader, toneColor } from "./EnvironmentHeader.tsx";
import { showReason } from "./ProblemRow.tsx";
import { SharedThreadsSection } from "./SharedThreadsSection.tsx";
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

function Environment({ presentation }: { readonly presentation: EnvironmentPresentation }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { entry, connection, serverConfig } = presentation;
  const { environmentId, label } = entry.target;
  const outdated = entry.serverUpdateRequired === true;
  const access = useEnvironmentAccess(presentation);
  const { connected } = access;
  const { state, diagnosis } = useConnectionDiagnosis(presentation);
  const mcpUrl = useEnvironmentMcpUrl(presentation, connected);
  const {
    view: update,
    check,
    install,
  } = useEnvironmentUpdate({
    environmentId,
    label,
    connected,
    outdated,
  });

  const focused = useIsFocused();
  const { retryAt } = state;
  const waiting = entry.enabled && !connected && retryAt !== null;
  const retryInSeconds = useSecondClock(waiting && focused, (nowMs) =>
    retryAt === null || nowMs === 0 ? 0 : Math.ceil((retryAt - nowMs) / 1000),
  );
  const line = environmentPageLine(presentation, access.route, waiting ? retryInSeconds : null, m);

  const [name, setName] = useAtom(environmentDraftAtom(environmentDraftKey(environmentId, "name")));
  const renaming = access.canRename ? name : null;
  const [saving, setSaving] = useState(false);
  const [pickingIcon, setPickingIcon] = useState(false);
  const saveName = async () => {
    if (renaming === null) return;
    dismissKeyboard();
    const next = environmentNameToSave(renaming, label);
    if (next === null) {
      setName(null);
      return;
    }
    setSaving(true);
    const saved = await saveEnvironmentIdentity(
      environmentId,
      { environmentName: next },
      m(msg`Could not rename ${{ environment: label }}`),
    );
    setSaving(false);
    // A name typed while this one was saved is kept.
    if (saved) setName((current) => (current === renaming ? null : current));
  };
  const pickIcon = (kind: EnvironmentMachineKind) => {
    setPickingIcon(false);
    const detected = serverConfig?.environment.platform.machine ?? "server";
    void saveEnvironmentIdentity(
      environmentId,
      { environmentIcon: kind === detected ? null : kind },
      m(msg("Could not change the icon")),
    );
  };

  const menuItems = environmentPageActions({
    enabled: access.actions.enabled,
    hasMcpUrl: mcpUrl !== null,
    hasDiagnostics: diagnosis !== null,
  }).map((action) => ({
    id: action,
    title: m(ENVIRONMENT_ACTIONS[action].title),
    icon: ENVIRONMENT_ACTIONS[action].icon,
    destructive: action === "remove",
    onPress: () =>
      void runEnvironmentAction(action, environmentId, {
        mcpUrl,
        onRemoved: () => {
          if (navigation.isFocused()) navigation.goBack();
        },
      }),
  }));
  const cancelRename = () => {
    dismissKeyboard();
    setName(null);
  };

  const { offer } = update;
  const updateSection =
    offer === null ? null : (
      <GroupedSection {...(offer.footer === null ? {} : { footer: offer.footer })}>
        <ActionRow
          icon="arrow.up.circle"
          title={offer.title}
          busyTitle={offer.title}
          busy={offer.kind === "running"}
          spinner
          line={offer.line ?? undefined}
          onPress={() => {
            const { targetVersion, problem } = offer;
            if (offer.kind === "install" && targetVersion !== null) {
              if (problem === null) void install(targetVersion);
              else
                void showReason(m(msg("Not updated")), problem, () => void install(targetVersion));
            } else if (problem !== null) void showReason(offer.title, problem, check);
            else check?.();
          }}
        />
      </GroupedSection>
    );

  const error = connectionErrorText(connection, m);
  const unsupported = connection.phase === "unsupported" && !outdated;
  const awaitingApproval = entry.enabled && connection.awaitingApproval === true;
  const freeze = connected ? hostFreezeNotice(label, serverConfig?.lastEventLoopStall, m) : null;
  const problemRows: ReactNode[] = [];
  if (freeze !== null) {
    problemRows.push(
      <ProblemLine key="freeze" title={freeze.title} reason={freeze.description} warning />,
    );
  }
  if (diagnosis !== null && !outdated && !awaitingApproval) {
    problemRows.push(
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
    problemRows.push(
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
  if (entry.enabled && !connected && !unsupported && !outdated && problemRows.length > 0) {
    problemRows.push(
      <ActionRow
        key="retry"
        icon="arrow.clockwise"
        title={m(msg("Try now"))}
        onPress={() => reconnectEnvironment(environmentId)}
      />,
    );
  }

  const routes = useRouteRows(presentation, access.route, state.lastFailure);
  const before: PageBlock[] = [
    {
      key: "header",
      node: (
        <EnvironmentHeader
          presentation={presentation}
          line={line}
          name={renaming}
          onRename={access.canRename ? () => startRenaming(environmentId) : undefined}
          onChangeName={setName}
          pickingIcon={pickingIcon && access.canChangeIcon}
          onPressIcon={
            access.canChangeIcon ? () => setPickingIcon((picking) => !picking) : undefined
          }
          onPickIcon={pickIcon}
        />
      ),
    },
    ...(updateSection === null ? [] : [{ key: "update", node: updateSection }]),
    ...(problemRows.length === 0
      ? []
      : [{ key: "problem", node: <GroupedSection>{problemRows}</GroupedSection> }]),
    {
      key: "use",
      node: (
        <GroupedSection
          {...(entry.enabled
            ? {}
            : {
                footer: m(
                  msg("Its threads are hidden on this device. Nothing changes on the machine."),
                ),
              })}
        >
          <ToggleRow
            icon="power"
            title={m(msg("Use on this device"))}
            value={access.actions.enabled}
            disabled={!access.actions.canSwitch}
            onChange={(enabled) => setEnvironmentEnabled(environmentId, enabled)}
          />
          <ToggleRow
            icon="pin"
            title={m(msg("Pin to top"))}
            value={entry.pinned === true}
            onChange={(pinned) => setEnvironmentPinned(environmentId, pinned)}
          />
        </GroupedSection>
      ),
    },
    { key: "routes-title", node: <SectionTitle>{m(msg("Routes"))}</SectionTitle>, gap: rem(0.5) },
  ];
  const after: PageBlock[] = [
    ...(routes.rows.length > 1
      ? [
          {
            key: "routes-footer",
            node: (
              <SectionFooter>
                {m(msg("Tried from top to bottom. Hold and drag to reorder."))}
              </SectionFooter>
            ),
          },
        ]
      : []),
    ...(connected
      ? [
          {
            key: "about",
            node: (
              <GroupedSection>
                <LinkedEnvironmentsRow
                  environmentId={environmentId}
                  onOpen={() => navigation.push("LinkedEnvironments", { environmentId })}
                />
                {update.version === null ? null : (
                  <VersionRow version={update.version} note={update.note} onCheck={check} />
                )}
              </GroupedSection>
            ),
          },
          { key: "shared", node: <SharedThreadsSection environmentId={environmentId} />, gap: 0 },
        ]
      : []),
  ];

  return (
    <View layout={{ flex: 1 }}>
      {renaming === null ? (
        <NavigationBar
          itemStyle="standard"
          menu={{ title: m(msg("Environment actions")), items: menuItems }}
        />
      ) : (
        <NavigationBar
          itemStyle="standard"
          actions={{
            items: saving ? [] : [{ id: "cancel", title: m(msg("Cancel")), systemImage: "xmark" }],
            onSelect: cancelRename,
          }}
          confirm={{
            label: m(msg("Save")),
            busyLabel: saving ? m(msg("Saving…")) : undefined,
            onPress: () => void saveName(),
          }}
        />
      )}
      <ReorderPage
        before={before}
        rows={routes.rows}
        rowHeight={ROUTE_ROW_HEIGHT}
        lastRow={{
          key: "add-route",
          node: (
            <GroupedRow
              icon="plus"
              title={m(msg("Add route"))}
              onPress={() => navigation.push("AddEnvironment", { routeFor: environmentId })}
            />
          ),
        }}
        after={
          routes.rows.length > 1 || after.length === 0
            ? after
            : [{ key: "routes-gap", node: null }, ...after]
        }
        sectionGap={SETTINGS_SECTION_GAP}
        onMove={routes.move}
      />
    </View>
  );
}

const ROUTE_ROW_HEIGHT = rem(3.5);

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

function LinkedEnvironmentsRow(props: {
  readonly environmentId: EnvironmentPresentation["entry"]["target"]["environmentId"];
  readonly onOpen: () => void;
}) {
  const { environmentId } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  return canRead && offersLinkedEnvironments(config) ? <LinkCountRow {...props} /> : null;
}

function LinkCountRow({ environmentId, onOpen }: Parameters<typeof LinkedEnvironmentsRow>[0]) {
  const m = useMessages();
  const result = useAtomValue(peerLinkEnvironment.list({ environmentId, input: {} }));
  const links = AsyncResult.getOrElse(result, () => null)?.links ?? null;
  return (
    <GroupedRow
      icon="link"
      title={m(msg("Linked environments"))}
      detail={
        links === null
          ? ""
          : links.length === 0
            ? m(msg({ context: "no linked environments" })`None`)
            : String(links.length)
      }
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
      ...(onCheck === undefined ? [] : [{ title: m(msg("Try again")), run: onCheck }]),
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
function useRouteRows(
  presentation: EnvironmentPresentation,
  active: ConnectionRoute | null,
  failure: ReturnType<typeof useConnectionDiagnosis>["state"]["lastFailure"],
) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { entry, refusedRouteIds } = presentation;
  const { environmentId } = entry.target;
  const relayOffline = useAtomValue(
    relayEnvironmentDiscovery.stateValueAtom,
    ({ environments }) =>
      Option.getOrNull(environments.get(environmentId)?.status ?? Option.none())?.status ===
      "offline",
  );
  const saved = connectionRoutes(entry);
  const savedIds = saved.map((route) => connectionRouteId(route.target));
  const [pending, setPending] = useState<ReadonlyArray<string> | null>(null);
  const shownPending = pendingRouteOrder(pending, savedIds);
  // Dropped during render so a stale order never outlives the save it was for.
  if (pending !== null && shownPending === null) setPending(null);
  const order = shownPending ?? savedIds;
  const byId = new Map(saved.map((route) => [connectionRouteId(route.target), route]));
  return {
    rows: order.flatMap((id) => {
      const route = byId.get(id);
      if (route === undefined) return [];
      const status = connectionRouteStatus(
        route,
        {
          enabled: entry.enabled,
          connected: active !== null,
          active,
          refusedRouteIds,
          failure,
          relayOffline,
        },
        m,
      );
      return [
        {
          key: id,
          node: (
            <GroupedRow
              icon={CONNECTION_ROUTE_ICONS[connectionRouteKind(route)]}
              title={connectionRouteLabelText(route, m)}
              {...(status === null
                ? {}
                : { detail: status.text, detailColor: toneColor(theme, status.tone) })}
              chevron
              onPress={() => navigation.push("EnvironmentRoute", { environmentId, routeId: id })}
            />
          ),
        },
      ];
    }),
    move: (id: string, by: number) => {
      const from = order.indexOf(id);
      const to = from + by;
      if (from === -1 || by === 0 || to < 0 || to >= order.length) return;
      const next = [...order];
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
