import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  connectionErrorText,
  connectionRouteId,
  connectionRoutes,
  type EnvironmentPresentation,
  hostFreezeNotice,
} from "@t3tools/client-runtime/connection";
import {
  environmentDraftAtom,
  renamingAtom,
  savingNameAtom,
} from "@t3tools/client-runtime/environment-editing";
import { environmentNameToSave } from "@t3tools/client-runtime/environment-identity";
import {
  ENVIRONMENT_ACTIONS,
  type EnvironmentNote,
  environmentPageActions,
} from "@t3tools/client-runtime/environment-page";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { firstSentence } from "@t3tools/client-runtime/provider-page-text";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Keyboard, type ViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentCatalog } from "../../connection/catalog";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { confirmTrustHostKey } from "../connection/confirmTrustHostKey";
import { useConnectionDiagnosis } from "../connection/ConnectionDiagnosisDetails";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  useEnvironmentAccess,
  useEnvironmentActions,
  useEnvironmentMcpUrl,
  useSaveEnvironmentIdentity,
} from "./environmentActions";
import { EnvironmentHeader } from "./EnvironmentHeader";
import { EnvironmentIconPicker } from "./EnvironmentIconPicker";
import { EnvironmentRoutesSection } from "./EnvironmentRoutesSection";
import { useEnvironmentUpdate } from "./useEnvironmentUpdate";

/** One saved environment: the machine on top, then only what belongs to it. */
export function SettingsEnvironmentDetailRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  if (presentation === null) {
    return (
      <SettingsScreen title="">
        <Text className="p-5 text-base text-foreground-muted">
          <T>This environment is no longer saved on this device.</T>
        </Text>
      </SettingsScreen>
    );
  }
  return <Environment key={environmentId} presentation={presentation} />;
}

