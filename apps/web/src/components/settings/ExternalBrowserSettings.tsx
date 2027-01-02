import { useAtomValue } from "@effect/atom-react";
import { disconnectBrowser } from "@t3tools/client-runtime/preview/external-browser-access";
import {
  type BrowserEntry,
  type BrowserEnvironmentHosts,
  connectedEnvironmentIds,
  groupBrowsers,
  isSafariBrowser,
  pairingBlock,
  type PairingEnvironment,
} from "@t3tools/client-runtime/preview/external-browsers";
import { AuthAccessWriteScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { InstalledBrowser } from "@t3tools/contracts/browserImport";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { part, plural, T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { authEnvironment } from "~/state/auth";
import { isClientHostEnvironment } from "~/state/clientHostEnvironment";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { useExternalBrowserSnapshots } from "~/state/preview";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { preparedConnectionsAtom, useEnvironmentsWithScope } from "~/state/session";

import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { AddBrowserWizard, PairingLinkButton } from "./AddBrowserWizard";
import {
  BrowserEnvironmentsDialog,
  OfflineSummary,
  usePairInstalledBrowser,
} from "./PairBrowserDialog";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { SettingsScopeSubset } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** The browsers installed on this computer, read from the desktop app. */
function useInstalledBrowsers(): ReadonlyArray<InstalledBrowser> | null {
  const [browsers, setBrowsers] = useState<ReadonlyArray<InstalledBrowser> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the desktop app which browsers this computer has
  useEffect(() => {
    const preview = window.desktopBridge?.preview;
    if (!preview) return;
    let current = true;
    const show = (found: ReadonlyArray<InstalledBrowser>) => {
      if (current) setBrowsers(found);
    };
    void preview.listInstalledBrowsers().then(show, () => show([]));
    return () => {
      current = false;
    };
  }, []);
  return browsers;
}

/** Reads the environment rows of the page once: their hosts, and whether a browser can pair there. */
function useBrowserEnvironments() {
  const { environments: all } = useEnvironments();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const desktop = window.desktopBridge !== undefined;
  const connected = all
    .filter(
      ({ connection, serverConfig }) =>
        connection.phase === "connected" && serverConfig?.settings.externalBrowsersEnabled === true,
    )
    .map((environment) => ({
      environment,
      local: isClientHostEnvironment(
        environment.environmentId,
        hostEnvironmentId,
        environment.entry.target,
        desktop,
      ),
    }))
    .toSorted((a, b) => Number(b.local) - Number(a.local));
  const environments = connected.map(({ environment }) => environment);
  const ids = environments.map((environment) => environment.environmentId);
  // One stream per environment, shared with every other reader of these ids.
  const snapshots = useExternalBrowserSnapshots(ids);
  const prepared = useAtomValue(preparedConnectionsAtom(environmentIdsKey(ids)));
  const canShare = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const canOperate = useEnvironmentsWithScope(environments, AuthPreviewOperateScope);

  const pairing = connected.map(({ environment, local }, index): PairingEnvironment => {
    const id = environment.environmentId;
    return {
      environmentId: id,
      label: settingsScopeEnvironmentLabel(environment, environments),
      local,
      blocked: pairingBlock({
        entry: environment.entry,
        connection: prepared[index]!,
        canShareAccess: canShare.has(id),
        canOperatePreviews: canOperate.has(id),
      }),
      canRevoke: canShare.has(id),
    };
  });
  const hosts = connected.map(({ environment, local }, index): BrowserEnvironmentHosts => ({
    environmentId: environment.environmentId,
    local,
    hosts: snapshots[index]?.hosts ?? [],
    offline: snapshots[index]?.offlineHosts ?? [],
  }));
  const reported = hosts.filter((_, index) => snapshots[index] != null);
  return { pairing, hosts, reported };
}

/** The browsers the user paired, each with where it is connected, and the way to add one. */
function YourBrowsers() {
  const gt = useGT();
  const setting = useSearchableSetting()("external-browser-connect");
  const { pairing, hosts, reported } = useBrowserEnvironments();
  // Only the desktop app can open a page in a chosen browser, and only from this computer's environment.
  const localEnvironmentId =
    (isElectron ? pairing.find((environment) => environment.local)?.environmentId : null) ?? null;
  const installed = useInstalledBrowsers();
  const pair = usePairInstalledBrowser(localEnvironmentId);
  const [adding, setAdding] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const browsers = groupBrowsers(
    localEnvironmentId === null ? [] : (installed ?? []),
    hosts,
  ).filter(({ connections }) => connections.length > 0);
  const labels = new Map(
    pairing.map((environment) => [environment.environmentId, environment.label]),
  );
  return (
    <>
      <SettingsRow
        id={setting.id}
        title={gt`Your browsers`}
        description={gt`Each browser you paired, and the environments whose agents can open tabs in it.`}
        control={
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon />
            <T>Add browser</T>
          </Button>
        }
      >
        {browsers.length === 0 ? null : (
          <ul aria-label={gt`Your browsers`} className="divide-y divide-border/60 pt-1 pb-1">
            {browsers.map((browser) => (
              <BrowserRow
                key={browser.key}
                browser={browser}
                connectedTo={connectedEnvironmentIds(browser).flatMap((id) => labels.get(id) ?? [])}
                onOpen={() => setSelectedKey(browser.key)}
              />
            ))}
          </ul>
        )}
      </SettingsRow>
      <AddBrowserWizard
        open={adding}
        onOpenChange={setAdding}
        environments={pairing}
        hosts={reported}
        installed={localEnvironmentId === null ? null : installed}
        onPair={pair}
      />
      <BrowserEnvironmentsDialog
        browser={browsers.find((browser) => browser.key === selectedKey) ?? null}
        environments={pairing}
        launchable={localEnvironmentId !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedKey(null);
        }}
        onPair={pair}
        onDisconnect={async (connection) => {
          if (
            !(await disconnectBrowser(appAtomRegistry, authEnvironment.revokeClient, [connection]))
          ) {
            toastManager.add({
              type: "error",
              title: gt`Could not disconnect ${{ browser: connection.host.label }}`,
            });
          }
        }}
        renderPairingLink={(environmentId) => <PairingLinkButton environmentId={environmentId} />}
      />
    </>
  );
}

function BrowserRow({
  browser,
  connectedTo,
  onOpen,
}: {
  readonly browser: BrowserEntry;
  /** Labels of the environments it is connected to, in page order. Paired elsewhere counts too. */
  readonly connectedTo: ReadonlyArray<string>;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const first = connectedTo[0];
  const more = connectedTo.length - 1;
  return (
    <li className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-1.5">
          <ConnectionStatusDot
            dotClassName={first === undefined ? "bg-muted-foreground/40" : "bg-success"}
          />
          <span
            dir="auto"
            className="max-w-full shrink-0 truncate text-sm font-medium text-foreground"
          >
            {browser.name}
          </span>
          {browser.detail === null ? null : (
            <span className="min-w-0 truncate text-sm text-muted-foreground">
              · <bdi>{browser.detail}</bdi>
            </span>
          )}
          {isSafariBrowser(browser.name) ? (
            <Badge variant="outline" size="sm">
              {gt({ context: "label on a feature that is still being tested" })`Beta`}
            </Badge>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          {first === undefined ? (
            <OfflineSummary hosts={browser.connections.map((connection) => connection.host)} />
          ) : more === 0 ? (
            gt`Connected to ${{ environment: first }}`
          ) : (
            gt`Connected to ${{ environment: first }} and ${plural(
              { count: more },
              { one: part`${{ count: more }} more`, other: part`${{ count: more }} more` },
            )}`
          )}
        </p>
      </div>
      <Button size="xs" variant="outline" onClick={onOpen}>
        {gt({ context: "verb, opens where a browser is paired" })`Manage`}
      </Button>
    </li>
  );
}

function PreferExternalBrowserSetting() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["preferExternalBrowser"]}
      {...searchableSetting("prefer-external-browser")}
      description={gt`Agents open pages in a browser you paired instead of the built-in preview, whenever one is connected.`}
      resetAction={
        settings.preferExternalBrowser !== DEFAULT_SERVER_SETTINGS.preferExternalBrowser ? (
          <SettingResetButton
            ariaLabel={gt`Reset prefer your own browser to default`}
            onClick={() =>
              updateSettings({
                preferExternalBrowser: DEFAULT_SERVER_SETTINGS.preferExternalBrowser,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["preferExternalBrowser"]}
          aria-label={gt`Prefer your own browser`}
          checked={settings.preferExternalBrowser}
          onCheckedChange={(enabled) => updateSettings({ preferExternalBrowser: enabled })}
        />
      }
    />
  );
}

/** The Browser page's rows for the user's own browsers, for environments that have them on in Labs. */
export function ExternalBrowserSettings() {
  return (
    <>
      <SettingsScopeSubset matches={({ settings }) => settings.externalBrowsersEnabled}>
        <PreferExternalBrowserSetting />
      </SettingsScopeSubset>
      <YourBrowsers />
    </>
  );
}
