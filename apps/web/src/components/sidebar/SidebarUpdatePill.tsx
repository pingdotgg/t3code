import { thrownErrorMessage } from "@l3tools/client-runtime/errors";
import { managedUpdatesDenial } from "@l3tools/client-runtime/contract-labels";
import { SERVER_UPDATE_STATUS_STALE_MS } from "@l3tools/client-runtime/state/server";
import {
  PROVIDER_DISPLAY_NAMES,
  type DesktopBridge,
  type DesktopUpdateState,
  type EnvironmentId,
} from "@l3tools/contracts";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { TriangleAlertIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ComponentProps, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isElectron } from "../../env";
import { m } from "../../i18n/messages";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  canCheckForUpdate,
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateActionError,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateIdleTooltip,
  getDesktopUpdateInstallConfirmationMessage,
  getDesktopUpdateReleaseHistoryUrl,
  installDesktopUpdate,
  isDesktopManualUpdate,
  isDesktopUpdateButtonDisabled,
  resolveDesktopUpdateButtonAction,
  shouldShowArm64IntelBuildWarning,
  shouldToastDesktopUpdateActionResult,
} from "../desktopUpdate.logic";
import { showDesktopUpdateDownloadedToast } from "../desktopUpdate.toast";
import { useCheckProviderUpdates, useProviderUpdates } from "../ProviderUpdatesAction";
import { getProviderUpdateRunOutcome } from "../ProviderUpdateLaunchNotification.logic";
import {
  serverUpdateRows,
  UpdateEverythingDialog,
  useServerUpdateCandidates,
  type UpdateRow,
} from "../ServerUpdatesDialog";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  DesktopUpdateStatusIcon,
  type DesktopUpdateStatusIconState,
  shouldContinueDesktopUpdateCheckAnimation,
  shouldShowDesktopUpdateCheckIcon,
} from "./DesktopUpdateStatusIcon";
import { SidebarUpdateReleaseNotes } from "./SidebarUpdateReleaseNotes";
type SidebarUpdatePopoverChangeDetails = Parameters<
  NonNullable<ComponentProps<typeof Popover>["onOpenChange"]>
>[1];
type SidebarUpdatePopoverHandle = ReturnType<typeof PopoverCreateHandle>;

function shouldUseSidebarUpdateReleaseNotesPopover(
  showUpdateDetails: boolean,
  state: DesktopUpdateState | null,
): boolean {
  return showUpdateDetails && (state?.releaseNotes.length ?? 0) > 0;
}

function handleSidebarUpdateReleaseNotesPopoverOpenChange(
  _open: boolean,
  details: Pick<SidebarUpdatePopoverChangeDetails, "reason" | "cancel">,
): void {
  if (details.reason === "trigger-press") details.cancel();
}

function openSidebarUpdateReleaseNotesPopoverOnForwardTab(
  event: { readonly key: string; readonly shiftKey: boolean },
  handle: Pick<SidebarUpdatePopoverHandle, "open">,
  triggerId: string,
): void {
  if (event.key !== "Tab" || event.shiftKey) return;
  // Hover-open popovers do not manage focus. Promote this one before native Tab runs.
  flushSync(() => handle.open(triggerId));
}

function resolveSidebarUpdatePresentation({
  action,
  isDownloading,
  showCheckIcon,
}: {
  readonly action: ReturnType<typeof resolveDesktopUpdateButtonAction>;
  readonly isDownloading: boolean;
  readonly showCheckIcon: boolean;
}) {
  const showUpdateDetails = action !== "none" || isDownloading;
  const iconStatus: DesktopUpdateStatusIconState = showCheckIcon
    ? "checking"
    : isDownloading
      ? "downloading"
      : action === "install"
        ? "downloaded"
        : action === "download"
          ? "available"
          : "idle";

  return {
    iconStatus,
    showUpdateDetails,
    showUpdateIconState: showUpdateDetails && !showCheckIcon,
  };
}

export function SidebarUpdateArchitectureWarning() {
  return isElectron ? <SidebarUpdateArchitectureWarningContent /> : null;
}

