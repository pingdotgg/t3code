import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import {
  ACCESS_SETTINGS,
  type AccessSettingId,
  accessSettingPresence,
  accessSettingTarget,
  type AccessSettingsEnvironment,
  createAccessSettingsAtom,
  accessSwitchWrites,
  createAccessSettingWriter,
  type PendingAccessSwitch,
  tunnelOffQuestion,
  tunnelProblems,
} from "@t3tools/client-runtime/access-settings";
import type { AccessEnvironment } from "@t3tools/client-runtime/access-matrix";
import {
  createCloudLinkCommands,
  createCloudLinkStateAtom,
  requireRelayClient,
} from "@t3tools/client-runtime/cloud-link";
import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import * as Effect from "effect/Effect";
import { getMessages, msg, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Linking } from "react-native";

import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { ListRow } from "../../../components/ui/ListRow";
import { ScopedSwitchRow } from "../../../components/ui/ScopedSwitchRow";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentPresentations } from "../../../state/presentation";
import { relayEnvironmentDiscovery } from "../../../state/relay";
import { serverEnvironment } from "../../../state/server";
import { environmentSession } from "../../../state/session";
import { refreshManagedRelayEnvironments } from "../../cloud/managedRelayState";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { openAccount } from "../../layout/account-presentation";
import { SettingsSection } from "../components/SettingsSection";
import { accessEnvironmentsAtom } from "./accessClients";

const linkStateAtom = createCloudLinkStateAtom(connectionAtomRuntime);

const settingsAtom = createAccessSettingsAtom({
  accessEnvironmentsAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  preparedConnectionValueAtom: environmentSession.preparedConnectionValueAtom,
  linkStateAtom,
  relayDiscoveryAtom: relayEnvironmentDiscovery.stateValueAtom,
  cloudConfigured: hasCloudPublicConfig,
});

const { write, refreshLink, refreshLinks } = createAccessSettingWriter({
  registry: appAtomRegistry,
  settingsAtom,
  linkStateAtom,
  commands: createCloudLinkCommands(
    connectionAtomRuntime,
    "mobile",
    Effect.map(
      Effect.promise(() => getMessages()),
      (m) => ({
        relayUrl: resolveCloudPublicConfig().relay.url,
        m,
        prepareTunnel: requireRelayClient(m),
      }),
    ),
  ),
  updateSettings: serverEnvironment.updateSettings,
  refreshRelayEnvironments: relayEnvironmentDiscovery.refresh,
  onTunnelsChanged: refreshManagedRelayEnvironments,
});

const ICONS: Record<AccessSettingId, AppSymbolName> = {
  approval: "checkmark.shield",
  tunnel: "globe",
  preview: "desktopcomputer",
  activity: "bell.badge",
  webhooks: "tray.and.arrow.down",
};

/** The switches of Sharing & access, each written to every environment in view that can take it. */
export function AccessSettingsSection(props: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
  /** Rows below the switches. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const all = useAtomValue(settingsAtom);
  useFocusEffect(refreshLinks);
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  const settings = all.filter(({ environment }) =>
    props.environments.some(({ environmentId }) => environmentId === environment.environmentId),
  );
  // A new scope drops what was picked for the old one.
  const scope = props.environments.map(({ environmentId }) => environmentId).join(",");
  return (
    <SettingsSection separated title={gt`Settings`}>
      {ACCESS_SETTINGS.map(({ id, label, description }) => {
        const account = id === "tunnel" || id === "activity" || id === "webhooks";
        const presence = accessSettingPresence(id, settings);
        if (presence === "hidden") return null;
        if (account && !signedIn) {
          return id === "tunnel" ? (
            <ListRow
              key={id}
              icon={ICONS[id]}
              label={messages(label)}
              detail={gt`Sign in`}
              onPress={openAccount}
            />
          ) : null;
        }
        return (
          <AccessSwitch
            key={`${id}:${scope}`}
            id={id}
            label={messages(label)}
            description={presence === "checking" ? gt`Checking…` : messages(description)}
            settings={settings}
          />
        );
      })}
      {tunnelProblems(settings, messages).map(({ environmentId, label, message, helpUrl }) => (
        <ListRow
          key={environmentId}
          icon="exclamationmark.triangle"
          label={gt`Tunnel not working`}
          description={label}
          oneLine
          onPress={() =>
            Dialog.alert(gt`Tunnel not working`, message, [
              { text: gt`Close`, style: "cancel" },
              { text: gt`More info`, onPress: () => void Linking.openURL(helpUrl) },
            ])
          }
        />
      ))}
      {settings.map(({ environment: { environmentId, label }, linkFailure }) =>
        linkFailure === null ? null : (
          <ListRow
            key={environmentId}
            icon="exclamationmark.triangle"
            label={gt`Couldn't check T3 Connect`}
            description={linkFailure.retrying ? gt`Checking…` : label}
            oneLine
            disabled={linkFailure.retrying}
            onPress={() =>
              Dialog.alert(
                gt`Couldn't check T3 Connect`,
                errorDisplayMessage(linkFailure.error, messages) ??
                  gt`The environment request failed.`,
                [
                  { text: gt`Close`, style: "cancel" },
                  { text: gt`Try again`, onPress: () => refreshLink(environmentId) },
                ],
              )
            }
          />
        ),
      )}
      {props.children}
    </SettingsSection>
  );
}

function AccessSwitch(props: {
  readonly id: AccessSettingId;
  readonly label: string;
  readonly description: string;
  readonly settings: ReadonlyArray<AccessSettingsEnvironment>;
}) {
  const messages = useMessages();
  const { id, label, settings } = props;
  const [pending, setPending] = useState<PendingAccessSwitch | null>(null);
  const state = scopedSwitch(
    settings.flatMap((entry) => accessSettingTarget(id, entry) ?? []),
    messages,
  );
  // Keeps showing what was picked until every environment reports it back.
  if (pending !== null && !pending.busy && state.writes(pending.on).length === 0) setPending(null);

  const save = async (environments: ReadonlyArray<AccessEnvironment>, on: boolean) => {
    setPending({ on, busy: true, environments });
    const m = await getMessages();
    const outcome = await writeToEnvironments(environments, (environment) =>
      write(id, environment, on, m),
    );
    const failure = environmentWriteFailure(outcome, m);
    setPending(failure === null ? { on, busy: false, environments } : null);
    if (failure === null) return;
    Dialog.alert(failure.title, failure.message, [
      { text: m(msg("Close")), style: "cancel" },
      {
        text: m(msg("Try again")),
        onPress: () =>
          void save(
            outcome.failed.map(({ environment }) => environment),
            on,
          ),
      },
    ]);
  };
  const change = (on: boolean) => {
    const environments = accessSwitchWrites(state, pending, on);
    const question =
      id === "tunnel" && !on
        ? tunnelOffQuestion(
            settings.filter(({ environment }) =>
              environments.some(({ environmentId }) => environmentId === environment.environmentId),
            ),
            messages,
          )
        : null;
    if (question === null) return void save(environments, on);
    void Dialog.confirm({
      title: question.title,
      message: question.message,
      confirmText: question.confirm,
      destructive: true,
      onConfirm: () => void save(environments, on),
    });
  };
  return (
    <ScopedSwitchRow
      icon={ICONS[id]}
      label={label}
      description={props.description}
      state={state}
      pending={pending}
      onChange={change}
    />
  );
}