function Environment({ presentation }: { readonly presentation: EnvironmentPresentation }) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const connections = useRemoteConnections();
  const showReason = useReasonAlert();
  const runAction = useEnvironmentActions();
  const saveIdentity = useSaveEnvironmentIdentity();
  const trustHostIdentity = useAtomCommand(
    environmentCatalog.trustHostIdentity,
    "trust host identity",
  );
  const { entry, connection, serverConfig } = presentation;
  const { environmentId, label } = entry.target;
  const outdated = entry.serverUpdateRequired === true;
  const access = useEnvironmentAccess(environmentId, presentation);
  const { connected } = access;
  const { state, diagnosis } = useConnectionDiagnosis(environmentId, presentation);
  const mcpUrl = useEnvironmentMcpUrl(presentation, connected);
  const {
    view: update,
    check,
    install,
  } = useEnvironmentUpdate({ environmentId, label, connected, outdated });

  const renaming = useAtomValue(renamingAtom(environmentId)) && access.canRename;
  const saving = useAtomValue(savingNameAtom(environmentId));
  const pageRef = useRef<ViewInstance>(null);
  const [draggedRoute, setDraggedRoute] = useState<string | null>(null);
  const dragging = connectionRoutes(entry).some(
    ({ target }) => connectionRouteId(target) === draggedRoute,
  );
  // The dragged route went away, so its drag never ends. It must not lock the page if it comes back.
  if (draggedRoute !== null && !dragging) setDraggedRoute(null);
  const saveName = async () => {
    const draft = environmentDraftAtom(environmentId, "name");
    const name = appAtomRegistry.get(draft);
    if (name === null || saving) return;
    Keyboard.dismiss();
    const next = environmentNameToSave(name, label);
    if (next === null) {
      appAtomRegistry.set(draft, null);
      return;
    }
    appAtomRegistry.set(savingNameAtom(environmentId), true);
    const saved = await saveIdentity(
      environmentId,
      { environmentName: next },
      gt`Could not rename ${{ environment: label }}`,
    );
    appAtomRegistry.set(savingNameAtom(environmentId), false);
    // A name typed while this one was saved is kept.
    if (saved && appAtomRegistry.get(draft) === name) appAtomRegistry.set(draft, null);
  };
  const pickIcon = (kind: EnvironmentMachineKind) => {
    const detected = serverConfig?.environment.platform.machine ?? "server";
    void saveIdentity(
      environmentId,
      { environmentIcon: kind === detected ? null : kind },
      gt`Could not change the icon`,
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
      runAction(action, environmentId, {
        mcpUrl,
        diagnosis,
        label,
        onRemoved: () => {
          if (navigation.isFocused()) navigation.goBack();
        },
      }),
  }));

  const showDetails = (title: string, reason: string, traceId: string | null) =>
    Dialog.alert(title, traceId === null ? reason : `${reason}\n\n${gt`Trace ID:`} ${traceId}`, [
      { text: gt`Close`, style: "cancel" },
      ...(traceId === null
        ? []
        : [
            {
              text: gt`Copy trace ID`,
              onPress: () => copyTextWithHaptic(traceId, { target: "connection-trace-id" }),
            },
          ]),
    ]);

  const canReadLinks = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const offersLinks = canReadLinks && offersLinkedEnvironments(serverConfig);
  const { offer } = update;
  const pressOffer = () => {
    if (offer === null) return;
    const { targetVersion, problem } = offer;
    if (offer.kind === "install" && targetVersion !== null) {
      if (problem === null) install(targetVersion);
      else showReason(gt`Not updated`, problem, () => install(targetVersion));
    } else if (problem !== null) showReason(offer.title, problem, check);
    else check?.();
  };

  const error = connectionErrorText(connection, m);
  const unsupported = connection.phase === "unsupported" && !outdated;
  const awaitingApproval = entry.enabled && connection.awaitingApproval === true;
  const freeze = connected ? hostFreezeNotice(label, serverConfig?.lastEventLoopStall, m) : null;
  const problemRows: ReactNode[] = [];
  if (freeze !== null) {
    problemRows.push(
      <ListRow
        key="freeze"
        icon="exclamationmark.triangle"
        label={freeze.title}
        description={firstSentence(freeze.description)}
        descriptionTone="warning"
        oneLine
        onPress={() => showDetails(freeze.title, freeze.description, null)}
      />,
    );
  }
  if (diagnosis !== null && !outdated && !awaitingApproval) {
    problemRows.push(
      <ListRow
        key="diagnosis"
        icon="exclamationmark.triangle"
        label={gt`What went wrong`}
        description={diagnosis.headline}
        oneLine
        onPress={() => navigation.navigate("SettingsEnvironmentDiagnosis", { environmentId })}
      />,
    );
  } else if (error !== null && entry.enabled && !connected && !outdated) {
    const title = unsupported
      ? gt`Client not supported`
      : awaitingApproval
        ? gt`Waiting for approval`
        : gt`What went wrong`;
    problemRows.push(
      <ListRow
        key="error"
        icon="exclamationmark.triangle"
        label={title}
        description={firstSentence(error)}
        oneLine
        onPress={() => showDetails(title, error, connection.traceId)}
      />,
    );
  }
  const { offeredHostKey } = connection;
  if (entry.enabled && offeredHostKey !== undefined) {
    problemRows.push(
      <ListRow
        key="host-key"
        icon="key"
        label={gt`Trust new identity`}
        onPress={() =>
          confirmTrustHostKey(
            label,
            offeredHostKey,
            () => void trustHostIdentity({ environmentId, pin: offeredHostKey.pin }),
            m,
          )
        }
      />,
    );
  } else if (entry.enabled && !connected && !unsupported && !outdated && problemRows.length > 0) {
    problemRows.push(
      <ListActionRow
        key="retry"
        icon="arrow.clockwise"
        label={gt`Try now`}
        onPress={() => connections.onReconnectEnvironment(environmentId)}
      />,
    );
  }

  return (
    <SettingsScreen
      title=""
      {...(!renaming
        ? {
            menus: [
              { title: gt`Environment actions`, icon: "ellipsis" as const, items: menuItems },
            ],
          }
        : {
            onClose: () => {
              Keyboard.dismiss();
              appAtomRegistry.set(environmentDraftAtom(environmentId, "name"), null);
            },
            closeAccessibilityLabel: gt`Cancel`,
            confirm: { label: gt`Save`, loading: saving, onPress: () => void saveName() },
          })}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        scrollEnabled={!dragging}
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <EnvironmentHeader
          presentation={presentation}
          access={access}
          retryAt={state.retryAt}
          saving={saving}
          onSubmitName={() => void saveName()}
          pageRef={pageRef}
        />
        {offer === null ? null : (
          <SettingsSection footer={offer.footer ?? undefined}>
            <ListActionRow
              icon="arrow.up.circle"
              label={offer.title}
              description={offer.line ?? undefined}
              oneLine
              loading={offer.kind === "running"}
              onPress={pressOffer}
            />
          </SettingsSection>
        )}
        {problemRows.length === 0 ? null : (
          <SettingsSection separated>{problemRows}</SettingsSection>
        )}
        <SettingsSection
          separated
          footer={
            entry.enabled
              ? undefined
              : gt`Its threads are hidden on this device. Nothing changes on the machine.`
          }
        >
          <SettingsSwitchRow
            icon="power"
            label={gt`Use on this device`}
            value={access.actions.enabled}
            disabled={!access.actions.canSwitch}
            onValueChange={(enabled) =>
              void connections.onSetEnvironmentEnabled(environmentId, enabled)
            }
          />
          <SettingsSwitchRow
            icon="pin"
            label={gt`Pin to top`}
            value={entry.pinned === true}
            onValueChange={(pinned) =>
              void connections.onSetEnvironmentPinned(environmentId, pinned)
            }
          />
        </SettingsSection>
        <EnvironmentRoutesSection
          presentation={presentation}
          active={access.route}
          failure={state.lastFailure}
          onDragging={setDraggedRoute}
          onOpen={(routeId) =>
            navigation.navigate("SettingsEnvironmentRoute", { environmentId, routeId })
          }
          onAdd={() => navigation.navigate("SettingsEnvironmentNew", { routeFor: environmentId })}
        />
        {connected && (offersLinks || update.version !== null) ? (
          <SettingsSection separated>
            {offersLinks ? (
              <LinkedEnvironmentsRow
                environmentId={environmentId}
                onOpen={() => navigation.navigate("SettingsLinkedEnvironments", { environmentId })}
              />
            ) : null}
            {update.version === null ? null : (
              <VersionRow version={update.version} note={update.note} onCheck={check} />
            )}
          </SettingsSection>
        ) : null}
      </ScreenScrollView>
      <EnvironmentIconPicker
        environmentId={environmentId}
        selected={resolveEnvironmentMachineKind(serverConfig)}
        allowed={access.canChangeIcon}
        onPick={pickIcon}
        pageRef={pageRef}
      />
    </SettingsScreen>
  );
}

