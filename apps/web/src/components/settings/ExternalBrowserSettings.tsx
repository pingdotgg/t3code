import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthPreviewOperateScope,
  AuthSessionId,
  type BrowserImportSource,
  type BrowserImportSourceId,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ExternalBrowserHostSummary,
  type ExternalBrowserTarget,
  externalBrowserExtensionArchivePath,
  externalBrowserInstallScriptPath,
} from "@t3tools/contracts";
import { msg, part, plural, T, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useIsClientHostEnvironment } from "~/state/clientHostEnvironment";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { previewEnvironment, useExternalBrowserSnapshot } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { CommandBlock } from "../CommandBlock";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import {
  createExternalBrowserPairingLink,
  useCanPairExternalBrowser,
} from "../ExternalBrowserBridge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { resolveBrowserExtensionPairingUrl } from "./pairingUrls";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

// Browser names, which stay as they are in every language.
const INSTALL_TARGETS: ReadonlyArray<{
  readonly target: ExternalBrowserTarget;
  readonly name: string;
}> = [
  { target: "chromium", name: "Chromium" },
  { target: "firefox", name: "Firefox" },
  { target: "safari", name: "Safari" },
];

// Which build of the extension each browser this computer may have loads.
const SOURCE_TARGETS: Readonly<Record<BrowserImportSourceId, ExternalBrowserTarget>> = {
  chrome: "chromium",
  chromium: "chromium",
  edge: "chromium",
  brave: "chromium",
  vivaldi: "chromium",
  opera: "chromium",
  arc: "chromium",
  helium: "chromium",
  firefox: "firefox",
  zen: "firefox",
  safari: "safari",
};

/** Whether a paired browser is this installed one: "Chrome" is "Google Chrome", "Brave" is "Brave Browser". */
function isSameBrowser(installedName: string, pairedBrowserName: string): boolean {
  const installed = installedName.toLowerCase();
  const paired = pairedBrowserName.toLowerCase();
  return installed.includes(paired) || paired.includes(installed);
}

type InstallOutcome =
  | { readonly status: "remote" | "installing" }
  | { readonly status: "installed"; readonly directory: string }
  | { readonly status: "failed"; readonly message: string | null };

