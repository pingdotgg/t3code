import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { desktopDownloadPage } from "@t3tools/shared/cliRelease";
import * as Schema from "effect/Schema";
import { ArrowUpCircleIcon, TriangleAlertIcon } from "lucide-react";
import { getMessages, msg, T, useGT, useMessages } from "gt-react";
import { type ComponentProps, type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { localWaitingServerAtom } from "../../state/localWaitingServer";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import {
  primaryScheduledUpdateAtom,
  primaryServerUpdateStateAtom,
  serverEnvironment,
} from "../../state/server";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  canCheckForUpdate,
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateActionError,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateIdleTooltip,
  getDesktopUpdateInstallConfirmationMessage,
  installDesktopUpdate,
  isDesktopUpdateButtonDisabled,
  manualUpdateGuidance,
  resolveDesktopUpdateButtonAction,
  shouldShowArm64IntelBuildWarning,
} from "../desktopUpdate.logic";
import { showDesktopUpdateDownloadedToast } from "../desktopUpdate.toast";
import { providerUpdateCheckFailedAtom, useCheckProviderUpdates } from "../ProviderUpdatesAction";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Popover,
  PopoverCreateHandle,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../ui/popover";
import { SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  DesktopUpdateStatusIcon,
  type DesktopUpdateStatusIconState,
  shouldContinueDesktopUpdateCheckAnimation,
  shouldShowDesktopUpdateCheckIcon,
} from "./DesktopUpdateStatusIcon";
import { SidebarScheduledUpdates } from "./SidebarScheduledUpdates";
import { SidebarUpdateReleaseNotes } from "./SidebarUpdateReleaseNotes";
import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import {
  isWaitingToRestart,
  type LocalInstallOutcome,
  type UpdateEverythingRun,
  type UpdateRunLocalState,
} from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  saveLocalUpdateResult,
  useUpdateEverythingRun,
} from "./updateEverythingRun";
import { type ReportLocalUpdateError, useUpdateEverything } from "./useUpdateEverything";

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
  showsEverything,
  run,
  isDownloading,
  showCheckIcon,
}: {
  readonly action: ReturnType<typeof resolveDesktopUpdateButtonAction>;
  readonly showsEverything: boolean;
  readonly run: UpdateEverythingRun | null;
  readonly isDownloading: boolean;
  readonly showCheckIcon: boolean;
}) {
  const showUpdateDetails = action !== "none" || showsEverything || run !== null || isDownloading;
  const iconStatus: DesktopUpdateStatusIconState = showCheckIcon
    ? "checking"
    : isDownloading
      ? "downloading"
      : run !== null
        ? run.localVersion !== null && action === "install"
          ? "downloaded"
          : "everything"
        : showsEverything
          ? "everything"
          : action === "install"
            ? "downloaded"
            : action === "download"
              ? "available"
              : "idle";

  return {
    iconStatus,
    showUpdateDetails,
    showUpdateIconState: showUpdateDetails && !showCheckIcon,
  } as const;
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

const toastUpdateError: ReportLocalUpdateError = (title, description) => {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
};

export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  {
    notifyDownloaded,
    reportError = toastUpdateError,
  }: { readonly notifyDownloaded: boolean; readonly reportError?: ReportLocalUpdateError },
): Promise<string | null> {
  try {
    const result = await bridge.downloadUpdate();
    if (result.completed && notifyDownloaded) {
      showDesktopUpdateDownloadedToast(bridge, result.state, await getMessages());
    }
    const actionError = getDesktopUpdateActionError(result);
    if (actionError)
      reportError((await getMessages())(msg("Could not download update")), actionError);
    return result.completed ? getDesktopUpdateDownloadedVersion(result.state) : null;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not start update download")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return null;
  }
}

export async function installLocalUpdate(
  bridge: DesktopBridge,
  expectedVersion: string,
  reportError: ReportLocalUpdateError = toastUpdateError,
  promisedToWait = false,
): Promise<LocalInstallOutcome> {
  // This app's server can be reconnecting by now. Asking it then fails, where the desktop bridge
  // would break the promise and interrupt its threads.
  const environmentId =
    appAtomRegistry.get(localWaitingServerAtom(expectedVersion)) ??
    (promisedToWait ? appAtomRegistry.get(primaryEnvironmentIdAtom) : null);
  if (environmentId === null && promisedToWait) {
    const m = await getMessages();
    reportError(m(msg("Could not install update")), m(msg("Install failed.")));
    return "failed";
  }
  if (environmentId !== null) {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateServer,
      { environmentId, input: { targetVersion: expectedVersion } },
      { reportFailure: false },
    );
    if (result._tag === "Success") return "waiting";
    if (isAtomCommandInterrupted(result)) return "failed";
    const m = await getMessages();
    reportError(
      m(msg("Could not install update")),
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("Install failed.")),
    );
    return "failed";
  }
  try {
    const result = await installDesktopUpdate(bridge, expectedVersion);
    if (result.completed && result.accepted) return "restarting";
    const m = await getMessages();
    const actionError = getDesktopUpdateActionError(result, expectedVersion, m);
    if (actionError) {
      reportError(m(msg("Could not install update")), actionError);
      return "failed";
    }
    return result.accepted ? "restarting" : "failed";
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not install update")),
      thrownErrorMessage(error, m) ?? m(msg("Install failed.")),
    );
    return "failed";
  }
}

