import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import {
  ACCESS_SETTINGS,
  type AccessSettingId,
  accessSettingPresence,
  accessSettingTarget,
  type AccessSettingsEnvironment,
  createAccessSettingsAtom,
  createAccessSettingWriter,
  encryptionNeedsGuestLinksChoice,
  isAccessSettingSaving,
  tunnelOffQuestion,
  tunnelProblems,
} from "@t3tools/client-runtime/access-settings";
import type { AccessEnvironment } from "@t3tools/client-runtime/access-matrix";
import { createCloudLinkCommands, requireRelayClient } from "@t3tools/client-runtime/cloud-link";
import { END_TO_END_ENCRYPTION_DOCS_URL } from "@t3tools/client-runtime/guest-links-encryption";
import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { e2eeKeyFingerprint } from "@t3tools/shared/e2eeTunnel";
import * as Effect from "effect/Effect";
import { getMessages, msg, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Linking } from "react-native";

import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { ListRow } from "../../../components/ui/ListRow";
import { ScopedSwitchRow } from "../../../components/ui/ScopedSwitchRow";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { appAtomRegistry } from "../../../state/atom-registry";
import { cloudLinkStateAtom } from "../../../state/cloudLink";
import { environmentPresentations } from "../../../state/presentation";
import { relayEnvironmentDiscovery } from "../../../state/relay";
import { environmentSession } from "../../../state/session";
import { refreshManagedRelayEnvironments } from "../../cloud/managedRelayState";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { openAccount } from "../../layout/account-presentation";
import { SettingsSection } from "../components/SettingsSection";
import { confirmGuestLinksEncryption } from "../guestLinksEncryptionDialog";
import { accessEnvironmentsAtom } from "./accessClients";
import { saveEnvironmentSettings } from "../useSettingsWriter";

const settingsAtom = createAccessSettingsAtom({
  accessEnvironmentsAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  preparedConnectionValueAtom: environmentSession.preparedConnectionValueAtom,
  linkStateAtom: cloudLinkStateAtom,
  relayDiscoveryAtom: relayEnvironmentDiscovery.stateValueAtom,
  cloudConfigured: hasCloudPublicConfig,
});

const {
  save: saveSwitch,
  refreshLink,
  refreshLinks,
} = createAccessSettingWriter({
  registry: appAtomRegistry,
  settingsAtom,
  linkStateAtom: cloudLinkStateAtom,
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
  saveSettings: saveEnvironmentSettings,
  refreshRelayEnvironments: relayEnvironmentDiscovery.refresh,
  onTunnelsChanged: refreshManagedRelayEnvironments,
});

const ICONS: Record<AccessSettingId, AppSymbolName> = {
  approval: "checkmark.shield",
  encryption: "lock",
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
            key={id}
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
      <EncryptionKeys settings={settings} />
      {props.children}
    </SettingsSection>
  );
}

/** The fingerprints to compare when a device says a host's key changed. */
function EncryptionKeys(props: { readonly settings: ReadonlyArray<AccessSettingsEnvironment> }) {
  const gt = useGT();
  const keys = props.settings.flatMap(({ environment, config }) => {
    const pin = config?.environment.e2eeTunnelPin;
    return pin === undefined
      ? []
      : [{ label: environment.label, fingerprint: e2eeKeyFingerprint(pin) }];
  });
  if (keys.length === 0) return null;
  const show = () =>
    Dialog.alert(
      gt`Encryption keys`,
      [
        ...keys.map(({ label, fingerprint }) => `${label}\n${fingerprint}`),
        gt`If a device says a key changed, compare the one it shows with these.`,
      ].join("\n\n"),
      [
        { text: gt`Close`, style: "cancel" },
        {
          text: gt`More info`,
          onPress: () => void Linking.openURL(END_TO_END_ENCRYPTION_DOCS_URL),
        },
      ],
    );
  return (
    <ListRow
      icon="key"
      label={gt`Encryption keys`}
      description={gt`Compare when a key changes`}
      oneLine
      onPress={show}
    />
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
  const state = scopedSwitch(
    settings.flatMap((entry) => accessSettingTarget(id, entry) ?? []),
    messages,
  );
  const saving = isAccessSettingSaving(id, settings);

  const save = async (
    environments: ReadonlyArray<AccessEnvironment>,
    on: boolean,
    turnOffGuestLinks = false,
  ) => {
    const outcome = await saveSwitch(id, environments, on, messages, { turnOffGuestLinks });
    const failure = environmentWriteFailure(outcome, messages);
    if (failure === null) return;
    Dialog.alert(failure.title, failure.message, [
      { text: messages(msg("Close")), style: "cancel" },
      {
        text: messages(msg("Try again")),
        onPress: () =>
          void save(
            outcome.failed.map(({ environment }) => environment),
            on,
            turnOffGuestLinks,
          ),
      },
    ]);
  };
  const change = (on: boolean) => {
    const environments = state.writes(on);
    if (id === "encryption" && on && encryptionNeedsGuestLinksChoice(settings, environments)) {
      return confirmGuestLinksEncryption(
        "require-encryption",
        (choice) => void save(environments, on, choice === "turn-off-other"),
        messages,
      );
    }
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
      saving={saving}
      onChange={change}
    />
  );
}