function SidebarUpdateArchitectureWarningContent() {
  const state = useDesktopUpdateState();
  const messages = useMessages();
  const visible = shouldShowArm64IntelBuildWarning(state);
  const description =
    state && visible ? getArm64IntelBuildWarningDescription(state, messages) : null;

  if (!visible || !description) return null;

  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>Intel build on Apple Silicon</T>
      </AlertTitle>
      <AlertDescription>{description}</AlertDescription>
    </Alert>
  );
}

function toastUpdateError(title: string, description: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
}

export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  { notifyDownloaded }: { readonly notifyDownloaded: boolean },
): Promise<boolean> {
  try {
    const result = await bridge.downloadUpdate();
    if (result.completed && notifyDownloaded) {
      showDesktopUpdateDownloadedToast(bridge, result.state);
    }
    const actionError = shouldToastDesktopUpdateActionResult(result)
      ? getDesktopUpdateActionError(result)
      : null;
    if (actionError) toastUpdateError(m(msg("Could not download update")), actionError);
    return result.completed;
  } catch (error) {
    toastUpdateError(
      m(msg("Could not start update download")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return false;
  }
}

async function installLocalUpdate(bridge: DesktopBridge): Promise<boolean> {
  try {
    const result = await installDesktopUpdate(bridge);
    if (!result.accepted) {
      showDesktopUpdateDownloadedToast(bridge, result.state);
      return false;
    }
    const actionError = shouldToastDesktopUpdateActionResult(result)
      ? getDesktopUpdateActionError(result)
      : null;
    if (!actionError) return true;
    toastUpdateError(m(msg("Could not install update")), actionError);
    return false;
  } catch (error) {
    toastUpdateError(
      m(msg("Could not install update")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return false;
  }
}

function ServerUpdateStatusRefresh({ environmentId }: { readonly environmentId: EnvironmentId }) {
  // oxlint-disable-next-line l3code/no-unreasoned-state-sync -- the sidebar owns the background release checks
  useEffect(() => {
    const timer = setInterval(() => {
      if (!appAtomRegistry.get(serverEnvironment.updateStatusAtom(environmentId)).waiting) {
        serverEnvironment.refreshUpdateStatus(appAtomRegistry, environmentId);
      }
    }, SERVER_UPDATE_STATUS_STALE_MS);
    return () => clearInterval(timer);
  }, [environmentId]);
  return null;
}

export function SidebarUpdatePill() {
  const state = useDesktopUpdateState();
  const gt = useGT();
  const messages = useMessages();
  // The desktop updates this machine, whose policy the primary environment reports.
  const updatesDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const [isActionPending, setIsActionPending] = useState(false);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [isCheckingProviders, setIsCheckingProviders] = useState(false);
  const [checkAnimationKey, setCheckAnimationKey] = useState(0);
  const [releaseNotesPopoverHandle] = useState(() => PopoverCreateHandle());
  const suppressReleaseNotesFocusOpen = useRef(false);
  const releaseNotesPopupRef = useRef<HTMLDivElement>(null);
  const releaseNotesTriggerId = useId();
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const updateStatus = state?.status;
  const [isCheckAnimationLatched, setIsCheckAnimationLatched] = useState(
    () => !prefersReducedMotion && updateStatus === "checking",
  );
  const [latchInputs, setLatchInputs] = useState({ prefersReducedMotion, updateStatus });
  if (
    latchInputs.prefersReducedMotion !== prefersReducedMotion ||
    latchInputs.updateStatus !== updateStatus
  ) {
    setLatchInputs({ prefersReducedMotion, updateStatus });
    if (prefersReducedMotion) {
      setIsCheckAnimationLatched(false);
    } else if (updateStatus === "checking") {
      setIsCheckAnimationLatched(true);
    }
  }

  const action = state ? resolveDesktopUpdateButtonAction(state) : "none";
  const isDownloading = state?.status === "downloading";
  const manualUpdate = updatesDenial === undefined && isDesktopManualUpdate(state);
  const checkProviderUpdates = useCheckProviderUpdates();
  const { environments } = useEnvironments();
  const { machines: providerMachines, updateOne: updateProvider } = useProviderUpdates();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const refreshableServers = connected.filter(
    ({ serverConfig }) => serverConfig?.environment.capabilities.serverUpdateStatus === true,
  );
  const candidates = useServerUpdateCandidates(connected.map(({ environmentId }) => environmentId));
  const desktopVersion =
    state && action !== "none" && updatesDenial === undefined
      ? action === "download"
        ? state.availableVersion
        : getDesktopUpdateDownloadedVersion(state)
      : null;
  const desktopRow: UpdateRow | null =
    desktopVersion !== null
      ? {
          kind: "desktop",
          id: "desktop",
          label: "L3 Code",
          version: desktopVersion,
          update: async () => {
            const bridge = window.desktopBridge;
            if (!bridge) return false;
            const current = await bridge.getUpdateState();
            const currentAction = resolveDesktopUpdateButtonAction(current);
            if (currentAction === "none") return false;
            if (
              currentAction === "download" &&
              !(await downloadLocalUpdate(bridge, { notifyDownloaded: false }))
            ) {
              return false;
            }
            return installLocalUpdate(bridge);
          },
        }
      : manualUpdate
        ? { kind: "manual-desktop", id: "desktop", label: "L3 Code" }
        : null;
  // The desktop bridge restarts every server owned by this app in a single install.
  const desktopOwned = new Set(
    desktopRow
      ? connected
          .filter(
            ({ entry }) =>
              entry.target._tag === "PrimaryConnectionTarget" ||
              isDesktopLocalConnectionTarget(entry.target),
          )
          .map(({ environmentId }) => environmentId)
      : [],
  );
  const servers = serverUpdateRows(
    candidates.filter(({ environment }) => !desktopOwned.has(environment.environmentId)),
  );
  const offlineRows: UpdateRow[] = environments
    .filter((environment) => environment.connection.phase !== "connected")
    .map(({ environmentId, label }) => ({
      kind: "unavailable",
      id: `server:${environmentId}`,
      label,
    }));
  const providerRows: UpdateRow[] = providerMachines.flatMap((machine) =>
    machine.candidates.map((candidate) => ({
      kind: "provider",
      id: `provider:${JSON.stringify([machine.environmentId, candidate.instanceId])}`,
      label: `${machine.label} · ${PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver}`,
      version: candidate.versionAdvisory.latestVersion,
      update: async () => {
        const outcome = getProviderUpdateRunOutcome(await updateProvider(machine, candidate), m);
        if (outcome.status === "failed" || (outcome.status === "updated" && outcome.message)) {
          toastManager.add(
            stackedThreadToast({
              type: outcome.status === "failed" ? "error" : "success",
              title:
                outcome.status === "failed"
                  ? m(msg("Provider update failed."))
                  : m(msg("Provider updated")),
              description: outcome.status === "failed" ? outcome.line : outcome.message,
            }),
          );
        }
        return outcome.status === "updated";
      },
    })),
  );
  const confirmsEverything =
    servers.length > 0 ||
    providerRows.length > 0 ||
    (desktopVersion !== null && offlineRows.length > 0);
  const rows = [...(desktopRow ? [desktopRow] : []), ...servers, ...providerRows, ...offlineRows];
  const canCheckServers = refreshableServers.length > 0;

  const showCheckIcon = shouldShowDesktopUpdateCheckIcon({
    isAnimationLatched: isCheckAnimationLatched,
    isChecking: state?.status === "checking" || isCheckingProviders,
    prefersReducedMotion,
  });
  const { iconStatus, showUpdateDetails, showUpdateIconState } = resolveSidebarUpdatePresentation({
    action,
    isDownloading,
    showCheckIcon,
  });
  const idleTooltip =
    !showUpdateDetails && !showCheckIcon
      ? getDesktopUpdateIdleTooltip(state, updatesDenial, messages)
      : null;
  const tooltip = confirmsEverything
    ? gt`Update everything`
    : showUpdateDetails && state
      ? getDesktopUpdateButtonTooltip(state, messages)
      : showCheckIcon
        ? gt`Checking for updates…`
        : (idleTooltip?.title ?? gt`Check for updates`);
  const disabled =
    showCheckIcon ||
    (!confirmsEverything &&
      (showUpdateDetails
        ? isDesktopUpdateButtonDisabled(state) || updatesDenial !== undefined
        : !manualUpdate && !canCheckForUpdate(state) && !canCheckServers));
  const isInteractionDisabled = disabled || isActionPending;
  const showReleaseNotesPopover = shouldUseSidebarUpdateReleaseNotesPopover(
    showUpdateDetails,
    state,
  );

  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [releaseNotesTriggerFocusVisible, setReleaseNotesTriggerFocusVisible] = useState(false);
  // Release notes close when they stop applying, and open when they start
  // applying while the trigger already holds keyboard focus.
  const [releaseNotesShownBefore, setReleaseNotesShownBefore] = useState(showReleaseNotesPopover);
  if (releaseNotesShownBefore !== showReleaseNotesPopover) {
    setReleaseNotesShownBefore(showReleaseNotesPopover);
    setReleaseNotesOpen(showReleaseNotesPopover && releaseNotesTriggerFocusVisible);
  }

  const handleAction = async () => {
    const bridge = window.desktopBridge;
    if (isInteractionDisabled) return;

    if (confirmsEverything) {
      setUpdateDialogOpen(true);
      return;
    }

    if (manualUpdate && bridge) {
      refreshServers();

      void bridge.openExternal(getDesktopUpdateReleaseHistoryUrl());
      return;
    }
    setIsActionPending(true);

    if (action === "download" && bridge) {
      void downloadLocalUpdate(bridge, { notifyDownloaded: true }).finally(() =>
        setIsActionPending(false),
      );
      return;
    }

    if (action === "install" && bridge && state) {
      let confirmed = false;
      try {
        confirmed = await ensureLocalApi().dialogs.confirm(
          getDesktopUpdateInstallConfirmationMessage(state),
          { initialFocus: "confirm" },
        );
      } catch (error) {
        setIsActionPending(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not confirm update`,
            description: thrownErrorMessage(error, m) ?? gt`Update confirmation failed.`,
          }),
        );
        return;
      }
      if (!confirmed) {
        setIsActionPending(false);
        return;
      }
      void installLocalUpdate(bridge).finally(() => setIsActionPending(false));
      return;
    }

    if (!prefersReducedMotion) {
      setIsCheckAnimationLatched(true);
      setCheckAnimationKey((key) => key + 1);
    }
    refreshServers();
    const appCheck =
      bridge && canCheckForUpdate(state)
        ? bridge
            .checkForUpdate()
            .then((result) => {
              if (result.checked) return;
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not check for updates`,
                  description:
                    updatesDenial ??
                    result.state.message ??
                    gt`Automatic updates are not available in this build.`,
                }),
              );
            })
            .catch((error) => {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not check for updates`,
                  description: thrownErrorMessage(error, m) ?? gt`Update check failed.`,
                }),
              );
            })
        : null;
    setIsCheckingProviders(true);
    const providersChecked = checkProviderUpdates().finally(() => setIsCheckingProviders(false));
    void Promise.allSettled([appCheck, providersChecked]).then(() => setIsActionPending(false));
  };

  function refreshServers() {
    for (const { environmentId } of refreshableServers) {
      serverEnvironment.refreshUpdateStatus(appAtomRegistry, environmentId);
    }
  }

  const handleCheckAnimationIteration = () => {
    setIsCheckAnimationLatched(
      shouldContinueDesktopUpdateCheckAnimation({
        isChecking: state?.status === "checking" || isCheckingProviders,
        prefersReducedMotion,
      }),
    );
  };

  const statusIcon = (
    <DesktopUpdateStatusIcon
      key={showCheckIcon ? checkAnimationKey : iconStatus}
      downloadPercent={state?.downloadPercent ?? null}
      isCheckAnimating={showCheckIcon && !prefersReducedMotion}
      onCheckAnimationIteration={handleCheckAnimationIteration}
      status={iconStatus}
    />
  );

  const updateButton = (
    <button
      type="button"
      aria-label={
        !confirmsEverything && idleTooltip?.detail
          ? gt`${{ tooltip }}: ${{ detail: idleTooltip.detail }}`
          : tooltip
      }
      aria-disabled={isInteractionDisabled || undefined}
      className={cn(
        "inline-flex size-8 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
        isInteractionDisabled ? "cursor-not-allowed" : "cursor-pointer",
        showUpdateIconState || confirmsEverything
          ? cn(
              "bg-sidebar-control-surface text-sidebar-foreground",
              !isInteractionDisabled && "hover:bg-sidebar-row-hover",
            )
          : cn(
              "text-(--sidebar-icon-color)",
              !isInteractionDisabled && "hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            ),
        disabled && !showUpdateIconState && "opacity-60",
      )}
      onClick={handleAction}
      onBlur={() => {
        suppressReleaseNotesFocusOpen.current = false;
        setReleaseNotesTriggerFocusVisible(false);
      }}
      onFocus={(event) => {
        const focusVisible = event.currentTarget.matches(":focus-visible");
        setReleaseNotesTriggerFocusVisible(focusVisible);
        if (!showReleaseNotesPopover || !focusVisible) return;
        if (suppressReleaseNotesFocusOpen.current) {
          suppressReleaseNotesFocusOpen.current = false;
          return;
        }
        flushSync(() => releaseNotesPopoverHandle.open(releaseNotesTriggerId));
      }}
      onKeyDown={(event) => {
        if (!showReleaseNotesPopover) return;
        openSidebarUpdateReleaseNotesPopoverOnForwardTab(
          event,
          releaseNotesPopoverHandle,
          releaseNotesTriggerId,
        );
      }}
    >
      {statusIcon}
    </button>
  );

  if (!isElectron && !confirmsEverything && !canCheckServers && !updateDialogOpen) return null;

  return (
    <SidebarMenuItem className="ml-auto shrink-0">
      {refreshableServers.map(({ environmentId, serverConfig }) =>
        managedUpdatesDenial(serverConfig?.managedPolicy) === undefined ? (
          <ServerUpdateStatusRefresh key={environmentId} environmentId={environmentId} />
        ) : null,
      )}
      <UpdateEverythingDialog
        rows={rows}
        open={updateDialogOpen}
        onOpenChange={setUpdateDialogOpen}
      />
      <Popover
        handle={releaseNotesPopoverHandle}
        open={releaseNotesOpen && showReleaseNotesPopover}
        triggerId={releaseNotesTriggerId}
        onOpenChange={(open, details) => {
          if (open && !showReleaseNotesPopover) {
            details.cancel();
            return;
          }
          handleSidebarUpdateReleaseNotesPopoverOpenChange(open, details);
          if (!details.isCanceled) setReleaseNotesOpen(open);
        }}
      >
        <Tooltip disabled={showReleaseNotesPopover}>
          <TooltipTrigger
            id={releaseNotesTriggerId}
            render={
              <PopoverTrigger
                {...(!showReleaseNotesPopover
                  ? {
                      "aria-controls": undefined,
                      "aria-expanded": undefined,
                      "aria-haspopup": undefined,
                    }
                  : {})}
                closeDelay={150}
                handle={releaseNotesPopoverHandle}
                id={releaseNotesTriggerId}
                openOnHover={showReleaseNotesPopover}
                render={updateButton}
              />
            }
          />
          {!showReleaseNotesPopover ? (
            <TooltipPopup
              align="center"
              side="top"
              variant={showUpdateDetails ? "glass" : "default"}
            >
              {!confirmsEverything && idleTooltip?.detail ? (
                <div className="text-left">
                  <div className="font-medium">{idleTooltip.title}</div>
                  <div className="text-muted-foreground">{idleTooltip.detail}</div>
                </div>
              ) : (
                <span className="whitespace-pre-line">{tooltip}</span>
              )}
            </TooltipPopup>
          ) : null}
        </Tooltip>
        {showReleaseNotesPopover && state ? (
          <PopoverPopup
            align="center"
            aria-label={gt`Update release notes`}
            initialFocus={false}
            onKeyDownCapture={(event) => {
              if (
                event.key === "Escape" &&
                releaseNotesPopupRef.current?.contains(document.activeElement)
              ) {
                suppressReleaseNotesFocusOpen.current = true;
              }
            }}
            ref={releaseNotesPopupRef}
            side="top"
            tooltipStyle
          >
            <SidebarUpdateReleaseNotes shell={window.desktopBridge} state={state} />
          </PopoverPopup>
        ) : null}
      </Popover>
    </SidebarMenuItem>
  );
}
