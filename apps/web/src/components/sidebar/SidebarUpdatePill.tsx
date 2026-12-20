import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { type DesktopBridge, type DesktopUpdateState } from "@t3tools/contracts";
import { acceptsSameTrackRelease, desktopDownloadPage } from "@t3tools/shared/cliRelease";
import * as Schema from "effect/Schema";
import { ArrowUpCircleIcon, TriangleAlertIcon } from "lucide-react";
import { getMessages, msg, T, useGT, useMessages } from "gt-react";
import { type ComponentProps, type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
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
import { SidebarUpdateReleaseNotes } from "./SidebarUpdateReleaseNotes";
import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import type { UpdateEverythingRun, UpdateRunLocalState } from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  saveUpdateEverythingResult,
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

type LocalDownloadResult =
  | { readonly status: "downloaded"; readonly version: string | null }
  | { readonly status: "version-changed" | "failed" };

async function downloadLocalUpdateDetailed(
  bridge: DesktopBridge,
  {
    notifyDownloaded,
    reportError = toastUpdateError,
    acceptsVersion,
  }: {
    readonly notifyDownloaded: boolean;
    readonly reportError?: ReportLocalUpdateError;
    readonly acceptsVersion?: (version: string) => boolean;
  },
): Promise<LocalDownloadResult> {
  const m = await getMessages();
  try {
    const result = await bridge.downloadUpdate();
    const version = result.completed
      ? getDesktopUpdateDownloadedVersion(result.state)
      : (result.state.availableVersion ?? result.state.downloadedVersion);
    if (
      acceptsVersion &&
      (result.completed || version !== null) &&
      (version === null || !acceptsVersion(version))
    ) {
      reportError(
        m(msg("Could not update everything")),
        m(msg("The desktop update changed. Review the update again.")),
      );
      return { status: "version-changed" };
    }
    if (result.completed && notifyDownloaded) {
      showDesktopUpdateDownloadedToast(bridge, result.state, m);
    }
    const actionError = getDesktopUpdateActionError(result);
    if (actionError) reportError(m(msg("Could not download update")), actionError);
    else if (!result.completed && acceptsVersion) {
      reportError(m(msg("Could not download update")), m(msg("An unexpected error occurred.")));
    }
    return result.completed ? { status: "downloaded", version } : { status: "failed" };
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not start update download")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return { status: "failed" };
  }
}

export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  {
    notifyDownloaded,
    reportError = toastUpdateError,
    acceptsVersion,
  }: {
    readonly notifyDownloaded: boolean;
    readonly reportError?: ReportLocalUpdateError;
    readonly acceptsVersion?: (version: string) => boolean;
  },
): Promise<string | null> {
  const result = await downloadLocalUpdateDetailed(bridge, {
    notifyDownloaded,
    reportError,
    ...(acceptsVersion === undefined ? {} : { acceptsVersion }),
  });
  return result.status === "downloaded" ? result.version : null;
}

export async function installLocalUpdate(
  bridge: DesktopBridge,
  expectedVersion: string,
  reportError: ReportLocalUpdateError = toastUpdateError,
  { minimumVersion }: { readonly minimumVersion?: string } = {},
): Promise<boolean> {
  const m = await getMessages();
  try {
    let result = await installDesktopUpdate(bridge, expectedVersion, minimumVersion);
    if (
      minimumVersion !== undefined &&
      !result.accepted &&
      resolveDesktopUpdateButtonAction(result.state) === "download"
    ) {
      const acceptsVersion = (version: string) => acceptsSameTrackRelease(version, minimumVersion);
      const offer = result.state.availableVersion;
      if (offer === null || !acceptsVersion(offer)) {
        reportError(
          m(msg("Could not install update")),
          m(msg("The desktop update changed. Review the update again.")),
        );
        return false;
      }
      const download = await downloadLocalUpdateDetailed(bridge, {
        notifyDownloaded: false,
        reportError,
        acceptsVersion,
      });
      if (download.status !== "downloaded" || download.version === null) return false;
      result = await installDesktopUpdate(bridge, download.version, minimumVersion);
    }
    if (result.completed && result.accepted) return true;
    if (minimumVersion !== undefined && !result.accepted) {
      const downloaded = result.state.downloadedVersion;
      if (
        result.state.status === "up-to-date" ||
        (downloaded !== null && !acceptsSameTrackRelease(downloaded, minimumVersion))
      ) {
        reportError(
          m(msg("Could not install update")),
          m(msg("The desktop update changed. Review the update again.")),
        );
        return false;
      }
    }
    const actionError = getDesktopUpdateActionError(result, expectedVersion, m);
    if (actionError) {
      reportError(m(msg("Could not install update")), actionError);
      return false;
    }
    return result.accepted;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not install update")),
      thrownErrorMessage(error, m) ?? m(msg("Install failed.")),
    );
    return false;
  }
}

