import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  connectionErrorText,
  type EnvironmentPresentation,
  hostFreezeNotice,
} from "@t3tools/client-runtime/connection";
import { environmentNameToSave } from "@t3tools/client-runtime/environment-identity";
import {
  ENVIRONMENT_ACTIONS,
  environmentDraftKey,
  type EnvironmentNote,
  environmentPageActions,
  environmentPageLine,
} from "@t3tools/client-runtime/environment-page";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { firstSentence } from "@t3tools/client-runtime/provider-page-text";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Keyboard } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowSecondMs } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentServerConfig } from "../../state/entities";
import { environmentDraftAtom } from "../../state/environmentDraft";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { useConnectionDiagnosis } from "../connection/ConnectionDiagnosisDetails";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  startRenaming,
  useEnvironmentAccess,
  useEnvironmentActions,
  useEnvironmentMcpUrl,
  useSaveEnvironmentIdentity,
} from "./environmentActions";
import { EnvironmentHeader } from "./EnvironmentHeader";
import { EnvironmentRoutesSection } from "./EnvironmentRoutesSection";
import { SharedThreadsSection } from "./SharedThreadsSection";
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

  const { retryAt } = state;
  const waiting = entry.enabled && !connected && retryAt !== null;
  const nowMs = useNowSecondMs(waiting);
  const line = environmentPageLine(
    presentation,
    access.route,
    waiting ? Math.ceil((retryAt - nowMs) / 1000) : null,
    m,
  );

  const [name, setName] = useAtom(environmentDraftAtom(environmentDraftKey(environmentId, "name")));
  const renaming = access.canRename ? name : null;
  const [saving, setSaving] = useState(false);
  const [pickingIcon, setPickingIcon] = useState(false);
  const [dragging, setDragging] = useState(false);
  const saveName = async () => {
    if (renaming === null || saving) return;
    Keyboard.dismiss();
    const next = environmentNameToSave(renaming, label);
    if (next === null) {
      setName(null);
      return;
    }
    setSaving(true);
    const saved = await saveIdentity(
      environmentId,
      { environmentName: next },
      gt`Could not rename ${{ environment: label }}`,
    );
    setSaving(false);
    // A name typed while this one was saved is kept.
    if (saved) setName((current) => (current === renaming ? null : current));
  };
  const pickIcon = (kind: EnvironmentMachineKind) => {
    setPickingIcon(false);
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
  if (entry.enabled && !connected && !unsupported && !outdated && problemRows.length > 0) {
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
      {...(renaming === null
        ? {
            menus: [
              { title: gt`Environment actions`, icon: "ellipsis" as const, items: menuItems },
            ],
          }
        : {
            onClose: () => {
              Keyboard.dismiss();
              setName(null);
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
          label={label}
          kind={resolveEnvironmentMachineKind(serverConfig)}
          dimmed={!entry.enabled}
          line={line}
          name={renaming}
          saving={saving}
          onRename={access.canRename ? () => startRenaming(environmentId) : undefined}
          onChangeName={setName}
          onSubmitName={() => void saveName()}
          pickingIcon={pickingIcon && access.canChangeIcon}
          onPressIcon={
            access.canChangeIcon ? () => setPickingIcon((picking) => !picking) : undefined
          }
          onPickIcon={pickIcon}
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
        {problemRows.length === 0 ? null : <SettingsSection>{problemRows}</SettingsSection>}
        <SettingsSection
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
          onDragging={setDragging}
          onOpen={(routeId) =>
            navigation.navigate("SettingsEnvironmentRoute", { environmentId, routeId })
          }
          onAdd={() => navigation.navigate("SettingsEnvironmentNew", { routeFor: environmentId })}
        />
        {connected ? (
          <SettingsSection>
            <LinkedEnvironmentsRow
              environmentId={environmentId}
              onOpen={() => navigation.navigate("SettingsLinkedEnvironments", { environmentId })}
            />
            {update.version === null ? null : (
              <VersionRow version={update.version} note={update.note} onCheck={check} />
            )}
          </SettingsSection>
        ) : null}
        {connected ? <SharedThreadsSection environmentId={environmentId} /> : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function LinkedEnvironmentsRow(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const config = useEnvironmentServerConfig(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const offered = canRead && offersLinkedEnvironments(config);
  const { data } = useEnvironmentQuery(
    offered ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  if (!offered) return null;
  const count = data?.links.length;
  return (
    <ListRow
      icon="link"
      label={gt`Linked environments`}
      oneLine
      detail={
        count === undefined
          ? ""
          : count === 0
            ? gt({ context: "no linked environments" })`None`
            : String(count)
      }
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
          ...(onCheck === undefined ? [] : [{ text: gt`Try again`, onPress: onCheck }]),
        ])
      }
    />
  );
}
