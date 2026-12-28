import { linuxMigrationConfirmation } from "@t3tools/client-runtime/contract-labels";
import { requestConfirmDialog } from "~/confirmDialog";
import { LinuxMigrationButton } from "../ServerUpdateAction";
import { useAtomValue } from "@effect/atom-react";
import {
  connectedPairingEndpoints,
  resolveDirectPairingUrl,
  selectPairingEndpoint,
} from "@t3tools/client-runtime/environment-access";
import {
  buildMobileMigrationQrPayload,
  type MobileMigrationBundleEntry,
} from "@t3tools/client-runtime/mobile-pairing";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { HostStorageSummary } from "@t3tools/client-runtime/host-storage";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isUnknownRequestTag } from "@t3tools/client-runtime/state/server";
import { AuthAccessWriteScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MigrationTrack } from "@t3tools/contracts/migration";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import {
  AKCODE_ARCH_INSTALL_COMMAND,
  AKCODE_RELEASES_LATEST_URL,
  isAkCodeServer,
} from "@t3tools/shared/cliRelease";
import { useGT, useMessages } from "gt-react";
import {
  ArrowLeftRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FolderInputIcon,
  HardDriveIcon,
  MonitorIcon,
  QrCodeIcon,
  RotateCcwIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { authEnvironment } from "../../state/auth";
import { desktopNetworkAccessStateAtom } from "../../state/desktopNetworkAccess";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { RenewPeerLink } from "./LinkedEnvironmentsSettings";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

interface GeneratedPairing {
  readonly url: string;
  readonly code: string;
  readonly label: string;
  readonly endpoint: string | null;
  readonly qrShareable: boolean;
}

interface GeneratedBundlePairing {
  readonly payload: string;
  readonly entries: ReadonlyArray<MobileMigrationBundleEntry>;
  readonly skippedLabels: ReadonlyArray<string>;
}

const EMPTY_ADVERTISED_ENDPOINTS: ReadonlyArray<AdvertisedEndpoint> = [];

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return (
      host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

function resolveDirectMobileEndpoint(
  env: EnvironmentPresentation,
  desktopEndpoints: ReadonlyArray<AdvertisedEndpoint>,
  resolve: ReturnType<typeof useMessages>,
): string | null {
  const isLocalDesktop = isDesktopLocalConnectionTarget(env.entry.target);
  const localCandidates = isLocalDesktop
    ? desktopEndpoints.filter(
        (endpoint) => endpoint.status !== "unavailable" && endpoint.reachability !== "loopback",
      )
    : [];
  const connectedCandidates = connectedPairingEndpoints(
    {
      entry: env.entry,
      directEndpoints: env.serverConfig?.directEndpoints,
      prepared: null,
      connectHttpBaseUrl: undefined,
    },
    resolve,
  ).filter((endpoint) => endpoint.status !== "unavailable" && endpoint.reachability !== "loopback");
  const picked = selectPairingEndpoint([...localCandidates, ...connectedCandidates]);
  if (picked) return picked.httpBaseUrl;
  if (env.displayUrl && !isLoopbackUrl(env.displayUrl)) {
    return env.displayUrl;
  }
  return null;
}

export function AkCodeMigrationSection({
  environmentId,
  disks,
}: {
  readonly environmentId: EnvironmentId;
  readonly disks: HostStorageSummary["disks"];
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { environments } = useEnvironments();
  const connectedEnvs = environments.filter((env) => env.connection.phase === "connected");
  const primaryHost = connectedEnvs.find((env) => env.environmentId === environmentId);
  const needsLinuxInstall =
    primaryHost?.serverConfig?.environment.platform?.os === "linux" &&
    !isAkCodeServer(primaryHost.serverConfig.environment);
  const akCodeHostCount = connectedEnvs.filter((env) =>
    isAkCodeServer(env.serverConfig?.environment),
  ).length;
  const upstreamHostCount = connectedEnvs.length - akCodeHostCount;
  const { copyToClipboard: copyArchInstaller } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Install command copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy install command` }),
  });
  const statusQuery = useEnvironmentQuery(
    serverEnvironment.migrationStatus({ environmentId, input: {} }),
  );
  const canMaintain = useAtomValue(serverEnvironment.migrateTrack.permissionAtom(environmentId));
  const migrateTrack = useAtomCommand(serverEnvironment.migrateTrack, { reportFailure: false });
  const moveDataDir = useAtomCommand(serverEnvironment.moveDataDirectory, {
    reportFailure: false,
  });
  const installLauncher = useAtomCommand(serverEnvironment.installLinuxDesktopLauncher, {
    reportFailure: false,
  });
  const installHeadless = useAtomCommand(serverEnvironment.installHeadlessRuntime, {
    reportFailure: false,
  });
  const configureShellProgress = useAtomCommand(serverEnvironment.configureShellProgress, {
    reportFailure: false,
  });

  const [wizardOpen, setWizardOpen] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [moving, setMoving] = useState(false);
  const [launcherBusy, setLauncherBusy] = useState(false);
  const [launcherAppImageInput, setLauncherAppImageInput] = useState("");
  const [headlessBusy, setHeadlessBusy] = useState(false);
  const [shellBusy, setShellBusy] = useState(false);
  const [wantMoveDataDir, setWantMoveDataDir] = useState(false);
  const [targetDir, setTargetDir] = useState("");
  const [moveMessage, setMoveMessage] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);

  const status = statusQuery.data;
  const isAkCode = status?.activeTrack === "akcode";

  const handleTrackSwitch = async (track: MigrationTrack) => {
    setMigrating(true);
    const result = await migrateTrack({ environmentId, input: { track } });
    setMigrating(false);
    if (result._tag === "Success") {
      statusQuery.refresh();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: track === "akcode" ? gt`Migrated to AK Code` : gt`Migrated back to T3 Code`,
          description:
            track === "akcode"
              ? gt`Shared data at ${result.value.baseDir} is ready for AK Code.`
              : gt`Restored official T3 Code settings while keeping your shared data.`,
        }),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Migration failed`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`Could not update migration settings.`,
        }),
      );
    }
  };

  const handleMoveDataDir = async (resetToDefault = false) => {
    setMoving(true);
    setMoveError(null);
    setMoveMessage(null);
    const result = await moveDataDir({
      environmentId,
      input: resetToDefault
        ? { resetToDefault: true }
        : { targetBaseDir: targetDir.trim(), copyExisting: true },
    });
    setMoving(false);
    if (result._tag === "Success") {
      statusQuery.refresh();
      const val = result.value;
      const summary = resetToDefault
        ? gt`Reset data directory to ${val.destinationBaseDir}. Restart the app or service to apply.`
        : val.usedExistingData
          ? gt`Saved existing data directory ${val.destinationBaseDir}. Restart the app or service to switch.`
          : gt`Saved ${val.destinationBaseDir} (${String(val.copiedEntries)} items copied). Restart the app or service to switch.`;
      setMoveMessage(summary);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: resetToDefault ? gt`Data directory reset` : gt`Data directory saved`,
          description: summary,
        }),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Could not move the data directory.`;
      setMoveError(message);
    }
  };

  const handleLinuxLauncher = async (action: "install" | "uninstall") => {
    setLauncherBusy(true);
    const trimmedPath = launcherAppImageInput.trim();
    const result = await installLauncher({
      environmentId,
      input: {
        action,
        ...(action === "install" && trimmedPath.length > 0 ? { appImagePath: trimmedPath } : {}),
      },
    });
    setLauncherBusy(false);
    if (result._tag === "Success") {
      statusQuery.refresh();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title:
            action === "install"
              ? gt`Added AK Code to GNOME / Linux applications`
              : gt`Removed AK Code desktop launcher`,
          description: result.value.desktopEntryPath,
        }),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Desktop launcher update failed`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`Could not update Linux desktop launcher.`,
        }),
      );
    }
  };

  const handleInstallHeadless = async (restartService: boolean) => {
    setHeadlessBusy(true);
    const result = await installHeadless({
      environmentId,
      input: { restartService },
    });
    setHeadlessBusy(false);
    if (result._tag === "Success") {
      statusQuery.refresh();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Installed headless akcode CLI (${result.value.version})`,
          description: result.value.serviceRestarted
            ? gt`Installed at ${result.value.akcodeBinPath} and restarted akcode.service.`
            : gt`Installed at ${result.value.akcodeBinPath}.`,
        }),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Headless runtime install failed`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`Could not install the headless akcode runtime.`,
        }),
      );
    }
  };

  const handleShellProgress = async (action: "install" | "uninstall") => {
    setShellBusy(true);
    const result = await configureShellProgress({ environmentId, input: { action } });
    setShellBusy(false);
    if (result._tag === "Success") {
      statusQuery.refresh();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title:
            action === "install"
              ? gt`Enabled shell progress profile hook`
              : gt`Removed shell progress profile hook`,
          description:
            result.value.updatedFiles.length > 0
              ? result.value.updatedFiles.join(", ")
              : gt`Shell profiles are already up to date.`,
        }),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Shell profile update failed`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`Could not update shell profile.`,
        }),
      );
    }
  };

  const suggestedDrives = disks.filter((d) => !d.isT3Storage && d.mount !== "/");

  return (
    <>
      <SettingsSection
        {...setting("akcode-migration")}
        headerAction={
          status ? (
            <Badge variant={isAkCode ? "default" : "secondary"}>
              {isAkCode ? gt`AK Code` : gt`T3 Code`}
            </Badge>
          ) : null
        }
      >
        <div className="space-y-4 px-3 py-3 sm:px-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-medium text-foreground">
                {isAkCode
                  ? gt`This device is migrated to AK Code`
                  : gt`Move from T3 Code to AK Code`}
              </p>
              <p className="text-xs text-muted-foreground">
                {gt`AK Code uses your existing T3 Code profile and history. Check saved devices and renew agent access after switching.`}
              </p>
              {status ? (
                <p className="font-mono text-xs text-muted-foreground" dir="ltr">
                  {gt`Active data folder: ${{ path: status.baseDir }}`}
                  {status.pointerBaseDir && status.pointerBaseDir !== status.baseDir
                    ? ` · ${gt`Pending after restart: ${{ path: status.pointerBaseDir }}`}`
                    : ""}
                </p>
              ) : null}
              {connectedEnvs.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {upstreamHostCount > 0
                    ? gt`Connected fleet: ${String(akCodeHostCount)} on AK Code · ${String(upstreamHostCount)} on upstream T3 Code`
                    : gt`Connected fleet: all ${String(akCodeHostCount)} host(s) running AK Code`}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="default" size="sm" onClick={() => setWizardOpen(true)}>
                <ArrowLeftRightIcon />
                {gt`Manage migration & connections`}
              </Button>
              {needsLinuxInstall ? (
                <LinuxMigrationButton
                  environmentId={environmentId}
                  serverLabel={primaryHost.label}
                  size="sm"
                />
              ) : status ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!canMaintain || migrating}
                  onClick={() => void handleTrackSwitch(isAkCode ? "t3code" : "akcode")}
                >
                  {migrating ? <Spinner /> : <ArrowLeftRightIcon />}
                  {isAkCode ? gt`Migrate back to T3 Code` : gt`Migrate to AK Code`}
                </Button>
              ) : null}
            </div>
          </div>

          <div className="space-y-2 border-t border-border/60 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex cursor-pointer items-start gap-2.5">
                <Checkbox
                  className="mt-0.5"
                  checked={wantMoveDataDir}
                  disabled={!canMaintain || moving}
                  onCheckedChange={(checked) => {
                    const next = Boolean(checked);
                    setWantMoveDataDir(next);
                    if (!next) {
                      setTargetDir("");
                      setMoveError(null);
                    }
                  }}
                />
                <span className="space-y-0.5">
                  <span className="block text-sm font-medium text-foreground">
                    {gt`Move shared data directory to another drive or folder`}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {gt`Off by default so your existing ~/.t3 data stays in place. Tick to pick a new path (created automatically if missing).`}
                  </span>
                </span>
              </label>
              {status?.pointerBaseDir ? (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={!canMaintain || moving}
                  onClick={() => void handleMoveDataDir(true)}
                >
                  <RotateCcwIcon />
                  {gt`Reset to default (~/.t3)`}
                </Button>
              ) : null}
            </div>

            {wantMoveDataDir ? (
              <>
                <div className="flex flex-col gap-2 pl-6 sm:flex-row sm:items-center">
                  <Input
                    size="sm"
                    dir="ltr"
                    className="flex-1"
                    value={targetDir}
                    onChange={(e) => setTargetDir(e.target.value)}
                    placeholder={
                      suggestedDrives[0]
                        ? `${suggestedDrives[0].mount.replace(/\/$/, "")}/akcode-data`
                        : "/mnt/data/akcode"
                    }
                    disabled={!canMaintain || moving}
                    aria-label={gt`Destination data directory`}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!canMaintain || moving || targetDir.trim().length === 0}
                    onClick={() => void handleMoveDataDir(false)}
                  >
                    {moving ? <Spinner /> : <FolderInputIcon />}
                    {gt`Move & save`}
                  </Button>
                </div>

                {suggestedDrives.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 pl-6">
                    <span className="text-xs text-muted-foreground">{gt`Detected drives:`}</span>
                    {suggestedDrives.map((disk) => {
                      const candidate = `${disk.mount.replace(/\/$/, "")}/akcode-data`;
                      return (
                        <Button
                          key={disk.mount}
                          variant="ghost"
                          size="xs"
                          onClick={() => setTargetDir(candidate)}
                        >
                          <HardDriveIcon className="size-3" />
                          <span dir="ltr">{candidate}</span>
                        </Button>
                      );
                    })}
                  </div>
                ) : null}
              </>
            ) : null}

            {moveMessage ? (
              <p role="status" className="text-xs text-foreground">
                {moveMessage}
              </p>
            ) : null}
            {moveError ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {moveError}
              </p>
            ) : null}
          </div>

          {status?.platform === "linux" ? (
            <div className="space-y-3 border-t border-border/60 pt-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-sm font-medium text-foreground">
                    {gt`Linux Desktop (AppImage & GNOME) + Headless CLI`}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {gt`Install the AppImage into ~/.local/share/akcode with a GNOME Applications launcher, or install the standalone headless akcode CLI & systemd user service.`}
                  </p>
                  {status.isArchLinux ? (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <code
                        className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-foreground"
                        dir="ltr"
                      >
                        {AKCODE_ARCH_INSTALL_COMMAND}
                      </code>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => copyArchInstaller(AKCODE_ARCH_INSTALL_COMMAND)}
                      >
                        <CopyIcon />
                        {gt`Copy`}
                      </Button>
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant={status.desktopLauncherInstalled ? "outline" : "default"}
                    size="xs"
                    disabled={!canMaintain || launcherBusy}
                    onClick={() =>
                      void handleLinuxLauncher(
                        status.desktopLauncherInstalled ? "uninstall" : "install",
                      )
                    }
                  >
                    {launcherBusy ? <Spinner /> : <MonitorIcon />}
                    {status.desktopLauncherInstalled
                      ? gt`Remove GNOME launcher`
                      : gt`Add to GNOME launcher`}
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={!canMaintain || headlessBusy}
                    onClick={() => void handleInstallHeadless(true)}
                  >
                    {headlessBusy ? <Spinner /> : <DownloadIcon />}
                    {status.headlessRuntimeInstalled
                      ? gt`Update headless akcode`
                      : gt`Install headless akcode`}
                  </Button>
                </div>
              </div>

              {!status.desktopLauncherInstalled && !status.appImagePath ? (
                <Input
                  size="sm"
                  dir="ltr"
                  value={launcherAppImageInput}
                  onChange={(e) => setLauncherAppImageInput(e.target.value)}
                  placeholder="/path/to/AK-Code-1.0.0-x86_64.AppImage"
                  disabled={!canMaintain || launcherBusy}
                  aria-label={gt`AppImage file path`}
                />
              ) : null}
            </div>
          ) : null}

          {status && status.platform !== "win32" ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-medium text-foreground">
                  {gt`Shell progress & ETA profile hook`}
                </p>
                <p className="text-xs text-muted-foreground">
                  {gt`Commands inside AK Code already get progress env vars automatically. Enable this to also add AKCODE_PROGRESS=1 and ~/.local/bin to ~/.bashrc, ~/.zshrc, and fish for external terminals.`}
                </p>
              </div>
              <Button
                variant="outline"
                size="xs"
                disabled={!canMaintain || shellBusy}
                onClick={() =>
                  void handleShellProgress(status.shellProgressInstalled ? "uninstall" : "install")
                }
              >
                {shellBusy ? <Spinner /> : <TerminalIcon />}
                {status.shellProgressInstalled
                  ? gt`Remove shell hook`
                  : gt`Install in ~/.bashrc & zsh`}
              </Button>
            </div>
          ) : null}
        </div>
      </SettingsSection>

      {wizardOpen ? (
        <AkCodeMigrationWizardDialog
          open={wizardOpen}
          onOpenChange={setWizardOpen}
          primaryEnvironmentId={environmentId}
          disks={disks}
        />
      ) : null}
    </>
  );
}

function AkCodeMigrationWizardDialog({
  open,
  onOpenChange,
  primaryEnvironmentId,
  disks,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly primaryEnvironmentId: EnvironmentId;
  readonly disks: HostStorageSummary["disks"];
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const connectedEnvs = environments.filter((env) => env.connection.phase === "connected");
  const installAndMigrate = useAtomCommand(serverEnvironment.installAndMigrate, {
    reportFailure: false,
  });
  const akCodeEnvs = connectedEnvs.filter((env) => isAkCodeServer(env.serverConfig?.environment));
  const linuxHosts = connectedEnvs.filter(
    (env) =>
      env.serverConfig?.environment.platform?.os === "linux" &&
      !isAkCodeServer(env.serverConfig.environment),
  );
  const saved = environments.filter((env) => env.entry.target._tag !== "PrimaryConnectionTarget");
  const remote = saved.filter((env) => !isDesktopLocalConnectionTarget(env.entry.target));
  const [route, setRoute] = useState<EnvironmentPresentation | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [step, setStep] = useState<1 | 2 | 3>(1);

  const migrateTrack = useAtomCommand(serverEnvironment.migrateTrack, { reportFailure: false });
  const moveDataDir = useAtomCommand(serverEnvironment.moveDataDirectory, {
    reportFailure: false,
  });
  const installHeadless = useAtomCommand(serverEnvironment.installHeadlessRuntime, {
    reportFailure: false,
  });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });

  const primaryEnv = connectedEnvs.find((e) => e.environmentId === primaryEnvironmentId);
  const links = useEnvironmentQuery(
    primaryEnv && offersLinkedEnvironments(primaryEnv.serverConfig)
      ? peerLinkEnvironment.list({ environmentId: primaryEnvironmentId, input: {} })
      : null,
    m,
  );
  const attention = links.data?.links.filter((link) => link.status !== "reachable") ?? [];
  const [cloneFolder, setCloneFolder] = useState(
    primaryEnv?.serverConfig?.settings.defaultCloneDirectory ?? "",
  );
  const [wantMoveDataDir, setWantMoveDataDir] = useState(false);
  const [targetDataDir, setTargetDataDir] = useState("");
  const [savingStep1, setSavingStep1] = useState(false);
  const [step1Status, setStep1Status] = useState<string | null>(null);

  const [deviceTrackState, setDeviceTrackState] = useState<
    Record<string, "idle" | "busy" | "akcode" | "t3code" | "upstream" | "error">
  >({});
  const forwardHosts = [
    ...linuxHosts,
    ...akCodeEnvs.filter((env) => deviceTrackState[env.environmentId] === "t3code"),
  ].filter((env) => deviceTrackState[env.environmentId] !== "akcode");
  const [deviceErrors, setDeviceErrors] = useState<Record<string, string>>({});
  const [headlessInstallState, setHeadlessInstallState] = useState<
    Record<string, "idle" | "busy" | "done" | "error">
  >({});
  const [batchBusy, setBatchBusy] = useState(false);

  const { copyToClipboard: copyInstallCommand } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Install command copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy install command` }),
  });

  const desktopNetworkAccess = useEnvironmentQuery(
    typeof window !== "undefined" && window.desktopBridge ? desktopNetworkAccessStateAtom : null,
    m,
  );
  const desktopAdvertisedEndpoints =
    desktopNetworkAccess.data?.advertisedEndpoints ?? EMPTY_ADVERTISED_ENDPOINTS;

  const [pairingsByEnv, setPairingsByEnv] = useState<Record<string, GeneratedPairing | "loading">>(
    {},
  );
  const [bundlePairing, setBundlePairing] = useState<GeneratedBundlePairing | "loading" | null>(
    null,
  );
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Pairing link copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy pairing link` }),
  });

  const handleSaveStep1 = async () => {
    setSavingStep1(true);
    setStep1Status(null);
    const notes: Array<string> = [];
    if (cloneFolder.trim() !== (primaryEnv?.serverConfig?.settings.defaultCloneDirectory ?? "")) {
      const res = await updateSettings({
        environmentId: primaryEnvironmentId,
        input: { defaultCloneDirectory: cloneFolder.trim() },
      });
      if (res._tag === "Success") {
        notes.push(gt`Saved default Git clone folder.`);
      }
    }
    if (wantMoveDataDir && targetDataDir.trim().length > 0) {
      const res = await moveDataDir({
        environmentId: primaryEnvironmentId,
        input: { targetBaseDir: targetDataDir.trim(), copyExisting: true },
      });
      if (res._tag === "Success") {
        notes.push(
          gt`Saved data directory ${res.value.destinationBaseDir} (${String(res.value.copiedEntries)} items copied).`,
        );
      } else if (!isAtomCommandInterrupted(res)) {
        const err = squashAtomCommandFailure(res);
        notes.push(err instanceof Error ? err.message : gt`Could not move data directory.`);
      }
    }
    setSavingStep1(false);
    setStep1Status(notes.join(" ") || gt`No changes needed. Ready for the next step.`);
  };

  const migrateOneDevice = async (envId: EnvironmentId, track: MigrationTrack) => {
    setDeviceTrackState((prev) => ({ ...prev, [envId]: "busy" }));
    setDeviceErrors((prev) => {
      const next = { ...prev };
      delete next[envId];
      return next;
    });
    const switchHost =
      track === "akcode" && linuxHosts.some((env) => env.environmentId === envId)
        ? installAndMigrate
        : migrateTrack;
    const res = await switchHost({ environmentId: envId, input: { track } });
    if (res._tag === "Success") {
      setDeviceTrackState((prev) => ({ ...prev, [envId]: res.value.activeTrack }));
      return "ok" as const;
    }
    if (!isAtomCommandInterrupted(res) && isUnknownRequestTag(res.cause)) {
      setDeviceTrackState((prev) => ({ ...prev, [envId]: "upstream" }));
      setDeviceErrors((prev) => ({
        ...prev,
        [envId]: gt`This host is running upstream T3 Code without AK Code migration RPCs. Install AK Code on it once first.`,
      }));
      return "upstream" as const;
    }
    const err = !isAtomCommandInterrupted(res) ? squashAtomCommandFailure(res) : null;
    const message =
      err instanceof Error
        ? (thrownErrorMessage(err, m) ?? err.message)
        : gt`Could not switch migration track on this host.`;
    setDeviceTrackState((prev) => ({ ...prev, [envId]: "error" }));
    setDeviceErrors((prev) => ({ ...prev, [envId]: message }));
    return "error" as const;
  };

  const installHeadlessOnDevice = async (envId: EnvironmentId, label: string) => {
    setHeadlessInstallState((prev) => ({ ...prev, [envId]: "busy" }));
    const res = await installHeadless({
      environmentId: envId,
      input: { restartService: true },
    });
    if (res._tag === "Success") {
      setHeadlessInstallState((prev) => ({ ...prev, [envId]: "done" }));
      setDeviceTrackState((prev) => ({ ...prev, [envId]: "akcode" }));
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Installed akcode ${res.value.version} on ${label}`,
          description: res.value.akcodeBinPath,
        }),
      );
      return;
    }
    setHeadlessInstallState((prev) => ({ ...prev, [envId]: "error" }));
    if (!isAtomCommandInterrupted(res)) {
      const err = squashAtomCommandFailure(res);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Headless install failed on ${label}`,
          description:
            err instanceof Error
              ? (thrownErrorMessage(err, m) ?? err.message)
              : gt`Could not install headless akcode runtime.`,
        }),
      );
    }
  };

  const migrateAllDevices = async (track: MigrationTrack) => {
    const targets = track === "akcode" ? forwardHosts : akCodeEnvs;
    if (targets.length === 0 || batchBusy) return;
    if (
      track === "akcode" &&
      linuxHosts.length &&
      !(await requestConfirmDialog(
        linuxMigrationConfirmation(linuxHosts.map((env) => env.label).join(", "), m),
      ))
    )
      return;
    setBatchBusy(true);
    let okCount = 0;
    const runMigration = async () => {
      for (const env of targets) {
        const outcome = await migrateOneDevice(env.environmentId, track);
        if (outcome === "ok") okCount += 1;
      }
    };
    await runMigration().finally(() => {
      setBatchBusy(false);
    });
    toastManager.add(
      stackedThreadToast({
        type: okCount === targets.length ? "success" : "warning",
        title: track === "akcode" ? gt`Migrate to AK Code` : gt`Migrate back to T3 Code`,
        description: `${okCount} / ${targets.length}`,
      }),
    );
  };

  const generatePairingQr = async (env: EnvironmentPresentation) => {
    const { environmentId: envId, label } = env;
    if (!readEnvironmentScope(envId, AuthAccessWriteScope)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Missing access permission`,
          description: gt`This session cannot mint pairing QR codes for ${label}.`,
        }),
      );
      return;
    }
    setPairingsByEnv((prev) => ({ ...prev, [envId]: "loading" }));
    const res = await createPairingCredential({
      environmentId: envId,
      input: {
        label: gt`AK Code Mobile (${label})`,
        scopes: [...AuthStandardClientScopes],
      },
    });
    if (res._tag !== "Success") {
      setPairingsByEnv((prev) => {
        const next = { ...prev };
        delete next[envId];
        return next;
      });
      if (!isAtomCommandInterrupted(res)) {
        const err = squashAtomCommandFailure(res);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not generate QR code`,
            description:
              err instanceof Error
                ? (thrownErrorMessage(err, m) ?? err.message)
                : gt`Pairing request failed.`,
          }),
        );
      }
      return;
    }

    const credential = res.value.credential;
    const directEndpoint = resolveDirectMobileEndpoint(env, desktopAdvertisedEndpoints, m);
    const endpoint = directEndpoint ?? env.displayUrl ?? null;
    const url = endpoint ? resolveDirectPairingUrl(endpoint, credential) : credential;

    setPairingsByEnv((prev) => ({
      ...prev,
      [envId]: {
        url,
        code: credential,
        label,
        endpoint: directEndpoint,
        qrShareable: url.startsWith("http"),
      },
    }));
  };

  const reachableDevices = connectedEnvs
    .map((env) => ({
      env,
      endpoint: resolveDirectMobileEndpoint(env, desktopAdvertisedEndpoints, m),
    }))
    .filter(
      (item): item is { readonly env: EnvironmentPresentation; readonly endpoint: string } =>
        item.endpoint !== null,
    );

  const generateAllInOneQr = async () => {
    setBundlePairing("loading");
    const entries: Array<MobileMigrationBundleEntry> = [];
    const skippedLabels: Array<string> = [];

    for (const env of connectedEnvs) {
      const endpoint = resolveDirectMobileEndpoint(env, desktopAdvertisedEndpoints, m);
      if (!endpoint || !readEnvironmentScope(env.environmentId, AuthAccessWriteScope)) {
        skippedLabels.push(env.label);
        continue;
      }
      const res = await createPairingCredential({
        environmentId: env.environmentId,
        input: {
          label: gt`AK Code Mobile (${env.label})`,
          scopes: [...AuthStandardClientScopes],
        },
      });
      if (res._tag !== "Success") {
        skippedLabels.push(env.label);
        continue;
      }
      entries.push({
        label: env.label,
        pairingUrl: resolveDirectPairingUrl(endpoint, res.value.credential),
      });
    }

    if (entries.length === 0) {
      setBundlePairing(null);
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`No direct Tailscale or LAN endpoints available`,
          description: gt`Enable Tailscale HTTPS or LAN sharing in Settings → Sharing & access first so your phone can reach these machines outside T3 Connect.`,
        }),
      );
      return;
    }

    setBundlePairing({
      payload: buildMobileMigrationQrPayload(entries),
      entries,
      skippedLabels,
    });
  };

  const suggestedDrive = disks.find((d) => !d.isT3Storage && d.mount !== "/");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt`Migration & connections`}</DialogTitle>
          <DialogDescription>
            {gt`Reconnect saved devices first. Moving folders and pairing a phone are optional.`}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Button
                size="xs"
                variant={step === 1 ? "default" : "outline"}
                onClick={() => setStep(1)}
              >
                {gt`1. Devices (${String(environments.length)})`}
              </Button>
              <Button
                size="xs"
                variant={step === 2 ? "default" : "outline"}
                onClick={() => setStep(2)}
              >
                {gt`2. Folders & data`}
              </Button>
              <Button
                size="xs"
                variant={step === 3 ? "default" : "outline"}
                onClick={() => setStep(3)}
              >
                {gt`3. Mobile QR`}
              </Button>
            </div>

            {step === 2 ? (
              <div className="space-y-4">
                <div className="space-y-1 text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">{gt`Keep your current folders`}</p>
                  <p>
                    {gt`Your existing profile includes chat history and saved addresses. Leave these settings unchanged to keep using it.`}
                  </p>
                </div>

                <div className="space-y-2 border-t border-border/60 pt-3">
                  <label className="flex cursor-pointer items-start gap-2.5">
                    <Checkbox
                      className="mt-0.5"
                      checked={wantMoveDataDir}
                      disabled={savingStep1}
                      onCheckedChange={(checked) => {
                        const next = Boolean(checked);
                        setWantMoveDataDir(next);
                        if (!next) setTargetDataDir("");
                      }}
                    />
                    <span className="space-y-0.5">
                      <span className="block text-xs font-medium text-foreground">
                        {gt`Move shared data directory to another drive or folder`}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {gt`Keep unchecked to stay on your current ~/.t3 folder without moving anything.`}
                      </span>
                    </span>
                  </label>

                  {wantMoveDataDir ? (
                    <div className="space-y-1.5 pl-6">
                      <Input
                        size="sm"
                        dir="ltr"
                        value={targetDataDir}
                        onChange={(e) => setTargetDataDir(e.target.value)}
                        placeholder={
                          suggestedDrive
                            ? `${suggestedDrive.mount.replace(/\/$/, "")}/akcode-data`
                            : "/mnt/seagate/akcode-data"
                        }
                        aria-label={gt`Destination data directory`}
                      />
                      {suggestedDrive ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs text-muted-foreground">{gt`Suggested:`}</span>
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                              setTargetDataDir(
                                `${suggestedDrive.mount.replace(/\/$/, "")}/akcode-data`,
                              )
                            }
                          >
                            <HardDriveIcon className="size-3" />
                            <span dir="ltr">
                              {`${suggestedDrive.mount.replace(/\/$/, "")}/akcode-data`}
                            </span>
                          </Button>
                        </div>
                      ) : null}
                      <p className="text-xs text-muted-foreground">
                        {gt`If the folder doesn't exist yet, AK Code creates it and copies your data safely.`}
                      </p>
                    </div>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">
                    {gt`Optional: Default GitHub / Git clone folder`}
                  </label>
                  <Input
                    size="sm"
                    dir="ltr"
                    value={cloneFolder}
                    onChange={(e) => setCloneFolder(e.target.value)}
                    placeholder="/mnt/seagate/GitHub"
                  />
                  <p className="text-xs text-muted-foreground">
                    {gt`Git repo clones default here unless you choose another folder while cloning.`}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={savingStep1}
                    onClick={() => void handleSaveStep1()}
                  >
                    {savingStep1 ? <Spinner /> : <CheckIcon />}
                    {gt`Save folder choices`}
                  </Button>
                  {step1Status ? (
                    <span className="text-xs text-muted-foreground">{step1Status}</span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {step === 1 ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">
                    {gt`Only connected devices can switch versions. Reconnect a device to keep its existing history.`}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="xs"
                      disabled={batchBusy || forwardHosts.length === 0}
                      onClick={() => void migrateAllDevices("akcode")}
                    >
                      {batchBusy ? <Spinner /> : <ArrowLeftRightIcon />}
                      {gt`Migrate to AK Code`} ({forwardHosts.length})
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={batchBusy || akCodeEnvs.length === 0}
                      onClick={() => void migrateAllDevices("t3code")}
                    >
                      {gt`Back to T3`}
                    </Button>
                  </div>
                </div>

                <div className="divide-y divide-border/60 border-t border-border/60">
                  {remote
                    .filter((env) => env.connection.phase !== "connected")
                    .map((env) => (
                      <div
                        key={env.environmentId}
                        className="flex items-center justify-between gap-3 py-3"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium" data-broadcast-private>
                            {env.label}
                          </p>
                          <p className="text-xs text-muted-foreground">{gt`Disconnected. Use Tailscale, a pairing link or SSH.`}</p>
                        </div>
                        <Button
                          size="xs"
                          disabled={batchBusy}
                          onClick={() => setRoute(env)}
                        >{gt`Reconnect`}</Button>
                      </div>
                    ))}
                  {connectedEnvs.map((env) => {
                    const serverVersion = env.serverConfig?.environment.serverVersion;
                    const isUpstreamHost =
                      env.serverConfig !== null && !isAkCodeServer(env.serverConfig.environment);
                    const state =
                      deviceTrackState[env.environmentId] ?? (isUpstreamHost ? "upstream" : "idle");
                    const errorText = deviceErrors[env.environmentId];
                    const headlessState = headlessInstallState[env.environmentId] ?? "idle";
                    const hostPlatform = env.serverConfig?.environment.platform?.os;
                    return (
                      <div
                        key={env.environmentId}
                        className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate text-sm font-medium text-foreground">
                              {env.label}
                            </p>
                            {serverVersion ? (
                              <span className="font-mono text-2xs text-muted-foreground" dir="ltr">
                                {serverVersion}
                              </span>
                            ) : null}
                          </div>
                          <p className="truncate font-mono text-xs text-muted-foreground" dir="ltr">
                            {env.displayUrl ?? env.environmentId}
                          </p>
                          {errorText ? (
                            <p className="text-xs text-destructive-foreground">{errorText}</p>
                          ) : isUpstreamHost ? (
                            <p className="text-xs text-muted-foreground">
                              {hostPlatform === "linux"
                                ? gt`Linux hosts can install AK Code remotely using their existing systemd user service.`
                                : gt`Needs one-time AK Code install on this host before remote switching.`}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {remote.includes(env) ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={batchBusy || state === "busy"}
                              onClick={() => setRoute(env)}
                            >{gt`Add route`}</Button>
                          ) : null}
                          {state === "akcode" ||
                          (state === "idle" && isAkCodeServer(env.serverConfig?.environment)) ? (
                            <Badge variant="default">{gt`AK Code`}</Badge>
                          ) : state === "t3code" ? (
                            <Badge variant="secondary">{gt`T3 Code`}</Badge>
                          ) : state === "upstream" ? (
                            <Badge variant="warning">{gt`Upstream T3 Code`}</Badge>
                          ) : state === "error" ? (
                            <Badge variant="destructive">{gt`Failed`}</Badge>
                          ) : null}
                          {isUpstreamHost && hostPlatform === "linux" ? (
                            batchBusy ? (
                              <Spinner />
                            ) : (
                              <LinuxMigrationButton
                                environmentId={env.environmentId}
                                serverLabel={env.label}
                              />
                            )
                          ) : state === "upstream" ? (
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => copyInstallCommand(AKCODE_RELEASES_LATEST_URL)}
                            >
                              <CopyIcon />
                              {gt`Copy download link`}
                            </Button>
                          ) : (
                            <>
                              {state !== "akcode" &&
                              (state !== "idle" ||
                                !isAkCodeServer(env.serverConfig?.environment)) ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={state === "busy" || batchBusy}
                                  onClick={() => void migrateOneDevice(env.environmentId, "akcode")}
                                >
                                  {state === "busy" ? <Spinner /> : gt`To AK Code`}
                                </Button>
                              ) : null}
                              {hostPlatform === "linux" ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={headlessState === "busy" || batchBusy}
                                  onClick={() =>
                                    void installHeadlessOnDevice(env.environmentId, env.label)
                                  }
                                >
                                  {headlessState === "busy" ? (
                                    <Spinner />
                                  ) : headlessState === "done" ? (
                                    gt`Headless installed`
                                  ) : (
                                    gt`Install headless CLI`
                                  )}
                                </Button>
                              ) : null}
                              <Button
                                size="xs"
                                variant="ghost"
                                disabled={state === "busy" || batchBusy}
                                onClick={() => void migrateOneDevice(env.environmentId, "t3code")}
                              >
                                {gt`Back to T3`}
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {attention.length ? (
                  <div className="space-y-2 border-t pt-3">
                    <p className="text-sm font-medium">{gt`Agent access`}</p>
                    <p className="text-xs text-muted-foreground">{gt`Desktop pairing lets you connect. Agents need a separate link from this machine to work on another device.`}</p>
                    {attention.map((link) => (
                      <div
                        key={link.environmentId}
                        className="flex items-center justify-between gap-3"
                      >
                        <span className="truncate text-sm" data-broadcast-private>
                          {link.label} · {link.status === "expired" ? gt`Expired` : gt`Unreachable`}
                        </span>
                        <RenewPeerLink environmentId={primaryEnvironmentId} link={link} />
                      </div>
                    ))}
                  </div>
                ) : null}
                {route ? (
                  <AddEnvironmentDialog
                    open
                    initialMode={
                      window.desktopBridge?.discoverTailscalePeers ? "tailscale" : "remote"
                    }
                    routeTarget={route}
                    savedEnvironments={saved}
                    error={routeError}
                    onErrorChange={setRouteError}
                    onOpenChange={(next) => {
                      if (!next) {
                        setRoute(null);
                        setRouteError(null);
                      }
                    }}
                  />
                ) : null}
              </div>
            ) : null}

            {step === 3 ? (
              <div className="space-y-3">
                <div className="space-y-3 border-t border-border/60 pt-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-sm font-medium text-foreground">
                        {gt`One-scan QR for all direct & Tailscale devices`}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {gt`Scan one QR code from AK Code Mobile (Add environment) to automatically add and re-pair every reachable PC or Mac outside of T3 Connect in one shot.`}
                      </p>
                    </div>
                    <Button
                      size="xs"
                      disabled={bundlePairing === "loading" || reachableDevices.length === 0}
                      onClick={() => void generateAllInOneQr()}
                    >
                      {bundlePairing === "loading" ? <Spinner /> : <QrCodeIcon />}
                      {bundlePairing && bundlePairing !== "loading"
                        ? gt`Regenerate all-in-one QR`
                        : gt`Generate all-in-one QR (${String(reachableDevices.length)})`}
                    </Button>
                  </div>

                  {reachableDevices.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {gt`No reachable Tailscale or LAN endpoints detected yet. Turn on Tailscale HTTPS or LAN sharing in Settings → Sharing & access, or generate individual pairing codes below.`}
                    </p>
                  ) : null}

                  {bundlePairing && bundlePairing !== "loading" ? (
                    <div className="flex flex-col items-center gap-3 border-t border-border/50 pt-3 sm:flex-row sm:items-start">
                      <div className="rounded-lg border border-border/60 bg-white p-2.5">
                        <QRCodeSvg
                          value={bundlePairing.payload}
                          size={196}
                          level="L"
                          marginSize={2}
                          title={gt`All-in-one AK Code mobile migration QR`}
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-2">
                        <p className="text-xs font-medium text-foreground">
                          {gt`Bundled devices (${String(bundlePairing.entries.length)})`}
                        </p>
                        <ul className="space-y-1 text-xs text-muted-foreground">
                          {bundlePairing.entries.map((entry) => (
                            <li key={entry.pairingUrl} className="truncate" dir="ltr">
                              <span className="font-medium text-foreground">{entry.label}</span>{" "}
                              <span className="font-mono text-2xs">
                                {entry.pairingUrl.split("#")[0]}
                              </span>
                            </li>
                          ))}
                        </ul>
                        {bundlePairing.skippedLabels.length > 0 ? (
                          <p className="text-2xs text-muted-foreground">
                            {gt`Skipped (localhost-only or no access): ${bundlePairing.skippedLabels.join(", ")}`}
                          </p>
                        ) : null}
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => copyToClipboard(bundlePairing.payload)}
                        >
                          {isCopied ? <CheckIcon /> : <CopyIcon />}
                          {gt`Copy bundle for manual paste`}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="max-h-[38vh] divide-y divide-border/60 overflow-y-auto border-t border-border/60 pr-1">
                  {connectedEnvs.map((env) => {
                    const pairing = pairingsByEnv[env.environmentId];
                    const directEndpoint = resolveDirectMobileEndpoint(
                      env,
                      desktopAdvertisedEndpoints,
                      m,
                    );
                    return (
                      <div key={env.environmentId} className="space-y-2.5 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <p className="truncate text-sm font-medium text-foreground">
                                {env.label}
                              </p>
                              {directEndpoint ? (
                                <Badge variant="secondary">{gt`Direct`}</Badge>
                              ) : (
                                <Badge variant="outline">{gt`Local only`}</Badge>
                              )}
                            </div>
                            <p
                              className="truncate font-mono text-xs text-muted-foreground"
                              dir="ltr"
                            >
                              {directEndpoint ?? env.displayUrl ?? env.environmentId}
                            </p>
                          </div>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={pairing === "loading"}
                            onClick={() => void generatePairingQr(env)}
                          >
                            {pairing === "loading" ? <Spinner /> : <QrCodeIcon />}
                            {pairing && pairing !== "loading"
                              ? gt`Regenerate QR`
                              : gt`Generate pairing QR`}
                          </Button>
                        </div>

                        {pairing && pairing !== "loading" ? (
                          <div className="flex flex-col items-center gap-3 border-t border-border/50 pt-3 sm:flex-row sm:items-start">
                            {pairing.qrShareable ? (
                              <div className="rounded-lg border border-border/60 bg-white p-2.5">
                                <QRCodeSvg
                                  value={pairing.url}
                                  size={132}
                                  level="M"
                                  marginSize={2}
                                  title={gt`Pairing QR code for ${env.label}`}
                                />
                              </div>
                            ) : null}
                            <div className="min-w-0 flex-1 space-y-2">
                              <p className="text-xs font-medium text-foreground">{pairing.label}</p>
                              <p
                                className="break-all rounded bg-muted/40 px-2 py-1.5 font-mono text-2xs text-muted-foreground"
                                dir="ltr"
                              >
                                {pairing.url}
                              </p>
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => copyToClipboard(pairing.url)}
                              >
                                {isCopied ? <CheckIcon /> : <CopyIcon />}
                                {gt`Copy pairing link`}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          {step > 1 ? (
            <Button variant="outline" onClick={() => setStep((step - 1) as 1 | 2)}>
              {gt`Back`}
            </Button>
          ) : null}
          {step < 3 ? (
            <Button onClick={() => setStep((step + 1) as 2 | 3)}>{gt`Next`}</Button>
          ) : (
            <Button onClick={() => onOpenChange(false)}>{gt`Done`}</Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
