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
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { authEnvironment } from "../../state/auth.ts";
import { previewEnvironment } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, confirmAlert, shareUrl, showAlert } from "../../ui/uikit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ActionRow } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { SettingSwitch } from "./SettingSwitch.tsx";
import type { ScopedSettings } from "./useScopedSettingsTargets.ts";

const browserListAtom = createExternalBrowserListAtom({
  snapshotAtom: previewEnvironment.externalBrowserSnapshot,
  preparedConnectionValueAtom: environmentSession.preparedConnectionValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

const DISCONNECT = msg({
  context: "verb, ends a paired browser's access to an environment",
})`Disconnect`;

/** apps/mobile's ExternalBrowsersSection, for the selected environments with it on in Labs. */
export function ExternalBrowsersSection({ page }: { readonly page: ScopedSettings }) {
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
  const m = useMessages();
  const { browsers, environments } = useAtomValue(
    browserListAtom(externalBrowserListKey(targets.map(({ environment }) => environment))),
  );
  return (
    <GroupedSection separated title={m(msg("Your browsers"))}>
      <SettingSwitch
        icon="globe"
        title={m(msg("Prefer your own browser"))}
        description={m(msg("When one is connected"))}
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
    </GroupedSection>
  );
}

function BrowserRow({
  browser,
  environments,
}: {
  readonly browser: BrowserEntry;
  readonly environments: ReadonlyArray<PairingEnvironment>;
}) {
  const m = useMessages();
  const theme = useTheme();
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
        ? m(msg("Paired · reconnects within a minute"))
        : m(msg("Paired · not running"))
      : more.length === 0
        ? m(msg`Connected to ${{ environment: first }}`)
        : m(
            msg`Connected to ${{ environment: first }} and ${plural(
              { count: more.length },
              {
                one: part`${{ count: more.length }} more`,
                other: part`${{ count: more.length }} more`,
              },
            )}`,
          );

  const disconnect = async () => {
    const confirmed = await confirmAlert({
      title: m(msg`Disconnect ${{ browser: browser.name }}?`),
      message: m(
        msg`Agents on ${{ environments: [...new Set(revocable.map(({ environmentId }) => labelOf(environmentId)))].join(", ") }} can no longer open tabs in it.`,
      ),
      confirmTitle: m(DISCONNECT),
      destructive: true,
    });
    if (!confirmed) return;
    setBusy(true);
    const ended = await disconnectBrowser(appAtomRegistry, authEnvironment.revokeClient, revocable);
    setBusy(false);
    if (!ended) {
      alert(
        mNow(msg`Could not disconnect ${{ browser: browser.name }}`),
        mNow(msg("The action could not be completed. Try again.")),
      );
    }
  };

  return (
    <MatrixListRow
      oneLine
      leading={<Icon name="globe" size={22} color={theme.iconMuted} />}
      title={browser.name}
      aside={browser.detail === null ? null : { text: browser.detail, notice: null }}
      note={{ dot: first === undefined ? "muted" : "success", text: status }}
      {...(revocable.length === 0
        ? {}
        : {
            action: busy ? m(msg("Disconnecting…")) : m(DISCONNECT),
            actionTone: "danger" as const,
            disabled: busy,
            onPress: () => void disconnect(),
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
  const m = useMessages();
  const [creating, setCreating] = useState(false);
  const pairable = environments.filter(({ blocked }) => blocked === null);
  const [blocked] = environments;
  const reason =
    pairable.length > 0 || blocked === undefined
      ? undefined
      : blocked.blocked === "ssh"
        ? m(msg("Not available over SSH yet."))
        : blocked.blocked === "relay"
          ? m(msg("Not available over T3 Connect yet."))
          : m(msg("You don't have permission"));

  const create = async () => {
    const index =
      pairable.length === 1
        ? 0
        : await chooseOption(
            m(msg("New pairing link")),
            pairable.map(({ label }) => ({ title: label, selected: false })),
          );
    const environment = pairable[index];
    if (environment === undefined) return;
    const { environmentId } = environment;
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
      alert(
        mNow(msg("Could not create a pairing link")),
        mNow(msg("The action could not be completed. Try again.")),
      );
      return;
    }
    const chosen = await showAlert(mNow(msg("Pairing link")), "", [
      { title: mNow(msg("Copy link")) },
      { title: mNow(msg({ context: "verb, opens the system share sheet" })`Share link`) },
      { title: mNow(msg("Cancel")), style: "cancel" },
    ]);
    if (chosen === 0) copyText(link);
    if (chosen === 1) shareUrl(link);
  };

  return (
    <ActionRow
      icon="plus"
      title={m(msg("New pairing link"))}
      line={reason ?? m(msg("Paste it in the T3 Code extension"))}
      busy={creating}
      busyTitle={m(msg("Creating…"))}
      disabled={pairable.length === 0}
      onPress={() => void create()}
    />
  );
}
