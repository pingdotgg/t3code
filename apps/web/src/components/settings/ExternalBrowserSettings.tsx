import {
  AuthAccessWriteScope,
  AuthBrowserHostServeScope,
  AuthPreviewOperateScope,
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  type ExternalBrowserHostSummary,
  type ExternalBrowserTarget,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon, DownloadIcon, ExternalLinkIcon, Loader2Icon } from "lucide-react";
import { useState } from "react";

import { buildExternalBrowserPairingUrl } from "~/components/ExternalBrowserBridge";
import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { authEnvironment } from "~/state/auth";
import {
  useEnvironment,
  useEnvironmentHttpBaseUrl,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useExternalBrowserSnapshot } from "~/state/externalBrowser";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";

const LOOPBACK_URL_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

interface DetectedBrowser {
  readonly family: ExternalBrowserTarget | "unknown";
  readonly name: string;
}

const detectCurrentBrowser = (): DetectedBrowser => {
  if (typeof navigator === "undefined") {
    return { family: "unknown", name: "your browser" };
  }
  const ua = navigator.userAgent;
  if (/\bDia\//i.test(ua)) return { family: "chromium", name: "Dia" };
  if (/\bArc\//i.test(ua)) return { family: "chromium", name: "Arc" };
  if (/\bEdg\//i.test(ua)) return { family: "chromium", name: "Edge" };
  if (/\bVivaldi\//i.test(ua)) return { family: "chromium", name: "Vivaldi" };
  if (/\bOPR\//i.test(ua)) return { family: "chromium", name: "Opera" };
  if ((navigator as { brave?: unknown }).brave !== undefined) {
    return { family: "chromium", name: "Brave" };
  }
  if (/\b(?:Chrome|Chromium)\//i.test(ua) && !/\bCriOS\//i.test(ua)) {
    return { family: "chromium", name: "Chrome" };
  }
  if (/\bZen\//i.test(ua)) return { family: "firefox", name: "Zen" };
  if (/\bFirefox\//i.test(ua) && !/\bFxiOS\//i.test(ua)) {
    return { family: "firefox", name: "Firefox" };
  }
  if (/\bSafari\//i.test(ua) && !/\b(?:Chrome|Chromium|CriOS|FxiOS|Edg)\//i.test(ua)) {
    return { family: "safari", name: "Safari" };
  }
  return { family: "unknown", name: "your browser" };
};

const detectCurrentOs = (): "macOS" | "Windows" | "Linux" | null => {
  if (typeof navigator === "undefined") return null;
  const ua = navigator.userAgent;
  if (/Macintosh|Mac OS X/i.test(ua)) return "macOS";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Linux/i.test(ua)) return "Linux";
  return null;
};

const hostBrowserFamily = (browserName: string): ExternalBrowserTarget | "unknown" => {
  const lower = browserName.toLowerCase();
  if (lower.includes("firefox") || lower.includes("zen")) return "firefox";
  if (lower.includes("safari")) return "safari";
  if (
    lower.includes("chrom") ||
    lower.includes("dia") ||
    lower.includes("arc") ||
    lower.includes("brave") ||
    lower.includes("edge") ||
    lower.includes("vivaldi") ||
    lower.includes("opera")
  ) {
    return "chromium";
  }
  return "unknown";
};

const DETECTED_BROWSER = detectCurrentBrowser();
const DETECTED_OS = detectCurrentOs();

type InstallPanelState =
  | {
      readonly kind: "installing";
      readonly browserLabel: string;
    }
  | {
      readonly kind: "installed";
      readonly browserLabel: string;
      readonly installDir: string;
      readonly appPath?: string;
      readonly nextStep: string;
    }
  | {
      readonly kind: "command";
      readonly browserLabel: string;
      readonly command: string;
      readonly hint: string;
      readonly zipUrl: string;
    }
  | {
      readonly kind: "error";
      readonly browserLabel: string;
      readonly message: string;
    };

export function ExternalBrowserSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const scope = useSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = scope.environment?.environmentId ?? null;
  const isPrimaryEnvironment = environmentId !== null && environmentId === primaryEnvironmentId;
  const environment = useEnvironment(environmentId);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const hasAccessWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const hasBrowserHostServe = useEnvironmentScope(environmentId, AuthBrowserHostServeScope);
  const canPair = hasAccessWrite && hasBrowserHostServe;
  const canOperate = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const snapshot = useExternalBrowserSnapshot(environmentId);

  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const installExtension = useAtomCommand(previewEnvironment.externalBrowserInstall, {
    reportFailure: false,
  });
  const controlHost = useAtomCommand(previewEnvironment.externalBrowserControl);
  const resolveApproval = useAtomCommand(previewEnvironment.externalBrowserResolveOriginApproval);
  const revokeClient = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });

  const [busyAction, setBusyAction] = useState<"open" | "copy" | "install" | null>(null);
  const [installPanel, setInstallPanel] = useState<InstallPanelState | null>(null);
  const [pairingLinkFallback, setPairingLinkFallback] = useState<string | null>(null);
  const [confirmRevokeClientId, setConfirmRevokeClientId] = useState<string | null>(null);

  const { copyToClipboard: copyLinkText, isCopied: copiedLink } = useCopyToClipboard<string>({
    onCopy: () => {
      toastManager.add({
        type: "success",
        title: gt`Pairing link copied`,
        description: gt`Paste it in the T3 extension under Pair link.`,
      });
    },
    onError: (_error, link) => {
      setPairingLinkFallback(link);
      toastManager.add({
        type: "info",
        title: gt`Pairing link ready`,
        description: gt`Click Copy below, then paste it in the T3 extension under Pair link.`,
      });
    },
  });

  const { copyToClipboard: copyInstallText, isCopied: copiedInstall } = useCopyToClipboard<string>({
    onCopy: (title) => {
      toastManager.add({
        type: "success",
        title,
      });
    },
  });

  const resolveServerOrigin = (): string => {
    if (
      isPrimaryEnvironment &&
      !isElectron &&
      typeof window !== "undefined" &&
      /^https?:\/\//i.test(window.location.origin) &&
      window.location.origin !== "https://app.t3.codes"
    ) {
      return window.location.origin;
    }
    return httpBaseUrl || (typeof window !== "undefined" ? window.location.origin : "");
  };

  const handleInstallTarget = async (target: ExternalBrowserTarget, browserLabel: string) => {
    const origin = resolveServerOrigin().replace(/\/+$/g, "");
    const isLocalServer = LOOPBACK_URL_RE.test(origin);
    setBusyAction("install");

    if (isLocalServer && environmentId) {
      setInstallPanel({ kind: "installing", browserLabel });
      try {
        const result = await installExtension({
          environmentId,
          input: { target },
        });
        if (result._tag === "Success") {
          setInstallPanel({
            kind: "installed",
            browserLabel,
            installDir: result.value.installDir,
            ...(result.value.appPath ? { appPath: result.value.appPath } : {}),
            nextStep: result.value.nextStep,
          });
          copyInstallText(
            result.value.appPath ?? result.value.installDir,
            gt`Installed ${{ browser: browserLabel }} extension (path copied)`,
          );
        } else {
          const failure = squashAtomCommandFailure(result);
          setInstallPanel({
            kind: "error",
            browserLabel,
            message:
              failure instanceof Error ? failure.message : gt`Could not install the extension.`,
          });
        }
      } catch (error) {
        setInstallPanel({
          kind: "error",
          browserLabel,
          message: error instanceof Error ? error.message : gt`Could not install the extension.`,
        });
      }
      setBusyAction(null);
      return;
    }

    // Remote server: the browser runs on this device, not on the remote server host.
    const configByTarget: Record<
      ExternalBrowserTarget,
      { readonly script: string; readonly zip: string; readonly hint: string }
    > = {
      chromium: {
        script: "/api/preview/external/install.sh",
        zip: "/api/preview/external/extension.zip",
        hint: gt`Run on the device where your browser runs. Extracts to ~/.t3/browser-extension. Load unpacked in chrome://extensions, then click the T3 icon.`,
      },
      firefox: {
        script: "/api/preview/external/install-firefox.sh",
        zip: "/api/preview/external/firefox.zip",
        hint: gt`Run on the device where your browser runs. Extracts to ~/.t3/browser-extension-firefox. Load manifest.json in about:debugging#/runtime/this-firefox.`,
      },
      safari: {
        script: "/api/preview/external/install-safari.sh",
        zip: "/api/preview/external/safari.zip",
        hint: gt`Run on your Mac (requires Xcode). Builds T3 Code for Safari.app, then enable Allow Unsigned Extensions in Safari Develop.`,
      },
    };
    const cfg = configByTarget[target];
    const command = `curl -fsSL ${origin}${cfg.script} | sh`;
    setInstallPanel({
      kind: "command",
      browserLabel,
      command,
      hint: cfg.hint,
      zipUrl: `${origin}${cfg.zip}`,
    });
    copyInstallText(command, gt`Install command copied for ${{ browser: browserLabel }}`);
    setBusyAction(null);
  };

  const mintPairingLink = async (): Promise<string | null> => {
    if (!environmentId || !canPair) return null;
    const result = await createPairingCredential({
      environmentId,
      input: {
        label: gt`T3 Code Browser Extension`,
        scopes: [AuthBrowserHostServeScope],
      },
    });
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Could not create browser pairing link`,
      });
      return null;
    }
    const rawCandidates = [
      isPrimaryEnvironment &&
      !isElectron &&
      typeof window !== "undefined" &&
      /^https?:\/\//i.test(window.location.origin) &&
      window.location.origin !== "https://app.t3.codes"
        ? window.location.origin
        : null,
      httpBaseUrl,
    ].filter((value): value is string => typeof value === "string" && value.length > 0);
    const routes = Array.from(
      new Set(
        rawCandidates.flatMap((value) => {
          try {
            return [new URL(value).origin];
          } catch {
            return [];
          }
        }),
      ),
    );
    const primaryRoute = routes[0] ?? (typeof window !== "undefined" ? window.location.origin : "");
    return buildExternalBrowserPairingUrl({
      baseOrigin: primaryRoute,
      routes: routes.length > 0 ? routes : [primaryRoute],
      token: result.value.credential,
      environmentId,
      label: environment?.label ?? "T3 Code",
      loopbackShared: routes.some((route) => LOOPBACK_URL_RE.test(route)),
    });
  };

  const handleOpenInBrowser = async () => {
    setBusyAction("open");
    try {
      const link = await mintPairingLink();
      if (!link) {
        setBusyAction(null);
        return;
      }
      const localApi = readLocalApi();
      if (localApi?.shell.openExternal) {
        await localApi.shell.openExternal(link);
      } else {
        window.open(link, "_blank", "noopener,noreferrer");
      }
      toastManager.add({
        type: "success",
        title: gt`Opened in your browser`,
        description: gt`Click the T3 icon in your browser toolbar to finish connecting.`,
      });
    } catch {
      // Handled via mintPairingLink toast; always clear busy state below.
    }
    setBusyAction(null);
  };

  const handleCopyLink = async () => {
    setBusyAction("copy");
    setPairingLinkFallback(null);
    try {
      const link = await mintPairingLink();
      if (!link) {
        setBusyAction(null);
        return;
      }
      copyLinkText(link, link);
    } catch {
      // Handled via mintPairingLink toast; always clear busy state below.
    }
    setBusyAction(null);
  };

  const handleRevoke = async (host: ExternalBrowserHostSummary) => {
    if (!environmentId) return;
    if (confirmRevokeClientId !== host.clientId) {
      setConfirmRevokeClientId(host.clientId);
      return;
    }
    setConfirmRevokeClientId(null);
    const result = await revokeClient({
      environmentId,
      input: { sessionId: AuthSessionId.make(host.sessionId) },
    });
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not revoke ${{ label: host.label }}` });
    }
  };

  const hasHosts = snapshot.hosts.length > 0;
  const detectedFamily = DETECTED_BROWSER.family;
  const currentBrowserConnected =
    !isElectron &&
    detectedFamily !== "unknown" &&
    snapshot.hosts.some((host) => {
      if (hostBrowserFamily(host.browserName) !== detectedFamily) return false;
      if (!DETECTED_OS || host.os === "unknown") return true;
      return host.os.toLowerCase() === DETECTED_OS.toLowerCase();
    });

  const allTargets: ReadonlyArray<{
    readonly family: ExternalBrowserTarget;
    readonly label: string;
  }> = [
    { family: "chromium", label: gt`Chrome / Chromium` },
    { family: "firefox", label: gt`Firefox / Zen` },
    ...(DETECTED_OS === "macOS" ? [{ family: "safari" as const, label: gt`Safari` }] : []),
  ];

  const installTargets = currentBrowserConnected
    ? allTargets.filter((entry) => entry.family !== detectedFamily)
    : allTargets;
  const directInstallTarget =
    !isElectron && !currentBrowserConnected && detectedFamily !== "unknown"
      ? (installTargets.find((entry) => entry.family === detectedFamily) ?? null)
      : null;
  const menuInstallTargets =
    directInstallTarget !== null
      ? installTargets.filter((entry) => entry.family !== directInstallTarget.family)
      : installTargets;

  const formatHostDescription = (host: ExternalBrowserHostSummary): string => {
    const status =
      host.tabs.length === 1
        ? gt`1 active agent tab`
        : host.tabs.length > 1
          ? gt`${{ count: host.tabs.length }} active agent tabs`
          : host.paused
            ? gt`Paused`
            : gt`Connected`;
    const labelIncludesBrowser = host.label.toLowerCase().includes(host.browserName.toLowerCase());
    if (labelIncludesBrowser) {
      return status;
    }
    return gt`${{ browserName: host.browserName }} on ${{ os: host.os }} · ${{ status }}`;
  };

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["preferExternalBrowser"]}
        {...searchableSetting("prefer-external-browser")}
        description={gt`Open new agent tabs in your connected browser by default.`}
        resetAction={
          settings.preferExternalBrowser !== DEFAULT_SERVER_SETTINGS.preferExternalBrowser ? (
            <SettingResetButton
              ariaLabel={gt`Reset prefer external browser to default`}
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
            aria-label={gt`Prefer external browser`}
            checked={settings.preferExternalBrowser}
            onCheckedChange={(checked) =>
              updateSettings({ preferExternalBrowser: Boolean(checked) })
            }
          />
        }
      />

      <SettingsRow
        id="external-browser"
        title={gt`External browsers`}
        description={
          currentBrowserConnected
            ? gt`Your own tabs stay private. Connect another browser anytime.`
            : gt`Install the extension to let agents use dedicated tabs in your browser.`
        }
        control={
          <div className="flex flex-wrap items-center gap-2">
            {directInstallTarget !== null ? (
              <Button
                size="sm"
                variant={hasHosts ? "outline" : "default"}
                disabled={!canPair || busyAction !== null}
                onClick={() =>
                  void handleInstallTarget(directInstallTarget.family, DETECTED_BROWSER.name)
                }
              >
                {busyAction === "install" ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <DownloadIcon className="size-3.5" />
                )}
                {busyAction === "install"
                  ? gt`Installing…`
                  : gt`Install for ${{ browser: DETECTED_BROWSER.name }}`}
              </Button>
            ) : null}

            {menuInstallTargets.length > 0 ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="sm"
                      variant={hasHosts || directInstallTarget !== null ? "outline" : "default"}
                      disabled={!canPair || busyAction !== null}
                    />
                  }
                >
                  {busyAction === "install" && directInstallTarget === null ? (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  ) : (
                    <DownloadIcon className="size-3.5" />
                  )}
                  {directInstallTarget !== null
                    ? gt`Other browsers`
                    : busyAction === "install"
                      ? gt`Installing…`
                      : gt`Install extension`}
                </MenuTrigger>
                <MenuPopup align="end">
                  {menuInstallTargets.map((entry) => (
                    <MenuItem
                      key={entry.family}
                      onClick={() => void handleInstallTarget(entry.family, entry.label)}
                    >
                      {entry.label}
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}

            {isElectron ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canPair || busyAction !== null}
                onClick={() => void handleOpenInBrowser()}
              >
                <ExternalLinkIcon className="size-3.5" />
                {busyAction === "open" ? gt`Opening…` : gt`Connect browser`}
              </Button>
            ) : null}

            <Button
              size="sm"
              variant="outline"
              disabled={!canPair || busyAction !== null}
              onClick={() => void handleCopyLink()}
            >
              {copiedLink ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copiedLink ? gt`Copied` : gt`Copy pairing link`}
            </Button>
          </div>
        }
      >
        {installPanel ? (
          <div className="mt-2 mb-2 space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                {installPanel.kind === "installing" ? (
                  <>
                    <Loader2Icon className="size-3.5 animate-spin text-muted-foreground" />
                    {gt`Installing ${{ browser: installPanel.browserLabel }} extension…`}
                  </>
                ) : installPanel.kind === "installed" ? (
                  <>
                    <CheckIcon className="size-3.5 text-success" />
                    {gt`Installed ${{ browser: installPanel.browserLabel }} extension`}
                  </>
                ) : installPanel.kind === "error" ? (
                  gt`Could not install ${{ browser: installPanel.browserLabel }} extension`
                ) : (
                  gt`Install ${{ browser: installPanel.browserLabel }} extension`
                )}
              </span>
              <div className="flex items-center gap-1.5">
                {installPanel.kind === "installed" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      copyInstallText(
                        installPanel.appPath ?? installPanel.installDir,
                        gt`Path copied`,
                      )
                    }
                  >
                    {copiedInstall ? (
                      <CheckIcon className="size-3" />
                    ) : (
                      <CopyIcon className="size-3" />
                    )}
                    {copiedInstall ? gt`Copied` : gt`Copy path`}
                  </Button>
                ) : null}
                {installPanel.kind === "command" ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        window.open(installPanel.zipUrl, "_blank", "noopener,noreferrer");
                      }}
                    >
                      <DownloadIcon className="size-3" />
                      {gt`Download .zip`}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        copyInstallText(
                          installPanel.command,
                          gt`Command copied for ${{ browser: installPanel.browserLabel }}`,
                        )
                      }
                    >
                      {copiedInstall ? (
                        <CheckIcon className="size-3" />
                      ) : (
                        <CopyIcon className="size-3" />
                      )}
                      {copiedInstall ? gt`Copied` : gt`Copy command`}
                    </Button>
                  </>
                ) : null}
                {installPanel.kind !== "installing" ? (
                  <Button size="xs" variant="ghost" onClick={() => setInstallPanel(null)}>
                    {gt`Dismiss`}
                  </Button>
                ) : null}
              </div>
            </div>
            {installPanel.kind === "installed" ? (
              <>
                <pre className="overflow-x-auto rounded-md border border-border/80 bg-background px-2.5 py-2 font-mono text-xs text-foreground select-all">
                  {installPanel.appPath ?? installPanel.installDir}
                </pre>
                <p className="text-muted-foreground">{installPanel.nextStep}</p>
              </>
            ) : installPanel.kind === "command" ? (
              <>
                <pre className="overflow-x-auto rounded-md border border-border/80 bg-background px-2.5 py-2 font-mono text-xs text-foreground select-all">
                  {installPanel.command}
                </pre>
                <p className="text-muted-foreground">{installPanel.hint}</p>
              </>
            ) : installPanel.kind === "error" ? (
              <p className="text-destructive">{installPanel.message}</p>
            ) : null}
          </div>
        ) : null}

        {pairingLinkFallback ? (
          <div className="mt-2 mb-2 space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {gt`Paste in the T3 extension under Pair link`}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => copyLinkText(pairingLinkFallback, pairingLinkFallback)}
                >
                  {copiedLink ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                  {copiedLink ? gt`Copied` : gt`Copy`}
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setPairingLinkFallback(null)}>
                  {gt`Dismiss`}
                </Button>
              </div>
            </div>
            <pre className="overflow-x-auto rounded-md border border-border/80 bg-background px-2.5 py-2 font-mono text-xs text-foreground select-all">
              {pairingLinkFallback}
            </pre>
          </div>
        ) : null}
      </SettingsRow>

      {snapshot.hosts.map((host) => (
        <SettingsRow
          key={host.clientId}
          title={
            <span className="flex items-center gap-2">
              <span
                className={cn(
                  "inline-block size-2 shrink-0 rounded-full",
                  host.paused ? "bg-muted-foreground" : "bg-success",
                )}
              />
              <span className="truncate">{host.label}</span>
              {host.incognito ? <Badge variant="outline">{gt`Incognito`}</Badge> : null}
              {host.paused ? <Badge variant="secondary">{gt`Paused`}</Badge> : null}
            </span>
          }
          description={formatHostDescription(host)}
          control={
            environmentId ? (
              <div className="flex items-center gap-1.5">
                {canOperate && host.tabs.length > 0 ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void controlHost({
                          environmentId,
                          input: { clientId: host.clientId, action: "show-window" },
                        })
                      }
                    >
                      {gt`Show`}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void controlHost({
                          environmentId,
                          input: {
                            clientId: host.clientId,
                            action: host.paused ? "resume" : "take-control",
                          },
                        })
                      }
                    >
                      {host.paused ? gt`Hand back` : gt`Take control`}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void controlHost({
                          environmentId,
                          input: { clientId: host.clientId, action: "stop" },
                        })
                      }
                    >
                      {gt`Stop`}
                    </Button>
                  </>
                ) : null}
                {hasAccessWrite ? (
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    onClick={() => void handleRevoke(host)}
                    onBlur={() => setConfirmRevokeClientId(null)}
                  >
                    {confirmRevokeClientId === host.clientId ? gt`Confirm revoke` : gt`Revoke`}
                  </Button>
                ) : null}
              </div>
            ) : null
          }
        >
          {host.pendingApprovals.length > 0 && canOperate && environmentId ? (
            <div className="space-y-1.5 pb-2">
              {host.pendingApprovals.map((approval) => (
                <div
                  key={approval.approvalId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-foreground">
                      {gt`Allow access to ${{ origin: approval.origin }}?`}
                    </div>
                    <div className="truncate text-2xs text-muted-foreground">{approval.url}</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {(["allow-thread", "allow-always", "deny"] as const).map((decision) => (
                      <Button
                        key={decision}
                        size="xs"
                        variant={
                          decision === "allow-thread"
                            ? "default"
                            : decision === "deny"
                              ? "destructive-outline"
                              : "outline"
                        }
                        onClick={() =>
                          void resolveApproval({
                            environmentId,
                            input: {
                              clientId: host.clientId,
                              approvalId: approval.approvalId,
                              decision,
                            },
                          })
                        }
                      >
                        {decision === "allow-thread"
                          ? gt`Allow`
                          : decision === "deny"
                            ? gt`Deny`
                            : gt`Always`}
                      </Button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </SettingsRow>
      ))}
    </>
  );
}