export async function confirmAndInstallLocalUpdate(
  bridge: DesktopBridge,
  state: DesktopUpdateState,
) {
  const version = state.downloadedVersion;
  if (!version) return;
  const m = await getMessages();
  try {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      getDesktopUpdateInstallConfirmationMessage(state, m),
      { initialFocus: "confirm" },
    );
    if (!confirmed) return;
  } catch (error) {
    toastUpdateError(
      m(msg("Could not confirm update")),
      thrownErrorMessage(error, m) ?? m(msg("Update confirmation failed.")),
    );
    return;
  }
  await installLocalUpdate(bridge, version);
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
              size="icon-sm"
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

export function SidebarUpdatePill({
  placement = "both",
}: {
  /** `footer`: bottom toolbar icon or active-run capsule; `both`: standalone default. */
  readonly placement?: "footer" | "both";
} = {}) {
  return <SidebarUpdateControl placement={placement} />;
}

function SidebarUpdateControl({ placement }: { readonly placement: "footer" | "both" }) {
  const state = useDesktopUpdateState();
  const gt = useGT();
  const messages = useMessages();
  // The desktop updates this machine, whose policy the primary environment reports.
  const updatesDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const [isActionPending, setIsActionPending] = useState(false);
  const [providerCheck, setProviderCheck] = useState<"button" | "dialog" | null>(null);
  const isCheckingProviders = providerCheck === "button";
  const [isConfirmingEverything, setIsConfirmingEverything] = useState(false);
  const [isCheckingAppVersion, setIsCheckingAppVersion] = useState(false);
  const appCheckRef = useRef<Promise<unknown> | null>(null);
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

  const action = state ? resolveDesktopUpdateButtonAction(state) : "none";
  const isDownloading = state?.status === "downloading";
  const localUpdateVersion =
    state && action !== "none" ? getDesktopUpdateDownloadedVersion(state) : null;
  // A ready installer stays on the version the user confirmed. Only a download refreshes the feed.
  const everything = useUpdateEverything(localUpdateVersion, undefined);
  const checkProviderUpdates = useCheckProviderUpdates();
  const providerCheckFailed = useAtomValue(providerUpdateCheckFailedAtom);
  const runsEverything = everything.hasUpdates && !isDownloading;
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
    ? everything.summary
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
  const appVersionPending = isCheckingAppVersion || state?.status === "checking";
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
      setIsConfirmingEverything(true);
      // Machines that still cache an older latest version add their rows while the dialog is open.
      setProviderCheck("dialog");
      // Use the updater's configured feed, which may be a fork or a managed mirror.
      if (
        bridge &&
        action !== "install" &&
        canCheckForUpdate(state) &&
        appCheckRef.current === null
      ) {
        setIsCheckingAppVersion(true);
        appCheckRef.current = bridge.checkForUpdate().finally(() => {
          appCheckRef.current = null;
          setIsCheckingAppVersion(false);
        });
      }
      void Promise.allSettled([appCheckRef.current, checkProviderUpdates({ quiet: true })]).then(
        () => setProviderCheck(null),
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
    if (appVersionPending || (!everything.hasUpdates && localUpdateVersion === null)) return;
    const bridge = window.desktopBridge;
    setIsConfirmingEverything(false);
    setIsActionPending(true);
    const result = await settlePromise(async () => {
      const downloadErrors: Parameters<ReportLocalUpdateError>[] = [];
      const download =
        bridge && localUpdateVersion !== null && action === "download"
          ? await downloadLocalUpdateDetailed(bridge, {
              notifyDownloaded: false,
              acceptsVersion: (version) => version === localUpdateVersion,
              reportError: (...error) => downloadErrors.push(error),
            })
          : null;
      await everything.run({
        ...(download === null
          ? {}
          : {
              downloadLocal: async (reportError) => {
                for (const error of downloadErrors) reportError(...error);
                return download.status === "downloaded" ? download.version : null;
              },
            }),
        skipVersionDependentServers: download?.status === "version-changed",
        ...(bridge && localUpdateVersion !== null
          ? {
              installLocal: (reportError, version) =>
                installLocalUpdate(bridge, version, reportError, {
                  minimumVersion: localUpdateVersion,
                }),
            }
          : {}),
      });
    });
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

  const popoverSide = placement === "footer" ? "top" : "bottom";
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
        ...(everything.rows.some((row) => row.app === "desktop-app")
          ? [gt`Remote desktop apps use their configured release sources.`]
          : []),
      ]}
      restarts={everything.restarts}
      checking={providerCheck === "dialog"}
      disabledReason={appVersionPending ? gt`Checking for updates…` : null}
      onConfirm={() => void runEverything()}
    />
  );

  const canRetryUpdateCheck =
    isElectron &&
    state?.enabled === true &&
    (state.status === "error" || providerCheckFailed) &&
    getDesktopUpdateDisabledReason(state, updatesDenial, messages) === null;

  let control: ReactNode = null;
  if (
    canRetryUpdateCheck ||
    (showUpdateDetails && (isElectron || runsEverything || isRunningEverything)) ||
    (showCheckIcon && isElectron)
  ) {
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
        <div
          key="capsule"
          data-sidebar-update=""
          data-sidebar-update-capsule=""
          className="@container/sidebar-update ml-auto flex min-w-8 flex-1"
        >
          <SidebarUpdateCapsule
            run={run}
            current={everything.machines}
            local={local}
            icon={statusIcon}
            popoverSide={popoverSide}
            popoverAlign={placement === "footer" ? "end" : "start"}
            {...(run.localVersion === null &&
            action === "install" &&
            localUpdateVersion !== null &&
            window.desktopBridge
              ? {
                  onRestart: async () => {
                    saveUpdateEverythingResult({
                      localVersion: localUpdateVersion,
                      updatedServers: 0,
                      updatedProviders: 0,
                      failures: [],
                      restarting: [],
                    });
                    if (!(await installLocalUpdate(window.desktopBridge!, localUpdateVersion))) {
                      clearSavedUpdateEverythingResult();
                    }
                  },
                }
              : {})}
          />
        </div>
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
            "relative inline-flex size-8 items-center justify-center rounded-(--control-radius) outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
            isInteractionDisabled ? "cursor-not-allowed" : "cursor-pointer",
            showUpdateIconState
              ? cn(
                  isDownloading ? "text-(--sidebar-icon-color)" : "text-sidebar-foreground",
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
            releaseNotesPopoverHandle.open(releaseNotesTriggerId);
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
          {showUpdateIconState && !isDownloading ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
            />
          ) : null}
        </button>
      );

      control = (
        <div
          key="button"
          data-sidebar-update=""
          className="ml-auto shrink-0 [[data-sidebar-update]+&]:ml-0"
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
                  side={popoverSide}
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
                side={popoverSide}
                tooltipStyle
              >
                <SidebarUpdateReleaseNotes shell={window.desktopBridge} state={state} />
              </PopoverPopup>
            ) : null}
          </Popover>
        </div>
      );
    }
  }

  return (
    <>
      {manualVersion && state && !run ? (
        <ManualUpdateNotice version={manualVersion} channel={state.channel} />
      ) : null}
      {control}
      {confirmDialog}
    </>
  );
}
