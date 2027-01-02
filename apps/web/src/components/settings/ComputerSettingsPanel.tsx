import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import type { ComputerApprovalDecision } from "@t3tools/contracts/computer";
import type { CuaInstallStatus } from "@t3tools/contracts/cua";
import type { DesktopMacPermissionStates } from "@t3tools/contracts/ipc";
import { type ComputerDefaultPreset, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { CheckIcon, DownloadIcon, RefreshCwIcon, RotateCwIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { isElectron } from "~/env";
import { formatBytes } from "~/lib/formatBytes";
import { readLocalApi } from "~/localApi";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { computerEnvironment, useComputerSnapshot } from "~/state/computer";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { MacAccessibilityIcon, MacScreenRecordingIcon } from "../Icons";
import { PermissionChecklist } from "../permissions/PermissionChecklist";
import { usePermissionStatus } from "../permissions/usePermissionStatus";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  SurfaceGrantsSection,
  SurfaceRoutingStrip,
  SurfaceStatusCard,
  type SurfaceStatusTone,
} from "./SurfaceSettingsChrome";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const formatJournalTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

type MacPermissionsSummary = "ready" | "missing" | "restart-required";

const UNCHECKED_MAC_PERMISSIONS: DesktopMacPermissionStates = {
  screenRecording: "denied",
  accessibility: "denied",
};

const resolveInstallSummary = (
  connected: boolean,
  hasSnapshot: boolean,
  enabled: boolean,
  running: boolean,
  install: CuaInstallStatus | undefined,
  failure: string | undefined,
  macPermissions: MacPermissionsSummary | undefined,
  gt: ReturnType<typeof useGT>,
): {
  readonly tone: SurfaceStatusTone;
  readonly badge: string;
  readonly description: string;
  readonly progress?: { readonly current: number; readonly total: number; readonly label: string };
} => {
  if (!connected) {
    return {
      tone: "off",
      badge: gt`Disconnected`,
      description: gt`Connect to this environment to manage Computer Use.`,
    };
  }
  if (!enabled) {
    return {
      tone: "off",
      badge: gt`Off`,
      description: gt`Turn on Computer Use below to let agents see and control desktop apps.`,
    };
  }
  if (!hasSnapshot) {
    return {
      tone: "pending",
      badge: gt`Connecting`,
      description: gt`Checking Computer Use status…`,
    };
  }
  if (install?.state === "downloading") {
    const current = install.downloadedBytes ?? 0;
    const total = install.totalBytes ?? 0;
    return {
      tone: "installing",
      badge: gt`Downloading`,
      description: gt`Downloading desktop control…`,
      ...(total > 0
        ? {
            progress: {
              current,
              total,
              label: `${formatBytes(current)} / ${formatBytes(total)}`,
            },
          }
        : {}),
    };
  }
  if (install?.state === "extracting") {
    return {
      tone: "installing",
      badge: gt`Installing`,
      description: gt`Finishing installation…`,
      progress: { current: 100, total: 100, label: gt`Finishing setup…` },
    };
  }
  if (install?.state === "unsupported") {
    return {
      tone: "attention",
      badge: gt`Unsupported`,
      description: install.detail ?? gt`Not available on this platform yet.`,
    };
  }
  // This desktop's own permission check is current; the server's last failure may predate it.
  if (macPermissions === "missing") {
    return {
      tone: "attention",
      badge: gt`Needs permissions`,
      description: gt`Allow Screen Recording and Accessibility below so agents can see and control apps.`,
    };
  }
  if (macPermissions === "restart-required") {
    return {
      tone: "attention",
      badge: gt`Restart required`,
      description: gt`macOS applies the permissions you allowed after T3 Code restarts.`,
    };
  }
  if (failure || install?.state === "error") {
    return {
      tone: "attention",
      badge: gt`Needs attention`,
      description: failure ?? install?.detail ?? gt`Desktop control could not start.`,
    };
  }
  if (running) {
    return {
      tone: "ready",
      badge: gt`Ready`,
      description: gt`Agents can view and control approved desktop apps. Watch or take over anytime.`,
    };
  }
  if (install?.state === "not-installed") {
    return {
      tone: "pending",
      badge: gt`Preparing`,
      description: gt`Setting up desktop control in the background…`,
    };
  }
  return {
    tone: "ready",
    badge: gt`Standby`,
    description: gt`Ready. Starts when an agent uses an app or you open the live view.`,
  };
};

const DEFAULT_PROFILE_ORDER: ReadonlyArray<ComputerDefaultPreset> = ["ask", "view", "act", "full"];

const DEFAULT_PROFILE_LABELS: Readonly<Record<ComputerDefaultPreset, string | Msg>> = {
  ask: msg("Ask every time"),
  view: msg("Start & watch only"),
  act: msg("Click & type"),
  full: msg("Full control"),
};

const DEFAULT_PROFILE_DESCRIPTIONS: Readonly<Record<ComputerDefaultPreset, string | Msg>> = {
  ask: msg("Prompt before agents open, view, or control apps unless pre-approved below."),
  view: msg(
    "Automatically allow launching, focusing, and viewing any app. Still asks before clicking or typing.",
  ),
  act: msg(
    "Automatically allow starting, watching, clicking, and typing in any app. Still asks before hotkeys or quitting.",
  ),
  full: msg(
    "Automatically allow all desktop actions across apps. T3 Code, password managers, and keychains always stay blocked.",
  ),
};

export function ComputerSettingsPanel() {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const scope = useSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = scope.environment?.environmentId ?? null;
  const isLocalPrimary =
    environmentId !== null &&
    environmentId === primaryEnvironmentId &&
    !isLocalEnvironmentDisabled();
  const snapshot = useComputerSnapshot(environmentId);
  const canConfigure = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const installDriver = useAtomCommand(computerEnvironment.install, { reportFailure: false });
  const resolveApproval = useAtomCommand(computerEnvironment.resolveApproval, {
    reportFailure: false,
  });

  const [openingPane, setOpeningPane] = useState<"screen-recording" | "accessibility" | null>(null);
  const [restartingDriver, setRestartingDriver] = useState(false);
  const [relaunching, setRelaunching] = useState(false);
  const permissionsReadyRef = useRef<boolean | null>(null);
  const [busyInstall, setBusyInstall] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);

  const enabled = settings.enableCua;
  const allowRemote = settings.allowRemoteComputerControl;
  const defaultPreset = settings.computerDefaultPreset;
  const host = snapshot?.host;
  const pendingApprovals = snapshot?.pendingApprovals ?? [];
  const grants = snapshot?.grants;
  const recentJournal = snapshot?.recentJournal ?? [];

  const isLocalMacDesktop =
    host?.platform === "darwin" &&
    isElectron &&
    isLocalPrimary &&
    window.desktopBridge?.getMacPermissionStates !== undefined;
  const isInstalling =
    busyInstall || host?.install?.state === "downloading" || host?.install?.state === "extracting";

  const retryDriver = async () => {
    if (environmentId === null) return;
    await installDriver({ environmentId, input: { reinstall: false } });
  };

  const permissionStatus = usePermissionStatus(
    async () => {
      const next = await window.desktopBridge!.getMacPermissionStates();
      const ready = next.screenRecording === "granted" && next.accessibility === "granted";
      // The server keeps the last start failure until something retries, so retry once grants apply.
      if (ready && permissionsReadyRef.current !== true && enabled && host?.failure !== undefined) {
        void retryDriver();
      }
      permissionsReadyRef.current = ready;
      return next;
    },
    UNCHECKED_MAC_PERMISSIONS,
    isLocalMacDesktop,
  );
  const macPermissions =
    isLocalMacDesktop && permissionStatus.checked ? permissionStatus.status : undefined;
  const macPermissionValues = macPermissions
    ? [macPermissions.screenRecording, macPermissions.accessibility]
    : [];
  const macPermissionsSummary: MacPermissionsSummary | undefined = !macPermissions
    ? undefined
    : macPermissionValues.includes("denied")
      ? "missing"
      : macPermissionValues.includes("restart-required")
        ? "restart-required"
        : "ready";

  const summary = resolveInstallSummary(
    environmentId !== null,
    snapshot !== null,
    enabled,
    host?.running === true,
    host?.install,
    host?.failure,
    macPermissionsSummary,
    gt,
  );

  const handleRelaunch = async () => {
    if (!window.desktopBridge?.relaunchForMacPermissions || relaunching) return;
    setRelaunching(true);
    const relaunched = await window.desktopBridge
      .relaunchForMacPermissions()
      .then(() => true)
      .catch(() => false);
    setRelaunching(false);
    if (!relaunched) toastManager.add({ type: "error", title: gt`Could not restart T3 Code` });
  };

  const handleInstall = async (reinstall = false) => {
    if (environmentId === null || busyInstall) return;
    setBusyInstall(true);
    const result = await installDriver({ environmentId, input: { reinstall } });
    setBusyInstall(false);
    if (result._tag === "Success") {
      const nextHost = result.value;
      if (
        nextHost.failure ||
        nextHost.install?.state === "error" ||
        nextHost.install?.state === "unsupported"
      ) {
        toastManager.add({
          type: "error",
          title: gt`Could not install desktop control`,
          description:
            nextHost.failure ?? nextHost.install?.detail ?? gt`Check your platform or connection.`,
        });
      } else {
        toastManager.add({
          type: "success",
          title: reinstall ? gt`Desktop control reinstalled` : gt`Desktop control ready`,
        });
      }
    } else if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not install desktop control`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const handleOpenMacPane = async (pane: "screen-recording" | "accessibility") => {
    const api = readLocalApi();
    if (!api) return;
    setOpeningPane(pane);
    await api.shell.openSystemSettings(pane).catch(() => undefined);
    setOpeningPane(null);
  };

  const handleRestartDesktopDriver = async () => {
    if (!window.desktopBridge?.restartCuaDriver || restartingDriver) return;
    setRestartingDriver(true);
    const restarted = await window.desktopBridge
      .restartCuaDriver()
      .then(() => true)
      .catch(() => false);
    setRestartingDriver(false);
    toastManager.add(
      restarted
        ? { type: "success", title: gt`Desktop control restarted` }
        : { type: "error", title: gt`Could not restart desktop control` },
    );
  };

  const handleApproval = async (approvalId: string, decision: ComputerApprovalDecision) => {
    if (environmentId === null || busyApprovalId !== null) return;
    setBusyApprovalId(approvalId);
    const result = await resolveApproval({ environmentId, input: { approvalId, decision } });
    setBusyApprovalId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not resolve approval`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <SettingsPageContainer>
      <SurfaceRoutingStrip active="computer" />

      <SurfaceStatusCard
        surface="computer"
        tone={summary.tone}
        badgeLabel={summary.badge}
        title={gt`Computer Use`}
        description={summary.description}
        progress={summary.progress}
        action={
          enabled && macPermissionsSummary === "restart-required" ? (
            <Button size="xs" disabled={relaunching} onClick={() => void handleRelaunch()}>
              <RotateCwIcon className="size-3.5" />
              <span>{gt`Restart T3 Code`}</span>
            </Button>
          ) : snapshot !== null &&
            host?.install?.state !== "bundled" &&
            host?.install?.state !== "unsupported" ? (
            <Button
              size="xs"
              variant={host?.install?.state === "installed" ? "outline" : "default"}
              disabled={!canConfigure || isInstalling}
              onClick={() => void handleInstall(host?.install?.state === "installed")}
            >
              {host?.install?.state === "installed" ? (
                <>
                  <RefreshCwIcon className="size-3.5" />
                  <span>{gt`Reinstall`}</span>
                </>
              ) : (
                <>
                  <DownloadIcon className="size-3.5" />
                  <span>{gt`Install`}</span>
                </>
              )}
            </Button>
          ) : null
        }
      />

      <SettingsSection
        title={gt`Desktop control`}
        description={gt`Let agents see and control native apps on this machine.`}
      >
        <SettingsRow
          {...searchableSetting("computer-enable")}
          serverScoped
          settingKeys={["enableCua"]}
          title={gt`Enable Computer Use`}
          description={gt`Let agents interact with desktop apps. Websites still use the browser.`}
          resetAction={
            enabled !== DEFAULT_SERVER_SETTINGS.enableCua ? (
              <SettingResetButton
                ariaLabel={gt`Reset Computer Use`}
                onClick={() =>
                  void updateSettings({ enableCua: DEFAULT_SERVER_SETTINGS.enableCua })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["enableCua"]}
              checked={enabled}
              disabled={!canConfigure}
              onCheckedChange={(checked) => {
                void updateSettings({ enableCua: checked });
              }}
              aria-label={gt`Enable Computer Use`}
            />
          }
        />

        <SettingsRow
          {...searchableSetting("computer-default-profile")}
          serverScoped
          settingKeys={["computerDefaultPreset"]}
          title={gt`Default permission profile`}
          description={messages(DEFAULT_PROFILE_DESCRIPTIONS[defaultPreset])}
          resetAction={
            defaultPreset !== DEFAULT_SERVER_SETTINGS.computerDefaultPreset && canManageAccess ? (
              <SettingResetButton
                ariaLabel={gt`Reset default permission profile`}
                onClick={() =>
                  void updateSettings({
                    computerDefaultPreset: DEFAULT_SERVER_SETTINGS.computerDefaultPreset,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={defaultPreset}
              disabled={!canManageAccess || !enabled}
              onValueChange={(value) => {
                if (value === "ask" || value === "view" || value === "act" || value === "full") {
                  void updateSettings({ computerDefaultPreset: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-44" aria-label={gt`Default permission profile`}>
                <SelectValue>{messages(DEFAULT_PROFILE_LABELS[defaultPreset])}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {DEFAULT_PROFILE_ORDER.map((preset) => (
                  <SelectItem hideIndicator key={preset} value={preset}>
                    {messages(DEFAULT_PROFILE_LABELS[preset])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          {...searchableSetting("computer-remote-control")}
          serverScoped
          settingKeys={["allowRemoteComputerControl"]}
          title={gt`Allow linked environments`}
          description={gt`Let agents on your other T3 machines control apps here, using your local approvals.`}
          resetAction={
            allowRemote !== DEFAULT_SERVER_SETTINGS.allowRemoteComputerControl &&
            canManageAccess ? (
              <SettingResetButton
                ariaLabel={gt`Reset linked environment computer control`}
                onClick={() =>
                  void updateSettings({
                    allowRemoteComputerControl: DEFAULT_SERVER_SETTINGS.allowRemoteComputerControl,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["allowRemoteComputerControl"]}
              checked={allowRemote}
              disabled={!canManageAccess || !enabled}
              onCheckedChange={(checked) => {
                void updateSettings({ allowRemoteComputerControl: checked });
              }}
              aria-label={gt`Allow linked environments`}
            />
          }
        />

        {isLocalMacDesktop ? (
          <SettingsRow
            {...searchableSetting("computer-macos-permissions")}
            title={gt`macOS permissions`}
            description={gt`Required by macOS so T3 Code can view and control app windows.`}
            control={
              <Button
                size="xs"
                variant="ghost"
                disabled={restartingDriver}
                onClick={() => void handleRestartDesktopDriver()}
                aria-label={gt`Restart desktop control`}
              >
                <RotateCwIcon className="size-3.5" />
              </Button>
            }
          >
            {macPermissions ? (
              <div className="space-y-2 pb-2 text-sm">
                <PermissionChecklist
                  busy={openingPane !== null}
                  permissions={[
                    {
                      id: "screenRecording",
                      icon: <MacScreenRecordingIcon className="size-8 shrink-0 drop-shadow-sm" />,
                      title: gt`Screen Recording`,
                      description: gt`See app windows so agents can follow what's on screen.`,
                      granted: macPermissions.screenRecording === "granted",
                      restartRequired: macPermissions.screenRecording === "restart-required",
                      onAllow: () => void handleOpenMacPane("screen-recording"),
                    },
                    {
                      id: "accessibility",
                      icon: <MacAccessibilityIcon className="size-8 shrink-0 drop-shadow-sm" />,
                      title: gt`Accessibility`,
                      description: gt`Click and type in the apps you approve.`,
                      granted: macPermissions.accessibility === "granted",
                      restartRequired: macPermissions.accessibility === "restart-required",
                      onAllow: () => void handleOpenMacPane("accessibility"),
                    },
                  ]}
                />
                {permissionStatus.error ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {permissionStatus.error}
                  </p>
                ) : null}
              </div>
            ) : null}
          </SettingsRow>
        ) : null}
      </SettingsSection>

      {pendingApprovals.length > 0 ? (
        <SettingsSection
          title={gt`Pending approvals`}
          description={gt`An agent is waiting for your approval before interacting with these apps.`}
        >
          {pendingApprovals.map((approval) => {
            const isResume = approval.kind === "resume";
            return (
              <SettingsRow
                key={approval.approvalId}
                title={isResume ? gt`Resume Computer Use?` : approval.appName}
                description={approval.actionSummary}
                control={
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="default"
                      disabled={!canOperate || busyApprovalId !== null}
                      onClick={() =>
                        void handleApproval(
                          approval.approvalId,
                          isResume ? "allow-once" : "allow-thread",
                        )
                      }
                    >
                      <CheckIcon className="size-3.5" />
                      <span>{isResume ? gt`Resume` : gt`Allow for thread`}</span>
                    </Button>
                    {!isResume ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canOperate || busyApprovalId !== null}
                        onClick={() => void handleApproval(approval.approvalId, "allow-always")}
                      >
                        <span>{gt`Always`}</span>
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!canOperate || busyApprovalId !== null}
                      onClick={() => void handleApproval(approval.approvalId, "deny")}
                    >
                      <XIcon className="size-3.5" />
                      <span>{isResume ? gt`Keep paused` : gt`Deny`}</span>
                    </Button>
                  </div>
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}

      {enabled ? (
        <SurfaceGrantsSection
          environmentId={environmentId}
          surface="computer"
          grants={grants}
          availableApps={snapshot?.apps}
          title={gt`Per-app overrides`}
          description={gt`Give specific apps higher permissions than the default profile above, or revoke saved permissions.`}
          emptyMessage={gt`No per-app overrides yet. All apps follow your default permission profile above.`}
        />
      ) : null}

      {recentJournal.length > 0 ? (
        <SettingsSection
          title={gt`Recent activity`}
          description={gt`Recent desktop actions run on this machine.`}
        >
          {recentJournal.slice(0, 10).map((entry) => (
            <SettingsRow
              key={entry.id}
              title={`${entry.targetLabel ?? entry.target} · ${entry.summary}`}
              description={entry.error ?? formatJournalTime(entry.timestamp)}
              control={
                <Badge variant={entry.ok ? "success" : "destructive"} size="sm">
                  {entry.ok ? gt`OK` : gt`Blocked`}
                </Badge>
              }
            />
          ))}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}