function InstallSteps({
  target,
  directory,
}: {
  readonly target: ExternalBrowserTarget;
  readonly directory: string;
}) {
  const gt = useGT();
  const pair = gt`Click the T3 Code icon in the browser's toolbar and pair it with this environment.`;
  const steps =
    target === "chromium"
      ? [
          gt`Open chrome://extensions and turn on Developer mode.`,
          gt`Choose Load unpacked and pick the folder above. If it is already loaded from there, press its reload button instead.`,
          pair,
        ]
      : target === "firefox"
        ? [
            gt`Open about:debugging#/runtime/this-firefox.`,
            gt`Choose Load Temporary Add-on and pick manifest.json in the folder above. Firefox forgets a temporary add-on when it quits, so load it again after a restart.`,
            pair,
          ]
        : [
            gt`Run the command above in Terminal. Safari runs an extension only from inside an app, which Xcode builds.`,
            gt`Run the Xcode project it opens.`,
            gt`In Safari, allow unsigned extensions in the Develop menu, then turn the extension on in Settings > Extensions.`,
            pair,
          ];
  return (
    <>
      <p>
        <T>The extension is in this folder on this machine:</T>{" "}
        <code className="break-all font-mono text-foreground">{directory}</code>
      </p>
      {target === "safari" ? (
        <CommandBlock
          command={`xcrun safari-web-extension-converter "${directory}" --macos-only --app-name "T3 Code for Safari"`}
        />
      ) : null}
      <ol className="list-decimal space-y-0.5 ps-4">
        {steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </>
  );
}

/**
 * Installs the extension the environment ships. A browser on the environment's machine gets it
 * unpacked there; any other browser gets a command to run on its own machine. Renders the menu
 * and then its outcome as siblings, so the parent lays them out.
 */
function ExternalBrowserInstallMenu({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const local = useIsClientHostEnvironment(environmentId);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const canInstall = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const install = useInstallExtension(environmentId);
  return (
    <ExternalBrowserInstallMenuView
      local={local}
      httpBaseUrl={httpBaseUrl}
      canInstall={canInstall}
      onInstall={install}
    />
  );
}

/** Unpacks the extension on the environment's machine. */
function useInstallExtension(
  environmentId: EnvironmentId,
): (target: ExternalBrowserTarget) => Promise<InstallOutcome> {
  const install = useAtomCommand(previewEnvironment.externalBrowserInstall, {
    reportFailure: false,
  });
  return async (target) => {
    const result = await install({ environmentId, input: { target } });
    if (result._tag === "Success") {
      return { status: "installed", directory: result.value.directory };
    }
    const error = squashAtomCommandFailure(result);
    return { status: "failed", message: error instanceof Error ? error.message : null };
  };
}

export function ExternalBrowserInstallMenuView({
  local,
  httpBaseUrl,
  canInstall,
  onInstall,
}: {
  /** Whether the browser runs on the environment's machine, where the extension can be unpacked. */
  readonly local: boolean;
  readonly httpBaseUrl: string | null;
  readonly canInstall: boolean;
  readonly onInstall: (target: ExternalBrowserTarget) => Promise<InstallOutcome>;
}) {
  const gt = useGT();
  const [chosen, setChosen] = useState<
    (InstallOutcome & { readonly target: ExternalBrowserTarget }) | null
  >(null);

  const choose = async (target: ExternalBrowserTarget) => {
    if (!local) {
      setChosen({ target, status: "remote" });
      return;
    }
    setChosen({ target, status: "installing" });
    setChosen({ target, ...(await onInstall(target)) });
  };

  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="sm"
              variant="outline"
              disabled={
                chosen?.status === "installing" || (local ? !canInstall : httpBaseUrl === null)
              }
            />
          }
        >
          <T>Install extension</T>
          <ChevronDownIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="start">
          {INSTALL_TARGETS.map(({ target, name }) => (
            <MenuItem key={target} onClick={() => void choose(target)}>
              {name}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
      {chosen === null || chosen.status === "installing" ? null : (
        <div className="order-1 min-w-0 basis-full space-y-2 text-xs text-muted-foreground">
          {chosen.status === "installed" ? (
            <InstallSteps target={chosen.target} directory={chosen.directory} />
          ) : chosen.status === "failed" ? (
            <p className="text-destructive-foreground">
              {chosen.message ?? gt`The extension could not be installed.`}
            </p>
          ) : httpBaseUrl === null ? null : (
            <>
              {/* Over plain HTTP anyone on the path could change a script piped into a shell. */}
              {httpBaseUrl.startsWith("https:") ? (
                <>
                  <p>
                    <T>
                      Run this on the machine your browser runs on. It unpacks the extension and
                      prints how to load it.
                    </T>
                  </p>
                  <CommandBlock
                    command={`curl -fsSL ${environmentEndpointUrl(httpBaseUrl, externalBrowserInstallScriptPath(chosen.target))} | sh`}
                  />
                </>
              ) : (
                <p>
                  <T>
                    The connection to this environment is not encrypted, so the download could be
                    changed on the way. Download it on a network you trust, or reach the environment
                    over HTTPS, for example with Tailscale Serve.
                  </T>
                </p>
              )}
              <Button
                size="xs"
                variant="link"
                render={
                  <a
                    href={environmentEndpointUrl(
                      httpBaseUrl,
                      externalBrowserExtensionArchivePath(chosen.target),
                    )}
                    download
                  />
                }
              >
                {httpBaseUrl.startsWith("https:") ? (
                  <T>Or download the .zip</T>
                ) : (
                  <T>Download the .zip</T>
                )}
              </Button>
            </>
          )}
        </div>
      )}
    </>
  );
}

const PAIRING_LINK_CLIPBOARD_TARGET = {
  target: "pairing link",
  unavailableMessage: msg("Clipboard API is unavailable while copying the pairing link."),
  failureMessage: msg("Failed to copy the pairing link to the clipboard."),
};

/** Like the install menu, renders its button and then the link it could not copy as siblings. */
function PairingLinkButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canPair = useCanPairExternalBrowser(environmentId);
  const [creating, setCreating] = useState(false);
  // A browser may refuse a copy that follows a network request, so the link stays to copy by hand.
  const [uncopied, setUncopied] = useState<string | null>(null);
  const { copyToClipboard } = useCopyToClipboard<string>({
    target: PAIRING_LINK_CLIPBOARD_TARGET,
    onCopy: () => {
      setUncopied(null);
      toastManager.add({
        type: "success",
        title: gt`Pairing link copied`,
        description: gt`Paste it in the extension's popup. It works once.`,
      });
    },
    onError: (_error, link) => setUncopied(link),
  });

  const create = async () => {
    setCreating(true);
    const link = await createExternalBrowserPairingLink(environmentId);
    setCreating(false);
    if (link === null) {
      toastManager.add({ type: "error", title: gt`Could not create a pairing link` });
      return;
    }
    copyToClipboard(link, link);
  };

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={!canPair || creating}
        onClick={() => void create()}
      >
        <T>Copy pairing link</T>
      </Button>
      {uncopied === null ? null : (
        <div className="order-1 flex min-w-0 basis-full items-center gap-2">
          <Input
            readOnly
            size="sm"
            aria-label={gt`Pairing link`}
            value={uncopied}
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button size="sm" variant="outline" onClick={() => copyToClipboard(uncopied, uncopied)}>
            {gt({ context: "verb, copies a link" })`Copy`}
          </Button>
        </div>
      )}
    </>
  );
}

/** Opens a pairing page in the system browser, where the extension takes the link on its own. */
function PairBrowserButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canPair = useCanPairExternalBrowser(environmentId);
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const [creating, setCreating] = useState(false);

  const open = async () => {
    setCreating(true);
    const link = await createExternalBrowserPairingLink(
      environmentId,
      resolveBrowserExtensionPairingUrl,
    );
    setCreating(false);
    if (link === null) {
      toastManager.add({ type: "error", title: gt`Could not create a pairing link` });
      return;
    }
    await openInSystemBrowser(link).catch((error: unknown) => {
      toastManager.add({
        type: "error",
        title: gt`Could not open the pairing link`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    });
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="sm"
          variant="outline"
          disabled={!canPair || creating}
          onClick={() => void open()}
        >
          <T>Pair a browser</T>
        </Button>
      }
      label={
        <T>
          Opens a one-time link in your default browser. The T3 Code extension there pairs on its
          own.
        </T>
      }
    />
  );
}

/** The browsers installed on this computer, read from the desktop app. */
function useInstalledBrowsers(): ReadonlyArray<BrowserImportSource> | null {
  const [sources, setSources] = useState<ReadonlyArray<BrowserImportSource> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the desktop app which browsers this computer has
  useEffect(() => {
    const preview = window.desktopBridge?.preview;
    if (!preview) return;
    let current = true;
    void preview.listBrowserImportSources().then(
      (all) => {
        if (!current) return;
        setSources(
          all.filter(
            (source) =>
              source.unavailable !== "notInstalled" && source.unavailable !== "unsupportedPlatform",
          ),
        );
      },
      () => {
        if (current) setSources([]);
      },
    );
    return () => {
      current = false;
    };
  }, []);
  return sources;
}

function LocalBrowserRow({
  environmentId,
  source,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly source: BrowserImportSource;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const canPair = useCanPairExternalBrowser(environmentId);
  const canInstall = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const install = useInstallExtension(environmentId);
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const [busy, setBusy] = useState(false);
  const [installOutcome, setInstallOutcome] = useState<InstallOutcome | null>(null);
  const target = SOURCE_TARGETS[source.id];

  const setUp = async () => {
    setBusy(true);
    const link = await createExternalBrowserPairingLink(
      environmentId,
      resolveBrowserExtensionPairingUrl,
    );
    if (link === null) {
      setBusy(false);
      toastManager.add({ type: "error", title: gt`Could not create a pairing link` });
      return;
    }
    const opened =
      (await window.desktopBridge?.preview.openUrlInBrowser(source.id, link).catch(() => false)) ??
      false;
    if (!opened) {
      await openInSystemBrowser(link).then(
        () =>
          toastManager.add({
            type: "info",
            title: gt`Opened in your default browser`,
            description: gt`T3 Code could not open ${{ browser: source.name }} directly.`,
          }),
        (error: unknown) =>
          toastManager.add({
            type: "error",
            title: gt`Could not open the pairing link`,
            ...(error instanceof Error ? { description: error.message } : {}),
          }),
      );
    }
    setBusy(false);
  };

  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2">
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-1.5">
          <ConnectionStatusDot dotClassName={connected ? "bg-success" : "bg-muted-foreground/40"} />
          <span className="truncate text-sm font-medium text-foreground">{source.name}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {connected
            ? gt({ context: "state of a connected browser" })`Connected`
            : gt({ context: "state of a browser the extension is not paired in" })`Not set up`}
        </p>
      </div>
      <div className="flex items-center gap-2">
        {connected ? null : (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!canInstall || installOutcome?.status === "installing"}
            onClick={async () => {
              setInstallOutcome({ status: "installing" });
              setInstallOutcome(await install(target));
            }}
          >
            <T>Install extension</T>
          </Button>
        )}
        <Button
          size="xs"
          variant="outline"
          disabled={!canPair || busy}
          onClick={() => void setUp()}
        >
          {gt({ context: "verb, pairs a browser with T3 Code" })`Set up`}
        </Button>
      </div>
      {installOutcome === null || installOutcome.status === "installing" ? null : (
        <div className="min-w-0 basis-full space-y-2 text-xs text-muted-foreground">
          {installOutcome.status === "installed" ? (
            <InstallSteps target={target} directory={installOutcome.directory} />
          ) : installOutcome.status === "failed" ? (
            <p className="text-destructive-foreground">
              {installOutcome.message ?? gt`The extension could not be installed.`}
            </p>
          ) : null}
        </div>
      )}
    </li>
  );
}

