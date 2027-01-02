import { useAtomValue } from "@effect/atom-react";
import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import { resolveBrowserExtensionPairingUrl } from "@t3tools/client-runtime/environment-access";
import { disconnectBrowser } from "@t3tools/client-runtime/preview/external-browser-access";
import {
  type BrowserEntry,
  type BrowserEnvironmentHosts,
  connectedEnvironmentIds,
  defaultPairingEnvironment,
  EXTENSION_TARGETS,
  groupBrowsers,
  isSafariBrowser,
  pairingBlock,
  type PairingEnvironment,
  remoteInstallCommand,
} from "@t3tools/client-runtime/preview/external-browsers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { InstalledBrowser } from "@t3tools/contracts/browserImport";
import {
  type ExternalBrowserTarget,
  externalBrowserExtensionArchivePath,
} from "@t3tools/contracts/externalBrowser";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { msg, part, plural, T, useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect, useState } from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { isElectron } from "~/env";
import { isLoopbackHostname } from "~/environments/primary/target";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { isMacPlatform } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { authEnvironment } from "~/state/auth";
import { isClientHostEnvironment, useIsClientHostEnvironment } from "~/state/clientHostEnvironment";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironmentHttpBaseUrl, useEnvironments } from "~/state/environments";
import { previewEnvironment, useExternalBrowserSnapshots } from "~/state/preview";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import {
  preparedConnectionsAtom,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { CommandBlock } from "../CommandBlock";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import {
  createExternalBrowserPairingLink,
  useCanPairExternalBrowser,
} from "../ExternalBrowserBridge";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  BrowserEnvironmentsDialog,
  OfflineSummary,
  usePairingBlockText,
  usePairInstalledBrowser,
} from "./PairBrowserDialog";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { SettingsScopeSubset } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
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

type InstallOutcome =
  | { readonly status: "remote" | "installing" }
  | { readonly status: "installed"; readonly directory: string; readonly inApp: boolean }
  | { readonly status: "failed"; readonly message: string | null };

function FolderPath({ path }: { readonly path: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1500 });
  return (
    <div className="flex items-center gap-1.5">
      <code dir="ltr" className="min-w-0 break-all font-mono text-foreground">
        {path}
      </code>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={isCopied ? gt`Copied` : gt`Copy path`}
        onClick={() => copyToClipboard(path, undefined)}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </Button>
    </div>
  );
}