function LinkedEnvironmentsRow(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { environmentId } = props;
  // The names, since a full list makes the environment ask every linked machine whether it answers.
  const { data } = useEnvironmentQuery(peerLinkEnvironment.names({ environmentId, input: {} }));
  const count = data?.links.length;
  return (
    <ListRow
      icon="link"
      label={gt`Linked environments`}
      oneLine
      // Expired links have no name here, so without any name there can still be links to renew.
      detail={count === undefined || count === 0 ? "" : String(count)}
      onPress={props.onOpen}
    />
  );
}

function VersionRow(props: {
  readonly version: string;
  readonly note: EnvironmentNote | null;
  readonly onCheck: (() => void) | undefined;
}) {
  const gt = useGT();
  const { note, onCheck, version } = props;
  if (note === null) {
    return <ListRowLayout icon="cube" label="T3 Code" detail={version} oneLine />;
  }
  const { link } = note;
  return (
    <ListRow
      icon="cube"
      label="T3 Code"
      detail={version}
      oneLine
      onPress={() =>
        Dialog.alert(note.title, note.text, [
          { text: gt`Close`, style: "cancel" },
          ...(link === undefined
            ? []
            : [{ text: link.title, onPress: () => void tryOpenExternalUrl(link.url) }]),
          ...(onCheck === undefined ? [] : [{ text: gt`Check again`, onPress: onCheck }]),
        ])
      }
    />
  );
}