/** Each browser this computer has, with a one-click way to pair it. */
function LocalBrowserList({
  environmentId,
  hosts,
}: {
  readonly environmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<ExternalBrowserHostSummary>;
}) {
  const sources = useInstalledBrowsers();
  if (sources === null || sources.length === 0) return null;
  const localHosts = hosts.filter((host) => host.loopbackShared);
  return (
    <div className="pt-3">
      <p className="text-xs font-medium text-muted-foreground">
        <T>Browsers on this computer</T>
      </p>
      <ul className="divide-y divide-border/60">
        {sources.map((source) => (
          <LocalBrowserRow
            key={source.id}
            environmentId={environmentId}
            source={source}
            connected={localHosts.some((host) => isSameBrowser(source.name, host.browserName))}
          />
        ))}
      </ul>
    </div>
  );
}

function ConnectedBrowserRow({
  environmentId,
  host,
}: {
  readonly environmentId: EnvironmentId;
  readonly host: ExternalBrowserHostSummary;
}) {
  const gt = useGT();
  const canRevoke = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const revokeClient = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const [revoking, setRevoking] = useState(false);
  const tabs = gt`${plural(
    { count: host.tabs.length },
    {
      "=0": "No agent tabs",
      one: part`${{ count: host.tabs.length }} agent tab`,
      other: part`${{ count: host.tabs.length }} agent tabs`,
    },
  )}`;
  return (
    <li className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-1.5">
          <ConnectionStatusDot dotClassName="bg-success" />
          <span className="truncate text-sm font-medium text-foreground">{host.label}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {[
            host.browserName,
            host.os,
            gt({ context: "state of a connected browser" })`Connected`,
            tabs,
          ].join(" · ")}
        </p>
      </div>
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={!canRevoke || revoking}
        onClick={async () => {
          setRevoking(true);
          const result = await revokeClient({
            environmentId,
            input: { sessionId: AuthSessionId.make(host.sessionId) },
          });
          setRevoking(false);
          if (result._tag === "Failure") {
            toastManager.add({
              type: "error",
              title: gt`Could not revoke ${{ browser: host.label }}`,
            });
          }
        }}
      >
        {gt({ context: "verb, ends a paired browser's access" })`Revoke`}
      </Button>
    </li>
  );
}

