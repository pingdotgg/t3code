import { useAtomValue } from "@effect/atom-react";
import {
  createBrowserPairingLink,
  createExternalBrowserListAtom,
  disconnectBrowser,
  externalBrowserListKey,
} from "@t3tools/client-runtime/preview/external-browser-access";
import {
  type BrowserEntry,
  connectedEnvironmentIds,
  type PairingEnvironment,
  safariReconnectDeadline,
} from "@t3tools/client-runtime/preview/external-browsers";
import { settingAvailability } from "@t3tools/client-runtime/setting-switch";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Share } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { useNowMinuteMs } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../state/atom-registry";
import { authEnvironment } from "../../state/auth";
import { previewEnvironment } from "../../state/preview";
import { environmentSession } from "../../state/session";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { SettingsSection } from "./components/SettingsSection";
import { SettingSwitch } from "./components/SettingSwitch";
import { type ScopedSettings, useScopedSettingsTargets } from "./useScopedSettingsTargets";

const browserListAtom = createExternalBrowserListAtom({
  snapshotAtom: previewEnvironment.externalBrowserSnapshot,
  preparedConnectionValueAtom: environmentSession.preparedConnectionValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

/** The user's own browsers, for the selected environments that have them on in Labs. */
export function ExternalBrowsersSection() {
  const page = useScopedSettingsTargets();
  const targets = page.projectSelected
    ? []
    : page.targets.filter(({ settings }) => settings.externalBrowsersEnabled);
  if (targets.length === 0) return null;
  return <ExternalBrowsers page={page} targets={targets} />;
}

function ExternalBrowsers({
  page,
  targets,
}: {
  readonly page: ScopedSettings;
  readonly targets: ScopedSettings["targets"];
}) {
  const gt = useGT();
  const m = useMessages();
  const { browsers, environments } = useAtomValue(
    browserListAtom(externalBrowserListKey(targets.map(({ environment }) => environment))),
  );
  return (
    <SettingsSection separated title={gt`Your browsers`}>
      <SettingSwitch
        icon="globe"
        label={gt`Prefer your own browser`}
        description={gt`When one is connected`}
        setting="preferExternalBrowser"
        page={{
          ...page,
          targets,
          write: (patch) =>
            page.write(
              patch,
              settingAvailability(targets, Object.keys(patch), page.access, m).targets,
            ),
        }}
      />
      {browsers.map((browser) => (
        <BrowserRow key={browser.key} browser={browser} environments={environments} />
      ))}
      <PairingLinkRow environments={environments} />
    </SettingsSection>
  );
}

function BrowserRow({
  browser,
  environments,
}: {
  readonly browser: BrowserEntry;
  readonly environments: ReadonlyArray<PairingEnvironment>;
}) {
  const gt = useGT();
  const nowMs = useNowMinuteMs();
  const [busy, setBusy] = useState(false);
  const labelOf = (id: EnvironmentId) =>
    environments.find(({ environmentId }) => environmentId === id)?.label ?? "";
  const [first, ...more] = connectedEnvironmentIds(browser).map(labelOf);
  const revocable = browser.connections.filter(({ environmentId }) =>
    environments.some((entry) => entry.environmentId === environmentId && entry.canRevoke),
  );
  const status =
    first === undefined
      ? safariReconnectDeadline(browser.connections.map(({ host }) => host)) > nowMs
        ? gt`Paired · reconnects within a minute`
        : gt`Paired · not running`
      : more.length === 0
        ? gt`Connected to ${{ environment: first }}`
        : gt`Connected to ${{ environment: first }} and ${plural(
            { count: more.length },
            {
              one: part`${{ count: more.length }} more`,
              other: part`${{ count: more.length }} more`,
            },
          )}`;

  const disconnect = async () => {
    setBusy(true);
    const ended = await disconnectBrowser(appAtomRegistry, authEnvironment.revokeClient, revocable);
    setBusy(false);
    if (!ended) {
      Dialog.alert(
        gt`Could not disconnect ${{ browser: browser.name }}`,
        gt`The action could not be completed. Try again.`,
      );
    }
  };

  return (
    <MatrixListRow
      oneLine
      leading={
        <SymbolView
          name="globe"
          size={22}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      }
      title={browser.name}
      aside={browser.detail === null ? null : { text: browser.detail, notice: null }}
      note={{ dot: first === undefined ? "muted" : "success", text: status }}
      {...(revocable.length === 0
        ? {}
        : {
            action: busy
              ? gt`Disconnecting…`
              : gt({
                  context: "verb, ends a paired browser's access to an environment",
                })`Disconnect`,
            actionTone: "danger" as const,
            disabled: busy,
            onPress: () =>
              void Dialog.confirm({
                title: gt`Disconnect ${{ browser: browser.name }}?`,
                message: gt`Agents on ${{ environments: [...new Set(revocable.map(({ environmentId }) => labelOf(environmentId)))].join(", ") }} can no longer open tabs in it.`,
                confirmText: gt({
                  context: "verb, ends a paired browser's access to an environment",
                })`Disconnect`,
                destructive: true,
                onConfirm: () => void disconnect(),
              }),
          })}
    />
  );
}

/** Makes a link for the extension's popup in a browser on any computer. */
function PairingLinkRow({
  environments,
}: {
  readonly environments: ReadonlyArray<PairingEnvironment>;
}) {
  const gt = useGT();
  const [creating, setCreating] = useState(false);
  const pairable = environments.filter(({ blocked }) => blocked === null);
  const [blocked] = environments;
  const reason =
    pairable.length > 0 || blocked === undefined
      ? undefined
      : blocked.blocked === "ssh"
        ? gt`Not available over SSH yet.`
        : blocked.blocked === "relay"
          ? gt`Not available over T3 Connect yet.`
          : gt`You don't have permission`;

  const create = async ({ environmentId }: PairingEnvironment) => {
    setCreating(true);
    const link = await createBrowserPairingLink(
      appAtomRegistry,
      authEnvironment.createPairingCredential,
      environmentId,
      Option.getOrUndefined(
        appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
      )?.httpBaseUrl,
    );
    setCreating(false);
    if (link === null) {
      Dialog.alert(
        gt`Could not create a pairing link`,
        gt`The action could not be completed. Try again.`,
      );
      return;
    }
    void Dialog.choose(gt`Pairing link`, [
      {
        text: gt`Copy link`,
        onPress: () => copyTextWithHaptic(link, { target: "pairing link" }),
      },
      {
        text: gt({ context: "verb, opens the system share sheet" })`Share link`,
        onPress: () => {
          // Android ignores `url`. The rejection is dropped: it could repeat the link.
          Share.share(Platform.OS === "ios" ? { url: link } : { message: link }).catch(
            () => undefined,
          );
        },
      },
    ]);
  };

  return (
    <ListActionRow
      icon="plus"
      label={gt`New pairing link`}
      description={reason ?? gt`Paste it in the T3 Code extension`}
      oneLine
      loading={creating}
      disabled={pairable.length === 0}
      onPress={() => {
        const [only, second] = pairable;
        if (only !== undefined && second === undefined) return void create(only);
        void Dialog.choose(
          gt`New pairing link`,
          pairable.map((environment) => ({
            text: environment.label,
            onPress: () => void create(environment),
          })),
        );
      }}
    />
  );
}