export async function confirmAndInstallLocalUpdate(
  bridge: DesktopBridge,
  state: DesktopUpdateState,
) {
  const version = state.downloadedVersion;
  if (!version) return;
  const waits = appAtomRegistry.get(localWaitingServerAtom(version)) !== null;
  const m = await getMessages();
  try {
    const confirmed = await requestConfirmDialog(
      getDesktopUpdateInstallConfirmationMessage(state, m, waits),
      {
        initialFocus: "confirm",
        details:
          state.releaseNotes.length > 0 ? (
            <section aria-label={m(msg("Update release notes"))} className="border-t pt-3">
              <SidebarUpdateReleaseNotes embedded shell={bridge} state={state} />
            </section>
          ) : null,
      },
    );
    if (!confirmed) return;
  } catch (error) {
    toastUpdateError(
      m(msg("Could not confirm update")),
      thrownErrorMessage(error, m) ?? m(msg("Update confirmation failed.")),
    );
    return;
  }
  await installLocalUpdate(bridge, version, toastUpdateError, waits);
}

function ManualUpdateNotice({
  version,
  channel,
}: {
  version: string;
  channel: DesktopUpdateState["channel"];
}) {
  const gt = useGT();
  const messages = useMessages();
  const [dismissed, dismiss] = useLocalStorage("t3code:dismissed-manual-update", "", Schema.String);
  if (dismissed === version) return null;
  const title = gt`Update ${{ version }} available`;
  return (
    <SidebarMenuItem data-sidebar-update="" className="ms-auto shrink-0">
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="warning-outline"
              size="icon-sm-pill"
              aria-label={gt`Manual update required`}
            />
          }
        >
          <ArrowUpCircleIcon />
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" width="md">
          <PopoverTitle>{title}</PopoverTitle>
          <p className="mt-2 text-sm text-muted-foreground">{messages(manualUpdateGuidance)}</p>
          <div className="mt-3 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => dismiss(version)}>
              <T>Dismiss</T>
            </Button>
            <Button
              size="sm"
              onClick={() => void ensureLocalApi().shell.openExternal(desktopDownloadPage(channel))}
            >
              <T>Open downloads</T>
            </Button>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

export function SidebarUpdatePill() {
  return <SidebarUpdateControl />;
}

function SidebarUpdateControl() {
  const state = useDesktopUpdateState();
  const gt = useGT();
  const messages = useMessages();
  // The desktop updates this machine, whose policy the primary environment reports.
  const updatesDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const [isActionPending, setIsActionPending] = useState(false);
  const [providerCheck, setProviderCheck] = useState<"button" | "dialog" | null>(null);
  const isCheckingProviders = providerCheck === "button";
  const [isConfirmingEverything, setIsConfirmingEverything] = useState(false);
  const [checkAnimationKey, setCheckAnimationKey] = useState(0);
  const [releaseNotesPopoverHandle] = useState(() => PopoverCreateHandle());
  const suppressReleaseNotesFocusOpen = useRef(false);
  const releaseNotesPopupRef = useRef<HTMLDivElement>(null);
  const releaseNotesTriggerId = useId();
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const updateStatus = state?.enabled ? state.status : undefined;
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

  // This app's update installs when its server restarts, so it is not offered again meanwhile.
  const waitsToRestart = isWaitingToRestart({
    scheduledUpdate: useAtomValue(primaryScheduledUpdateAtom),
  });
  const restarts = useAtomValue(primaryServerUpdateStateAtom).status === "running";
  const action =
    state && !waitsToRestart && !restarts ? resolveDesktopUpdateButtonAction(state) : "none";
  const isDownloading = state?.status === "downloading";
  const localUpdateVersion =
    state && action !== "none" ? getDesktopUpdateDownloadedVersion(state) : null;
  // A ready installer stays on the version the user confirmed. Only a download refreshes the feed.
  const everything = useUpdateEverything(
    localUpdateVersion,
    undefined,
    isConfirmingEverything && action === "download",
  );
  const scheduledMachines = everything.machines.flatMap(
    ({ environmentId, label, scheduledUpdate }) =>
      scheduledUpdate == null ? [] : [{ environmentId, label, scheduledUpdate }],
  );
  const checkProviderUpdates = useCheckProviderUpdates();
  const providerCheckFailed = useAtomValue(providerUpdateCheckFailedAtom);
  // With nothing else to update, the button still opens the dialog that says why a server is behind.
  const showsRefusalOnly =
    everything.hasRefusedServer && !everything.hasUpdates && action === "none";
  const runsEverything = (everything.hasUpdates || showsRefusalOnly) && !isDownloading;
  // A local update alone still confirms through the dialog when it would leave servers behind.
  const confirmsEverything =
    runsEverything ||
    (localUpdateVersion !== null &&
      !isDownloading &&
      everything.rows.some((row) => row.skipped !== null));
  const run = useUpdateEverythingRun();
  const isRunningEverything = run !== null;
  const showCheckIcon = shouldShowDesktopUpdateCheckIcon({
    isAnimationLatched: isCheckAnimationLatched,
    isChecking: updateStatus === "checking" || isCheckingProviders,
    prefersReducedMotion,
  });
  const { iconStatus, showUpdateDetails, showUpdateIconState } = resolveSidebarUpdatePresentation({
    action,
    showsEverything: runsEverything,
    run,
    isDownloading,
    showCheckIcon,
  });
  const idleTooltip =
    !showUpdateDetails && !showCheckIcon
      ? getDesktopUpdateIdleTooltip(state, updatesDenial, messages)
      : null;
  const tooltip = runsEverything
    ? showsRefusalOnly
      ? gt`Update available`
      : everything.summary
    : showUpdateDetails
      ? state
        ? getDesktopUpdateButtonTooltip(state, messages)
        : gt`Update available`
      : showCheckIcon
        ? gt`Checking for updates…`
        : (idleTooltip?.title ?? gt`Check for updates`);
  const disabled = showCheckIcon
    ? true
    : runsEverything
      ? false
      : showUpdateDetails
        ? isDesktopUpdateButtonDisabled(state)
        : !canCheckForUpdate(state);
  const isInteractionDisabled = disabled || isActionPending || isRunningEverything;
  const showReleaseNotesPopover =
    !isRunningEverything && shouldUseSidebarUpdateReleaseNotesPopover(showUpdateDetails, state);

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
      // A screen reader's press can move focus to the dialog without Base UI closing the popover.
      setReleaseNotesOpen(false);
      setIsConfirmingEverything(true);
      // Machines that still cache an older latest version add their rows while the dialog is open.
      setProviderCheck("dialog");
      // With no app update on offer, a newer build found now adds this app's row too.
      const appCheck =
        bridge && action === "none" && canCheckForUpdate(state)
          ? bridge.checkForUpdate()
          : undefined;
      void Promise.allSettled([appCheck, checkProviderUpdates({ quiet: true })]).then(() =>
        setProviderCheck(null),
      );
      return;
    }

    if (!bridge || !state) return;
    setIsActionPending(true);

    if (action === "download") {
      void downloadLocalUpdate(bridge, { notifyDownloaded: true }).finally(() =>
        setIsActionPending(false),
      );
      return;
    }

    if (action === "install") {
      setReleaseNotesOpen(false);
      void confirmAndInstallLocalUpdate(bridge, state).finally(() => setIsActionPending(false));
      return;
    }

    if (!prefersReducedMotion) {
      setIsCheckAnimationLatched(true);
      setCheckAnimationKey((key) => key + 1);
    }
    const appCheck = bridge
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
            description: thrownErrorMessage(error, messages) ?? gt`Update check failed.`,
          }),
        );
      });
    setProviderCheck("button");
    const providersChecked = checkProviderUpdates().finally(() => setProviderCheck(null));
    void Promise.allSettled([appCheck, providersChecked]).then(() => setIsActionPending(false));
  };

  const runEverything = async () => {
    if (!everything.hasUpdates && localUpdateVersion === null) return;
    const bridge = window.desktopBridge;
    setIsConfirmingEverything(false);
    setIsActionPending(true);
    const result = await settlePromise(() =>
      everything.run({
        ...(bridge && action === "download"
          ? {
              downloadLocal: (reportError) =>
                downloadLocalUpdate(bridge, { notifyDownloaded: false, reportError }),
            }
          : {}),
        ...(bridge && action !== "none"
          ? {
              installLocal: (reportError, version, promisedToWait) =>
                installLocalUpdate(bridge, version, reportError, promisedToWait),
            }
          : {}),
      }),
    );
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update everything`,
          description: thrownErrorMessage(error, messages) ?? gt`An unexpected error occurred.`,
        }),
      );
    }
    setIsActionPending(false);
  };

  const handleCheckAnimationIteration = () => {
    setIsCheckAnimationLatched(
      shouldContinueDesktopUpdateCheckAnimation({
        isChecking: updateStatus === "checking" || isCheckingProviders,
        prefersReducedMotion,
      }),
    );
  };

  const manualVersion =
    state?.status === "manual" && !updatesDenial ? state.availableVersion : null;
  const confirmDialog = (
    <UpdateEverythingDialog
      open={isConfirmingEverything}
      onOpenChange={setIsConfirmingEverything}
      version={everything.version}
      serversOnly={localUpdateVersion === null}
      providerCount={everything.providerCount}
      rows={everything.rows}
      notes={[
        ...(manualVersion
          ? [gt`Update T3 Code to ${{ version: manualVersion }} manually on this machine.`]
          : []),
        ...(everything.uncheckedProvidersNote === null ? [] : [everything.uncheckedProvidersNote]),
      ]}
      releaseNotes={
        localUpdateVersion !== null && state && state.releaseNotes.length > 0 ? (
          <SidebarUpdateReleaseNotes embedded shell={window.desktopBridge} state={state} />
        ) : null
      }
      restarts={everything.restarts}
      checking={providerCheck === "dialog"}
      onConfirm={() => void runEverything()}
    />
  );

  const canRetryUpdateCheck =
    isElectron &&
    state?.enabled === true &&
    (state.status === "error" || providerCheckFailed) &&
    getDesktopUpdateDisabledReason(state, updatesDenial, messages) === null;

  let control: ReactNode = null;
  if (canRetryUpdateCheck || showUpdateDetails || showCheckIcon) {
    const statusIcon = (
      <DesktopUpdateStatusIcon
        key={showCheckIcon ? checkAnimationKey : iconStatus}
        downloadPercent={state?.downloadPercent ?? null}
        isCheckAnimating={showCheckIcon && !prefersReducedMotion}
        onCheckAnimationIteration={handleCheckAnimationIteration}
        status={iconStatus}
      />
    );

    if (run !== null) {
      const local: UpdateRunLocalState =
        run.localVersion === null
          ? null
          : state?.status === "downloading"
            ? { status: "downloading", percent: state.downloadPercent }
            : { status: "waiting" };
      control = (
        <SidebarMenuItem
          data-sidebar-update=""
          className="@container/sidebar-update ms-auto flex min-w-8 flex-1"
        >
          <SidebarUpdateCapsule
            run={run}
            current={everything.machines}
            local={local}
            icon={statusIcon}
            {...(run.localVersion === null &&
            action === "install" &&
            localUpdateVersion !== null &&
            window.desktopBridge
              ? {
                  onRestart: async () => {
                    saveLocalUpdateResult(localUpdateVersion);
                    const outcome = await installLocalUpdate(
                      window.desktopBridge!,
                      localUpdateVersion,
                    );
                    if (outcome === "failed") {
                      clearSavedUpdateEverythingResult();
                    }
                  },
                }
              : {})}
          />
        </SidebarMenuItem>
      );
    } else {
      const updateButton = (
        <button
          type="button"
          aria-label={
            idleTooltip?.detail ? gt`${{ tooltip }}: ${{ detail: idleTooltip.detail }}` : tooltip
          }
          aria-disabled={isInteractionDisabled || undefined}
          className={cn(
            "inline-flex size-8 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
            isInteractionDisabled ? "cursor-not-allowed" : "cursor-pointer",
            showUpdateIconState
              ? cn(
                  "bg-sidebar-control-surface text-sidebar-foreground",
                  !isInteractionDisabled && "hover:bg-sidebar-row-hover",
                )
              : cn(
                  "text-(--sidebar-icon-color)",
                  !isInteractionDisabled &&
                    "hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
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

      control = (
        <SidebarMenuItem
          data-sidebar-update=""
          className="ms-auto shrink-0 [[data-sidebar-update]+&]:ms-0"
        >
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
                  {idleTooltip?.detail ? (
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
  }

  return (
    <>
      {manualVersion && state && !run ? (
        <ManualUpdateNotice version={manualVersion} channel={state.channel} />
      ) : null}
      {scheduledMachines.length > 0 ? (
        <SidebarScheduledUpdates machines={scheduledMachines} />
      ) : null}
      {control}
      {confirmDialog}
    </>
  );
}