function ExternalBrowserEnvironment({
  environmentId,
  label,
  anchored,
}: {
  readonly environmentId: EnvironmentId;
  /** Names the environment when the page shows more than one. */
  readonly label: string | null;
  readonly anchored: boolean;
}) {
  const setting = useSearchableSetting()("external-browser-connect");
  const hosts = useExternalBrowserSnapshot(environmentId)?.hosts ?? [];
  // Pairing opens the link in a browser here, which only the desktop app can pick.
  const local = useIsClientHostEnvironment(environmentId);
  const listsLocalBrowsers = isElectron && local;
  return (
    <SettingsRow
      {...(anchored ? { id: setting.id } : {})}
      title={label ?? setting.title}
      description={
        <T>
          Install the extension, then pair it from its toolbar popup. A paired browser only serves
          agent tabs. Chromium covers Chrome, Edge, Brave and Arc; Firefox covers Zen.
        </T>
      }
    >
      {listsLocalBrowsers ? <LocalBrowserList environmentId={environmentId} hosts={hosts} /> : null}
      <div className="flex flex-wrap items-center gap-2 pt-3 pb-2">
        <ExternalBrowserInstallMenu environmentId={environmentId} />
        {listsLocalBrowsers ? null : <PairBrowserButton environmentId={environmentId} />}
        <PairingLinkButton environmentId={environmentId} />
      </div>
      {hosts.length === 0 ? (
        <p className="pb-2 text-xs text-muted-foreground">
          <T>No browser is connected.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/60 pb-1">
          {hosts.map((host) => (
            <ConnectedBrowserRow key={host.clientId} environmentId={environmentId} host={host} />
          ))}
        </ul>
      )}
    </SettingsRow>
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

/** Rows for the Browser page: the user's own browsers as a place agents open pages. */
export function ExternalBrowserSettings() {
  const { environments, connectedEnvironments } = useSettingsScope();
  return (
    <>
      <PreferExternalBrowserSetting />
      {connectedEnvironments.map((environment, index) => (
        <ExternalBrowserEnvironment
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={
            connectedEnvironments.length > 1
              ? settingsScopeEnvironmentLabel(environment, environments)
              : null
          }
          anchored={index === 0}
        />
      ))}
    </>
  );
}