function InstallSteps({
  target,
  directory,
  inApp,
}: {
  readonly target: ExternalBrowserTarget;
  readonly directory: string;
  /** The T3 Code app on the environment's machine carries the extension, so Safari lists it. */
  readonly inApp: boolean;
}) {
  const gt = useGT();
  const pair = gt`Click the T3 Code icon in the browser's toolbar and pair it with this environment.`;
  if (inApp) {
    return (
      <ol className="list-decimal space-y-0.5 ps-4">
        <li>
          {gt`Open Safari > Settings > Extensions and turn on T3 Code. If it is not listed, quit and reopen T3 Code once.`}
        </li>
        <li>{pair}</li>
      </ol>
    );
  }
  // macOS hides the folder in the browser's file picker, which opens a pasted path.
  const mac = isMacPlatform(navigator.platform);
  const steps =
    target === "chromium"
      ? [
          gt`Open chrome://extensions and turn on Developer mode.`,
          mac
            ? gt`Choose Load unpacked, press ⌘⇧G, paste the path and open the folder. If it is already loaded from there, press its reload button instead.`
            : gt`Choose Load unpacked and pick the folder above. If it is already loaded from there, press its reload button instead.`,
          pair,
        ]
      : target === "firefox"
        ? [
            gt`Open about:debugging#/runtime/this-firefox.`,
            mac
              ? gt`Choose Load Temporary Add-on, press ⌘⇧G, paste the path and open manifest.json. Firefox forgets a temporary add-on when it quits, so load it again after a restart.`
              : gt`Choose Load Temporary Add-on and pick manifest.json in the folder above. Firefox forgets a temporary add-on when it quits, so load it again after a restart.`,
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
        <T>The extension is in this folder on this machine:</T>
      </p>
      <FolderPath path={directory} />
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
  environmentId: EnvironmentId | null,
): (target: ExternalBrowserTarget) => Promise<InstallOutcome> {
  const install = useAtomCommand(previewEnvironment.externalBrowserInstall, {
    reportFailure: false,
  });
  return async (target) => {
    if (environmentId === null) return { status: "failed", message: null };
    const result = await install({ environmentId, input: { target } });
    if (result._tag === "Success") {
      return {
        status: "installed",
        directory: result.value.directory,
        inApp: result.value.inApp === true,
      };
    }
    const error = squashAtomCommandFailure(result);
    return { status: "failed", message: error instanceof Error ? error.message : null };
  };
}

function ExternalBrowserInstallMenuView({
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

  const command =
    httpBaseUrl === null || chosen === null
      ? null
      : remoteInstallCommand(httpBaseUrl, chosen.target);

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
            <InstallSteps
              target={chosen.target}
              directory={chosen.directory}
              inApp={chosen.inApp}
            />
          ) : chosen.status === "failed" ? (
            <p className="text-destructive-foreground">
              {chosen.message ?? gt`The extension could not be installed.`}
            </p>
          ) : httpBaseUrl === null ? null : (
            <>
              {command !== null ? (
                <>
                  <p>
                    <T>
                      Run this on the machine your browser runs on. It unpacks the extension and
                      prints how to load it.
                    </T>
                  </p>
                  <CommandBlock command={command} />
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
                {command !== null ? <T>Or download the .zip</T> : <T>Download the .zip</T>}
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
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  // The extension asks first about a T3 Code that is not on its own computer.
  const pairsAlone = httpBaseUrl !== null && isLoopbackHostname(new URL(httpBaseUrl).hostname);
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
        pairsAlone ? (
          <T>
            Opens a one-time link in your default browser. The T3 Code extension there pairs on its
            own.
          </T>
        ) : (
          <T>
            Opens a one-time link in your default browser. Confirm it in the T3 Code extension's
            popup there.
          </T>
        )
      }
    />
  );
}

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
  return { pairing, hosts };
}

/** The user's browsers, each with where it is connected, and the manual ways to pair one. */
function YourBrowsers() {
  const gt = useGT();
  const { pairing, hosts } = useBrowserEnvironments();
  // Only the desktop app can open a page in a chosen browser, and only from this computer's environment.
  const localEnvironmentId =
    (isElectron ? pairing.find((environment) => environment.local)?.environmentId : null) ?? null;
  const sources = useInstalledBrowsers();
  const install = useInstallExtension(localEnvironmentId);
  const canInstall = useEnvironmentScope(localEnvironmentId, AuthPreviewOperateScope);
  const pair = usePairInstalledBrowser(localEnvironmentId);

  const browsers = groupBrowsers(localEnvironmentId === null ? [] : (sources ?? []), hosts);
  return (
    <YourBrowsersView
      browsers={browsers}
      environments={pairing}
      launchable={localEnvironmentId !== null}
      loading={localEnvironmentId !== null && sources === null}
      canInstall={canInstall}
      onInstall={install}
      onPair={pair}
      onDisconnect={async (connection) => {
        const { host } = connection;
        if (
          !(await disconnectBrowser(appAtomRegistry, authEnvironment.revokeClient, [connection]))
        ) {
          toastManager.add({
            type: "error",
            title: gt`Could not disconnect ${{ browser: host.label }}`,
          });
        }
      }}
      renderPairingLink={(environmentId) => <PairingLinkButton environmentId={environmentId} />}
      renderOtherWays={(defaultOpen) => (
        <OtherWaysToPair environments={pairing} defaultOpen={defaultOpen} />
      )}
    />
  );
}

function YourBrowsersView({
  browsers,
  environments,
  launchable,
  loading,
  canInstall,
  onInstall,
  onPair,
  onDisconnect,
  renderPairingLink,
  renderOtherWays,
}: {
  readonly browsers: ReadonlyArray<BrowserEntry>;
  readonly environments: ReadonlyArray<PairingEnvironment>;
  readonly launchable: boolean;
  /** Still asking the desktop app which browsers this computer has. */
  readonly loading: boolean;
  readonly canInstall: boolean;
  readonly onInstall: (target: ExternalBrowserTarget) => Promise<InstallOutcome>;
  readonly onPair: ComponentProps<typeof BrowserEnvironmentsDialog>["onPair"];
  readonly onDisconnect: ComponentProps<typeof BrowserEnvironmentsDialog>["onDisconnect"];
  readonly renderPairingLink: (environmentId: EnvironmentId) => ReactNode;
  /** Open from the start when there is no browser to set up. */
  readonly renderOtherWays: (defaultOpen: boolean) => ReactNode;
}) {
  const gt = useGT();
  const setting = useSearchableSetting()("external-browser-connect");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = browsers.find((browser) => browser.key === selectedKey) ?? null;
  const labels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  const empty = !loading && browsers.length === 0;

  return (
    <>
      <SettingsRow
        id={setting.id}
        title={gt`Your browsers`}
        description={gt`Each browser you paired, and the environments whose agents can open tabs in it.`}
      >
        {empty ? (
          <p className="pt-1 pb-2 text-xs text-muted-foreground">
            <T>No browser yet. Install the extension below, then pair it.</T>
          </p>
        ) : (
          <ul aria-label={gt`Your browsers`} className="divide-y divide-border/60 pt-1 pb-1">
            {browsers.map((browser) => (
              <BrowserRow
                key={browser.key}
                browser={browser}
                connectedTo={connectedEnvironmentIds(browser).flatMap((id) => labels.get(id) ?? [])}
                canInstall={canInstall}
                onInstall={onInstall}
                onOpen={() => setSelectedKey(browser.key)}
              />
            ))}
          </ul>
        )}
      </SettingsRow>
      {renderOtherWays(empty)}
      <BrowserEnvironmentsDialog
        browser={selected}
        environments={environments}
        launchable={launchable}
        onOpenChange={(open) => {
          if (!open) setSelectedKey(null);
        }}
        onPair={onPair}
        onDisconnect={onDisconnect}
        renderPairingLink={renderPairingLink}
      />
    </>
  );
}

function BrowserRow({
  browser,
  connectedTo,
  canInstall,
  onInstall,
  onOpen,
}: {
  readonly browser: BrowserEntry;
  /** Labels of the environments it is connected to, in page order. Paired elsewhere counts too. */
  readonly connectedTo: ReadonlyArray<string>;
  readonly canInstall: boolean;
  readonly onInstall: (target: ExternalBrowserTarget) => Promise<InstallOutcome>;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const [installOutcome, setInstallOutcome] = useState<InstallOutcome | null>(null);
  const target = browser.source === null ? null : EXTENSION_TARGETS[browser.source.id];
  const first = connectedTo[0];
  const more = connectedTo.length - 1;
  const paired = browser.connections.length > 0;
  const summary =
    first === undefined ? (
      paired ? (
        <OfflineSummary hosts={browser.connections.map((connection) => connection.host)} />
      ) : (
        gt`Not paired yet. Set up pairs it with your environments.`
      )
    ) : more === 0 ? (
      gt`Connected to ${{ environment: first }}`
    ) : (
      gt`Connected to ${{ environment: first }} and ${plural(
        { count: more },
        { one: part`${{ count: more }} more`, other: part`${{ count: more }} more` },
      )}`
    );

  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2">
      <div className="min-w-0 flex-1 basis-40 space-y-0.5">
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
        <p className="text-xs text-muted-foreground">{summary}</p>
      </div>
      <div className="flex items-center gap-2">
        {paired || target === null ? null : (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!canInstall || installOutcome?.status === "installing"}
            onClick={async () => {
              setInstallOutcome({ status: "installing" });
              setInstallOutcome(await onInstall(target));
            }}
          >
            <T>Install extension</T>
          </Button>
        )}
        <Button size="xs" variant="outline" onClick={onOpen}>
          {!paired
            ? gt({ context: "verb, pairs a browser with T3 Code" })`Set up`
            : gt({ context: "verb, opens where a browser is paired" })`Manage`}
        </Button>
      </div>
      {target === null ||
      installOutcome === null ||
      installOutcome.status === "installing" ? null : (
        <div className="min-w-0 basis-full space-y-2 text-xs text-muted-foreground">
          {installOutcome.status === "installed" ? (
            <InstallSteps
              target={target}
              directory={installOutcome.directory}
              inApp={installOutcome.inApp}
            />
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

/** Every manual way to pair, for one environment at a time, so the page does not repeat them per environment. */
function OtherWaysToPair({
  environments,
  defaultOpen = false,
}: {
  readonly environments: ReadonlyArray<PairingEnvironment>;
  readonly defaultOpen?: boolean;
}) {
  const gt = useGT();
  const blockText = usePairingBlockText();
  const [open, setOpen] = useState<boolean | null>(null);
  const [pickedId, setPickedId] = useState<EnvironmentId | null>(null);
  const picked = defaultPairingEnvironment(environments, pickedId);

  return (
    <Collapsible open={open ?? defaultOpen} onOpenChange={setOpen}>
      <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-1.5 rounded-b-xl px-3 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-panel-open:rounded-none sm:px-4">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
        <T>Other ways to pair</T>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4">
          <p className="max-w-2xl text-pretty text-xs text-muted-foreground">
            <T>
              Install the extension, then pair it from its toolbar popup. A paired browser only
              serves agent tabs. Chromium covers Chrome, Edge, Brave and Arc; Firefox covers Zen.
            </T>
          </p>
          {picked === undefined ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {environments.length > 1 ? (
                <Select value={picked.environmentId} onValueChange={(value) => setPickedId(value)}>
                  <SelectTrigger
                    size="sm"
                    className="w-full min-w-0 sm:w-56"
                    aria-label={gt`Environment to pair with`}
                  >
                    <SelectValue>{picked.label}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    {environments.map((environment) => (
                      <SelectItem key={environment.environmentId} value={environment.environmentId}>
                        {environment.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
              <ExternalBrowserInstallMenu
                key={`install:${picked.environmentId}`}
                environmentId={picked.environmentId}
              />
              {picked.blocked === null ? (
                <>
                  <PairBrowserButton environmentId={picked.environmentId} />
                  <PairingLinkButton
                    key={`link:${picked.environmentId}`}
                    environmentId={picked.environmentId}
                  />
                </>
              ) : (
                <p className="min-w-0 basis-full text-xs text-muted-foreground">
                  {blockText(picked.blocked)}
                </p>
              )}
            </div>
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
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
