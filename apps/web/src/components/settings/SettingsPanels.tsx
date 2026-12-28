import { ChatWidthPreview, DiffLayoutPreview, FinishedStepMarksPreview } from "./LayoutPreviews";
import { NotificationRows } from "./NotificationRows";
import { SettingsEnvironmentPicker } from "./SettingsScopeSentence";
import { scopedIdleCompaction } from "@t3tools/client-runtime/provider-advanced";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useAtomValue } from "@effect/atom-react";
import { TelemetrySettings } from "./TelemetrySettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import {
  DEFAULT_NAVIGATION_POSITION,
  DEFAULT_PAGE_STYLE,
  useNavigationPosition,
  usePageStyle,
} from "../../workspaceLayoutPreference";
import {
  DEFAULT_RESIZE_IMAGE_ATTACHMENTS,
  useResizeImageAttachments,
} from "../../hooks/useResizeImageAttachments";
import { PRIVACY_POLICY_URL } from "../../legalLinks";
import { msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  AgentFeedbackMode,
  IDLE_COMPACTION_MODES,
  globalIdleCompaction,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  ScreenReaderAnnouncements,
  ToolCallVisibility,
  type IdleCompactionMode,
  type ResponseStreamingMode,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import {
  managedUpdatesDenial,
  managedUpdatesMessage,
} from "@t3tools/client-runtime/contract-labels";
import { desktopDownloadPage, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";
import { HOSTED_APP_CHANNEL, HOSTED_APP_CHANNEL_LABEL } from "../../branding";
import { AboutApps, BetterT3Section } from "./AboutApps";
import { CliCommandSettingsRow } from "./CliCommandSettingsRow";
import { MobileAppSettingsRow } from "./MobileAppSettingsRow";
import {
  canCheckForUpdate,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  isDesktopUpdateButtonDisabled,
  manualUpdateGuidance,
  resolveDesktopUpdateButtonAction,
} from "../../components/desktopUpdate.logic";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { isElectron } from "../../env";
import { buildHostedChannelSelectionUrl, type HostedAppChannel } from "../../hostedPairing";
import {
  readAppearanceModePreference,
  readThemeHalves,
  readThemePreference,
  useTheme,
} from "../../hooks/useTheme";
import { mergeEnvironmentSettings, useClientSettings } from "../../hooks/useSettings";
import { DEFAULT_THEME_ID } from "../../themePalette";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { EmbeddedEnvironmentScope, useSettingsScope } from "./SettingsScopeContext";
import { localSidebarRowLayoutSetAt } from "../../hooks/useDefaultTheme";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { ThreadTitleInstructionsSettings } from "./ThreadTitleInstructionsSettings";
import { SnoozePresetsRow, sameSnoozePresets } from "./SnoozePresetsSettings";
import { useDesktopUpdateState, useRunningAppVersion } from "../../state/desktopUpdate";
import { managedTelemetryOffMessage, usePrimaryManagedPolicy } from "../../state/managedPolicy";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../modelSelection";
import { useTextGenerationTargets } from "../../textGenerators";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import { isDefaultSidebarRowLayout, resolveSidebarRowLayout } from "../sidebar/sidebarRowLayout";
import {
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
} from "../chat/threadDetailsItems";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsCheckboxMenu } from "./SettingsCheckboxMenu";
import { isMacPlatform } from "../../lib/utils";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { ScopedSwitch } from "./ScopedSwitch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  autoSettleDaysField,
  cancelAutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  failAutoSettleDaysField,
  getChangedBrowserSettingLabels,
  getChangedTypographySettingLabels,
  hasChangedBackgroundActivitySettings,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { nativeLanguageName, SYSTEM_LANGUAGE } from "@t3tools/client-runtime/locales";
import { SUPPORTED_LOCALES } from "../../i18n/locales";
import { BackgroundActivitySettingsRow } from "./BackgroundActivitySettings";
import { BrowserLinkTargetSetting, PullRequestLinksOpenInAppSetting } from "./IntegrationsSettings";
import { DeviceSelectRow, DeviceSwitchRow } from "./SettingsFields";
import { ReviewGuideSettings, SourceControlWriterModelRow } from "./SourceControlWritingSettings";
import { TelemetryExportSettings } from "./TelemetryExportSettings";
import { MachineTextGenerators } from "./TextGeneratorsSettings";
import { ThreadDetailsItemsRow } from "./ThreadDetailsItemsRow";
import { StorageCleanupSections } from "./StorageSettings";
import { UpdateTrackSwitchDialog } from "./UpdateTrackSwitchDialog";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentSessionStatesAtom, useEnvironmentsWithScope } from "~/state/session";
import { useCheckProviderUpdates } from "../ProviderUpdatesAction";
import { canUpdateServer } from "../ServerUpdateAction";
import { confirmAndInstallLocalUpdate, downloadLocalUpdate } from "../sidebar/SidebarUpdatePill";
import { useUpdateEverythingRun } from "../sidebar/updateEverythingRun";
import { awaitsTrackSwitch, channelSwitchLabel } from "../sidebar/updateEverything.logic";
import { isHostedByThisApp } from "../sidebar/useUpdateEverything";

const RESPONSE_STREAMING_MODE_LABELS: Record<ResponseStreamingMode, string> = {
  turn: msg("Full response"),
  paragraph: msg("By paragraph"),
};

const RESPONSE_STREAMING_MODE_DESCRIPTIONS: Record<ResponseStreamingMode, string> = {
  turn: msg("Text appears once the agent finishes its turn."),
  paragraph: msg("Each paragraph or code block appears as soon as it is complete."),
};

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");
function AboutVersionSection() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const updateState = useDesktopUpdateState();
  const appVersion = useRunningAppVersion();
  const [switchChannel, setSwitchChannel] = useState<DesktopUpdateChannel | null>(null);
  const [isUpdateActionPending, setIsUpdateActionPending] = useState(false);
  const { environments } = useEnvironments();
  const sessionStates = useAtomValue(
    environmentSessionStatesAtom(
      environmentIdsKey(environments.map(({ environmentId }) => environmentId)),
    ),
  );
  // A second run would replace the first run's progress and local download.
  const updateRun = useUpdateEverythingRun();
  const checkProviderUpdates = useCheckProviderUpdates();

  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const selectedUpdateChannel = updateState?.channel ?? "latest";
  // The desktop updates this machine, whose policy the primary environment reports.
  const primaryPolicy = usePrimaryManagedPolicy();
  const updatesDenial = hasDesktopBridge
    ? managedUpdatesDenial(primaryPolicy, messages)
    : undefined;
  const nightlyDeniedBy =
    hasDesktopBridge && primaryPolicy?.limits?.updates?.allowNightly === false
      ? primaryPolicy.organization
      : undefined;
  const selectedHostedAppChannel = hasDesktopBridge ? null : HOSTED_APP_CHANNEL;
  // A switch that failed part way leaves this app or a server on the other track.
  // With its updater off, a switch cannot move this app, so it is not counted.
  const appOffTrack =
    updateState?.enabled !== false && desktopUpdateChannelOf(appVersion) !== selectedUpdateChannel;
  const unswitchedMachines =
    (appOffTrack ? 1 : 0) +
    environments.filter(
      (environment, index) =>
        environment.connection.phase === "connected" &&
        canUpdateServer(sessionStates[index]!) &&
        awaitsTrackSwitch(
          {
            serverConfig: environment.serverConfig,
            hostedByThisApp: isHostedByThisApp(environment),
          },
          selectedUpdateChannel,
          messages,
        ),
    ).length;

  const handleButtonClick = async () => {
    const bridge = window.desktopBridge;
    if (!bridge) return;

    const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";

    if (action === "download") {
      void downloadLocalUpdate(bridge, { notifyDownloaded: false });
      return;
    }

    if (action === "install" && updateState) {
      if (isUpdateActionPending) return;
      setIsUpdateActionPending(true);
      void confirmAndInstallLocalUpdate(bridge, updateState).finally(() =>
        setIsUpdateActionPending(false),
      );
      return;
    }

    if (typeof bridge.checkForUpdate !== "function") return;
    void checkProviderUpdates();
    void bridge
      .checkForUpdate()
      .then((result) => {
        if (!result.checked) {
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
        }
      })
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not check for updates`,
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, messages) ?? error.message)
                : gt`Update check failed.`,
          }),
        );
      });
  };

  const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";
  const disabledReason = getDesktopUpdateDisabledReason(updateState, updatesDenial, messages);
  const buttonTooltip =
    action === "none" && disabledReason !== null
      ? null
      : updateState
        ? getDesktopUpdateButtonTooltip(updateState, messages)
        : null;
  const buttonDisabled =
    action === "none"
      ? !canCheckForUpdate(updateState)
      : isDesktopUpdateButtonDisabled(updateState);

  const actionLabel: Record<string, string> = { download: gt`Download`, install: gt`Install` };
  const statusLabel: Record<string, string> = {
    checking: gt`Checking…`,
    downloading: gt`Downloading…`,
    // Off its track, "up to date" only means no switch is pending; Review moves it.
    ...(appOffTrack ? {} : { "up-to-date": gt`Up to date` }),
  };
  const buttonLabel =
    actionLabel[action] ?? statusLabel[updateState?.status ?? ""] ?? gt`Check for updates`;
  const description =
    updateState?.status === "manual" && updateState.availableVersion && !updatesDenial ? (
      <>
        {gt`Update ${{ version: updateState.availableVersion }} available`}.{" "}
        {messages(manualUpdateGuidance)}{" "}
        <Button
          size="xs"
          variant="link"
          onClick={() =>
            void ensureLocalApi().shell.openExternal(desktopDownloadPage(updateState.channel))
          }
        >
          <T>Open downloads</T>
        </Button>
      </>
    ) : updateState?.enabled === false && disabledReason === null ? (
      messages(manualUpdateGuidance)
    ) : action === "download" || action === "install" ? (
      gt`Update available.`
    ) : (
      disabledReason
    );

  return (
    <>
      <div className="pb-4">
        <AboutApps
          id={setting("app-version").id}
          updateNote={description}
          updateAction={
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={buttonDisabled || isUpdateActionPending}
                    onClick={handleButtonClick}
                  >
                    {buttonLabel}
                  </Button>
                }
              />
              {buttonTooltip ? <TooltipPopup>{buttonTooltip}</TooltipPopup> : null}
            </Tooltip>
          }
        />
      </div>
      {hasDesktopBridge ? (
        <SettingsRow
          {...setting("update-track")}
          description={
            nightlyDeniedBy !== undefined ? (
              selectedUpdateChannel === "nightly" ? (
                gt`${{ policy: managedUpdatesMessage(nightlyDeniedBy, messages) }} Nightly builds are not available; switch to Stable to keep getting updates.`
              ) : (
                gt`${{ policy: managedUpdatesMessage(nightlyDeniedBy, messages) }} Nightly builds are not available.`
              )
            ) : unswitchedMachines > 0 ? (
              <>
                {gt`${plural(
                  { count: unswitchedMachines },
                  {
                    one: part`${{ count: unswitchedMachines }} machine still runs ${{
                      track: channelSwitchLabel(
                        selectedUpdateChannel === "nightly" ? "latest" : "nightly",
                        messages,
                      ),
                    }}.`,
                    other: part`${{ count: unswitchedMachines }} machines still run ${{
                      track: channelSwitchLabel(
                        selectedUpdateChannel === "nightly" ? "latest" : "nightly",
                        messages,
                      ),
                    }}.`,
                  },
                )}`}{" "}
                {/* The dialog moves what it can and says why it skips the rest. */}
                <Button
                  size="xs"
                  variant="link"
                  disabled={updateRun !== null}
                  onClick={() => setSwitchChannel(selectedUpdateChannel)}
                >
                  <T>Review</T>
                </Button>
              </>
            ) : (
              gt`Moves this app and every connected machine that can follow.`
            )
          }
          managed={updatesDenial}
          control={
            <Select
              value={selectedUpdateChannel}
              onValueChange={(value) => {
                if (value !== selectedUpdateChannel) {
                  setSwitchChannel(value as DesktopUpdateChannel);
                }
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt`Update track`}
                disabled={switchChannel !== null || updateRun !== null}
              >
                <SelectValue>{channelSwitchLabel(selectedUpdateChannel, messages)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="latest">
                  <T>Stable</T>
                </SelectItem>
                <SelectItem
                  value="nightly"
                  disabled={nightlyDeniedBy !== undefined && selectedUpdateChannel !== "nightly"}
                >
                  <T>Nightly</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : selectedHostedAppChannel ? (
        <SettingsRow
          {...setting("update-track")}
          description={gt`Nightly gets changes first. Latest is steadier.`}
          control={
            <Select
              value={selectedHostedAppChannel}
              onValueChange={(value) => {
                if (value === selectedHostedAppChannel) return;
                window.location.assign(
                  buildHostedChannelSelectionUrl({ channel: value as HostedAppChannel }),
                );
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Update track`}>
                <SelectValue>{HOSTED_APP_CHANNEL_LABEL}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="latest">
                  <T>Latest</T>
                </SelectItem>
                <SelectItem value="nightly">
                  <T>Nightly</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      {hasDesktopBridge ? <CliCommandSettingsRow /> : null}
      {switchChannel === null ? null : (
        <UpdateTrackSwitchDialog channel={switchChannel} onClose={() => setSwitchChannel(null)} />
      )}
    </>
  );
}

function useSettingsRestore(onRestored?: () => void) {
  const messages = useMessages();
  const gt = useGT();
  const [pageStyle, setPageStyle] = usePageStyle();
  const [navigationPosition, setNavigationPosition] = useNavigationPosition();
  const [hiddenNavigationEntries, setHiddenNavigationEntries] = useHiddenNavigationEntries();
  const [resizeImageAttachments, setResizeImageAttachments] = useResizeImageAttachments();
  const {
    theme,
    setTheme,
    followSystem,
    setFollowSystem,
    setThemeHalf,
    clearThemeHalves,
    themeHalves,
  } = useTheme();
  const { connectedEnvironments } = useSettingsScope();
  const clientSettings = useClientSettings();
  const updateSettings = useUpdateScopedSettings();

  const labelsOf = (settings: UnifiedSettings) => [
    ...(hiddenNavigationEntries.length > 0 ? [gt`Navigation entries`] : []),
    ...(pageStyle !== DEFAULT_PAGE_STYLE ? [gt`Page`] : []),
    ...(navigationPosition !== DEFAULT_NAVIGATION_POSITION ? [gt`Navigation`] : []),
    ...(theme !== DEFAULT_THEME_ID ? [gt`Theme`] : []),
    ...(!followSystem ? [gt`Follow system`] : []),
    ...(themeHalves !== null ? [gt`Theme mix`] : []),
    ...(settings.appearanceContrast !== DEFAULT_UNIFIED_SETTINGS.appearanceContrast
      ? [gt`Contrast`]
      : []),
    ...(settings.glassOpacity !== DEFAULT_UNIFIED_SETTINGS.glassOpacity ? [gt`Glass opacity`] : []),
    ...(settings.diffColorScheme !== DEFAULT_UNIFIED_SETTINGS.diffColorScheme
      ? [gt`Diff colors`]
      : []),
    ...(settings.chatWidth !== DEFAULT_UNIFIED_SETTINGS.chatWidth ? [gt`Chat width`] : []),
    ...(settings.htmlPreviewWidth !== DEFAULT_UNIFIED_SETTINGS.htmlPreviewWidth
      ? [gt`HTML preview width`]
      : []),
    ...(settings.effortDisplay !== DEFAULT_UNIFIED_SETTINGS.effortDisplay
      ? [gt`Effort display`]
      : []),
    ...(settings.mathRenderingEnabled !== DEFAULT_UNIFIED_SETTINGS.mathRenderingEnabled
      ? [gt`Render math`]
      : []),
    ...(settings.panelAnimationDurationMs !== DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs
      ? [gt`Panel animations`]
      : []),
    ...(settings.environmentIdentificationMode !==
    DEFAULT_UNIFIED_SETTINGS.environmentIdentificationMode
      ? [gt`Environment identification`]
      : []),
    ...(settings.language !== DEFAULT_UNIFIED_SETTINGS.language ? [gt`Language`] : []),
    ...(settings.usageDither !== DEFAULT_UNIFIED_SETTINGS.usageDither ? [gt`Dithering`] : []),
    ...(settings.usageLimitsShowUsed ? [gt`Show usage consumed`] : []),
    ...(settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat
      ? [gt`Time format`]
      : []),
    ...(settings.notificationMode !== DEFAULT_UNIFIED_SETTINGS.notificationMode
      ? [gt`Thread notifications`]
      : []),
    ...(settings.notificationsOnlyWhenNeeded !==
    DEFAULT_UNIFIED_SETTINGS.notificationsOnlyWhenNeeded
      ? [gt`Only when a thread needs you`]
      : []),
    ...(isElectron && !settings.hostRequestNotificationsEnabled
      ? [gt`T3 Connect join requests`]
      : []),
    ...(settings.inAppNotificationsEnabled !== DEFAULT_UNIFIED_SETTINGS.inAppNotificationsEnabled
      ? [gt`In-app notifications`]
      : []),
    ...(settings.sidebarProjectGroupingMode !== DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode
      ? [gt`Project Grouping`]
      : []),
    ...(settings.sidebarProjectSortOrder !== DEFAULT_UNIFIED_SETTINGS.sidebarProjectSortOrder
      ? [gt`Project order`]
      : []),
    ...(settings.sidebarWorkingShelfEnabled !== DEFAULT_UNIFIED_SETTINGS.sidebarWorkingShelfEnabled
      ? [gt`Working section`]
      : []),
    ...(settings.sidebarAutoSettleAfterDays !== DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays
      ? [gt`Auto-settle inactive threads`]
      : []),
    ...(settings.sidebarAutoSettleKeepPullRequests !==
    DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleKeepPullRequests
      ? [gt`Keep threads with a PR`]
      : []),
    ...(settings.sidebarAutoSettleOnMerge !== DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge
      ? [gt`Auto-settle merged threads`]
      : []),
    ...(settings.autoResumeLimitedThreads !== DEFAULT_UNIFIED_SETTINGS.autoResumeLimitedThreads
      ? [gt`Resume after usage limits`]
      : []),
    ...(settings.snoozeLimitedThreads !== DEFAULT_UNIFIED_SETTINGS.snoozeLimitedThreads
      ? [gt`Snooze until limits reset`]
      : []),
    ...(!sameSnoozePresets(settings.snoozePresets, DEFAULT_UNIFIED_SETTINGS.snoozePresets)
      ? [gt`Snooze options`]
      : []),
    ...(settings.wordWrap !== DEFAULT_UNIFIED_SETTINGS.wordWrap ? [gt`Word wrap`] : []),
    ...(settings.sharedPanelWidth !== DEFAULT_UNIFIED_SETTINGS.sharedPanelWidth
      ? [gt`Shared panel width`]
      : []),
    ...getChangedTypographySettingLabels(settings, messages),
    ...(!isDefaultSidebarRowLayout(resolveSidebarRowLayout(settings.sidebarRowLayout))
      ? [gt`Sidebar thread rows`]
      : []),
    ...(!isDefaultThreadDetailsVisibility(resolveThreadDetailsVisibility(settings)) ||
    !isDefaultThreadDetailsOrder(resolveThreadDetailsOrder(settings))
      ? [gt`Thread details`]
      : []),
    ...(settings.diffFilesCollapsed !== DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed
      ? [gt`Default diff file state`]
      : []),
    ...(settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace
      ? [gt`Diff whitespace changes`]
      : []),
    ...(settings.diffLayout !== DEFAULT_UNIFIED_SETTINGS.diffLayout ? [gt`Diff layout`] : []),
    ...(settings.proactivePanelsEnabled !== DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled
      ? [gt`Open subagents, pull requests, and changes panels proactively`]
      : []),
    ...(settings.showSkillsInSlashMenu !== DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu
      ? [gt`Show skills in slash menu`]
      : []),
    ...(settings.composerRichTextEnabled !== DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled
      ? [gt`Rich text composer`]
      : []),
    ...(settings.sendShortcut !== DEFAULT_UNIFIED_SETTINGS.sendShortcut ? [gt`Send shortcut`] : []),
    ...(resizeImageAttachments !== DEFAULT_RESIZE_IMAGE_ATTACHMENTS
      ? [gt`Resize image attachments`]
      : []),
    ...(settings.followUpBehavior !== DEFAULT_UNIFIED_SETTINGS.followUpBehavior
      ? [gt`Follow-up behavior`]
      : []),
    ...(settings.sideThreadOpenTarget !== DEFAULT_UNIFIED_SETTINGS.sideThreadOpenTarget
      ? [gt`Open subagents and side chats in`]
      : []),
    ...(settings.fileLinkOpenTarget !== DEFAULT_UNIFIED_SETTINGS.fileLinkOpenTarget
      ? [gt`Open file links in`]
      : []),
    ...(settings.toolCallVisibility !== DEFAULT_UNIFIED_SETTINGS.toolCallVisibility
      ? [gt`Tool calls in chat`]
      : []),
    ...(settings.finishedStepMarks !== DEFAULT_UNIFIED_SETTINGS.finishedStepMarks
      ? [gt`Finished step marks`]
      : []),
    ...(settings.openThreadsAtLastUserMessage !==
    DEFAULT_UNIFIED_SETTINGS.openThreadsAtLastUserMessage
      ? [gt`Open threads at your last message`]
      : []),
    ...(settings.screenReaderAnnouncements !== DEFAULT_UNIFIED_SETTINGS.screenReaderAnnouncements
      ? [gt`Screen reader announcements`]
      : []),
    ...(settings.screenReaderWindowTitle !== DEFAULT_UNIFIED_SETTINGS.screenReaderWindowTitle
      ? [gt`Screen reader window title`]
      : []),
    ...(settings.responseStreamingMode !== DEFAULT_UNIFIED_SETTINGS.responseStreamingMode
      ? [gt`Response streaming`]
      : []),
    ...(settings.enableProviderUpdateChecks !== DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks
      ? [gt`Provider update checks`]
      : []),
    ...(settings.continueThreadsAfterServerUpdate !==
    DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate
      ? [gt`Continue threads after restarts`]
      : []),
    ...(hasChangedBackgroundActivitySettings(settings) ? [gt`Background activity`] : []),
    ...(settings.keepAwakeWhileAgentsWork !== DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork
      ? [gt`Keep awake while agents work`]
      : []),
    ...(settings.defaultThreadEnvMode !== DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode
      ? [gt`New thread mode`]
      : []),
    ...(settings.newWorktreesStartFromOrigin !==
    DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin
      ? [gt`New worktrees start from remote`]
      : []),
    ...(settings.addProjectBaseDirectory !== DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory
      ? [gt`Add project base directory`]
      : []),
    ...(settings.ghqCloneLayout !== DEFAULT_UNIFIED_SETTINGS.ghqCloneLayout
      ? [gt`Clone into host folders`]
      : []),
    ...(settings.confirmThreadUnpin !== DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin
      ? [gt`Unpin confirmation`]
      : []),
    ...(settings.confirmThreadArchive !== DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive
      ? [gt`Archive confirmation`]
      : []),
    ...(settings.confirmTerminalClose !== DEFAULT_UNIFIED_SETTINGS.confirmTerminalClose
      ? [gt`Terminal close confirmation`]
      : []),
    ...(settings.confirmThreadDelete !== DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete
      ? [gt`Delete confirmation`]
      : []),
    ...(settings.confirmQuit !== DEFAULT_UNIFIED_SETTINGS.confirmQuit ? [gt`Quit shortcut`] : []),
    ...(!Equal.equals(
      settings.textGenerationModelSelection ?? null,
      DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
    )
      ? [gt`Text generation model`]
      : []),
    ...(settings.threadTitleInstructions !== DEFAULT_UNIFIED_SETTINGS.threadTitleInstructions
      ? [gt`Thread title instructions`]
      : []),
    ...getChangedBrowserSettingLabels(settings, messages),
    ...(settings.enableAgentBrowserAccess !== DEFAULT_UNIFIED_SETTINGS.enableAgentBrowserAccess
      ? [gt`Agent browser access`]
      : []),
  ];
  const deviceLabels = labelsOf(mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, clientSettings));
  // The reset reaches every connected environment, so each one's own changes are listed.
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const environmentDifferences = connectedEnvironments.flatMap((environment) => {
    const settings = environment.serverConfig?.settings;
    if (!settings) return [];
    const labels = labelsOf(mergeEnvironmentSettings(settings, clientSettings)).filter(
      (label) => !deviceLabels.includes(label),
    );
    return labels.length > 0
      ? [{ name: environment.label, labels, writable: writableIds.has(environment.environmentId) }]
      : [];
  });
  const environmentChanges = environmentDifferences.filter(({ writable }) => writable);
  const keptOn = environmentDifferences
    .filter(({ writable }) => !writable)
    .map(({ name }) => name)
    .join(", ");
  const changedSettingLabels = [
    ...new Set([...deviceLabels, ...environmentChanges.flatMap(({ labels }) => labels)]),
  ];

  const restoreDefaults = async () => {
    if (changedSettingLabels.length === 0) return;
    const api = readLocalApi();
    const confirmed = await (api ?? ensureLocalApi()).dialogs.confirm(
      [
        gt`Restore default settings?`,
        ...(connectedEnvironments.length > 1
          ? [
              ...(deviceLabels.length > 0
                ? [gt`On this device: ${{ settings: deviceLabels.join(", ") }}.`]
                : []),
              ...environmentChanges.map(
                ({ name, labels }) =>
                  gt`On ${{ environment: name }}: ${{ settings: labels.join(", ") }}.`,
              ),
            ]
          : [gt`This will reset: ${{ settings: changedSettingLabels.join(", ") }}.`]),
        ...(keptOn
          ? [
              gt`Not reset on ${{ environments: keptOn }}: this connection can only view settings there.`,
            ]
          : []),
      ].join("\n"),
      { variant: "destructive" },
    );
    if (!confirmed) return;

    // Reset only dirty theme keys so storage failures cannot block other settings; re-read after confirmation
    // for safe rollback.
    let previousTheme = theme;
    try {
      previousTheme = readThemePreference();
    } catch {}
    const liveHalves = readThemeHalves();
    const needsThemeReset = previousTheme !== DEFAULT_THEME_ID;
    const needsMixReset = liveHalves !== null;
    const needsFollowSystemReset = readAppearanceModePreference(previousTheme) !== "system";
    const notifyThemeRestoreFailure = () => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn’t restore theme settings`,
          description: gt`Try again.`,
        }),
      );
    };
    // Restore the base preference before the mix because restoring the base clears the mix.
    const previousHalves = liveHalves;
    const rollbackThemeState = () => {
      if (needsThemeReset) setTheme(previousTheme);
      if (previousHalves?.light) setThemeHalf("light", previousHalves.light);
      if (previousHalves?.dark) setThemeHalf("dark", previousHalves.dark);
    };
    if (needsThemeReset && !setTheme(DEFAULT_THEME_ID)) {
      notifyThemeRestoreFailure();
      return;
    }
    if (needsMixReset && !clearThemeHalves()) {
      rollbackThemeState();
      notifyThemeRestoreFailure();
      return;
    }
    if (needsFollowSystemReset && !setFollowSystem(true)) {
      rollbackThemeState();
      notifyThemeRestoreFailure();
      return;
    }
    updateSettings(
      {
        appearanceContrast: DEFAULT_UNIFIED_SETTINGS.appearanceContrast,
        diffColorScheme: DEFAULT_UNIFIED_SETTINGS.diffColorScheme,
        chatWidth: DEFAULT_UNIFIED_SETTINGS.chatWidth,
        htmlPreviewWidth: DEFAULT_UNIFIED_SETTINGS.htmlPreviewWidth,
        effortDisplay: DEFAULT_UNIFIED_SETTINGS.effortDisplay,
        mathRenderingEnabled: DEFAULT_UNIFIED_SETTINGS.mathRenderingEnabled,
        language: DEFAULT_UNIFIED_SETTINGS.language,
        usageDither: DEFAULT_UNIFIED_SETTINGS.usageDither,
        usageLimitsShowUsed: DEFAULT_UNIFIED_SETTINGS.usageLimitsShowUsed,
        timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
        notificationMode: DEFAULT_UNIFIED_SETTINGS.notificationMode,
        hostRequestNotificationsEnabled: DEFAULT_UNIFIED_SETTINGS.hostRequestNotificationsEnabled,
        inAppNotificationsEnabled: DEFAULT_UNIFIED_SETTINGS.inAppNotificationsEnabled,
        notificationsOnlyWhenNeeded: DEFAULT_UNIFIED_SETTINGS.notificationsOnlyWhenNeeded,
        wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap,
        sharedPanelWidth: DEFAULT_UNIFIED_SETTINGS.sharedPanelWidth,
        diffFilesCollapsed: DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed,
        diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
        diffLayout: DEFAULT_UNIFIED_SETTINGS.diffLayout,
        proactivePanelsEnabled: DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled,
        showSkillsInSlashMenu: DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu,
        composerRichTextEnabled: DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled,
        sendShortcut: DEFAULT_UNIFIED_SETTINGS.sendShortcut,
        followUpBehavior: DEFAULT_UNIFIED_SETTINGS.followUpBehavior,
        sideThreadOpenTarget: DEFAULT_UNIFIED_SETTINGS.sideThreadOpenTarget,
        fileLinkOpenTarget: DEFAULT_UNIFIED_SETTINGS.fileLinkOpenTarget,
        toolCallVisibility: DEFAULT_UNIFIED_SETTINGS.toolCallVisibility,
        finishedStepMarks: DEFAULT_UNIFIED_SETTINGS.finishedStepMarks,
        openThreadsAtLastUserMessage: DEFAULT_UNIFIED_SETTINGS.openThreadsAtLastUserMessage,
        screenReaderAnnouncements: DEFAULT_UNIFIED_SETTINGS.screenReaderAnnouncements,
        screenReaderWindowTitle: DEFAULT_UNIFIED_SETTINGS.screenReaderWindowTitle,
        environmentIdentificationMode: DEFAULT_UNIFIED_SETTINGS.environmentIdentificationMode,
        glassOpacity: DEFAULT_UNIFIED_SETTINGS.glassOpacity,
        panelAnimationDurationMs: DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs,
        sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
        sidebarProjectSortOrder: DEFAULT_UNIFIED_SETTINGS.sidebarProjectSortOrder,
        sidebarWorkingShelfEnabled: DEFAULT_UNIFIED_SETTINGS.sidebarWorkingShelfEnabled,
        sidebarAutoSettleAfterDays: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays,
        sidebarAutoSettleKeepPullRequests:
          DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleKeepPullRequests,
        sidebarAutoSettleOnMerge: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge,
        autoResumeLimitedThreads: DEFAULT_UNIFIED_SETTINGS.autoResumeLimitedThreads,
        snoozeLimitedThreads: DEFAULT_UNIFIED_SETTINGS.snoozeLimitedThreads,
        snoozePresets: DEFAULT_UNIFIED_SETTINGS.snoozePresets,
        responseStreamingMode: DEFAULT_UNIFIED_SETTINGS.responseStreamingMode,
        enableProviderUpdateChecks: DEFAULT_UNIFIED_SETTINGS.enableProviderUpdateChecks,
        continueThreadsAfterServerUpdate: DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate,
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        keepAwakeWhileAgentsWork: DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
        providerHealthRefreshInterval: DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
        defaultThreadEnvMode: DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode,
        newWorktreesStartFromOrigin: DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
        addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
        ghqCloneLayout: DEFAULT_UNIFIED_SETTINGS.ghqCloneLayout,
        confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
        confirmTerminalClose: DEFAULT_UNIFIED_SETTINGS.confirmTerminalClose,
        confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
        confirmThreadUnpin: DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin,
        confirmQuit: DEFAULT_UNIFIED_SETTINGS.confirmQuit,
        textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
        threadTitleInstructions: DEFAULT_UNIFIED_SETTINGS.threadTitleInstructions,
        sidebarRowLayout: DEFAULT_UNIFIED_SETTINGS.sidebarRowLayout,
        sidebarRowLayoutSetAt: localSidebarRowLayoutSetAt(),
        ...RESET_THREAD_DETAILS_ITEMS,
        fontFamilySans: DEFAULT_UNIFIED_SETTINGS.fontFamilySans,
        fontFamilyComposer: DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer,
        fontFamilyCode: DEFAULT_UNIFIED_SETTINGS.fontFamilyCode,
        fontFamilyTerminal: DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal,
        fontSizeInterface: DEFAULT_UNIFIED_SETTINGS.fontSizeInterface,
        fontSizePrompt: DEFAULT_UNIFIED_SETTINGS.fontSizePrompt,
        fontSizeCode: DEFAULT_UNIFIED_SETTINGS.fontSizeCode,
        fontSizeTerminal: DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal,
        fontSmoothing: DEFAULT_UNIFIED_SETTINGS.fontSmoothing,
        browserDefaultViewport: DEFAULT_UNIFIED_SETTINGS.browserDefaultViewport,
        browserDefaultZoomFactor: DEFAULT_UNIFIED_SETTINGS.browserDefaultZoomFactor,
        browserDefaultAppearance: DEFAULT_UNIFIED_SETTINGS.browserDefaultAppearance,
        browserRecordingFrameRate: DEFAULT_UNIFIED_SETTINGS.browserRecordingFrameRate,
        browserRecordingShowKeyPresses: DEFAULT_UNIFIED_SETTINGS.browserRecordingShowKeyPresses,
        browserRecordingShowMousePresses: DEFAULT_UNIFIED_SETTINGS.browserRecordingShowMousePresses,
        browserLinkTarget: DEFAULT_UNIFIED_SETTINGS.browserLinkTarget,
        browserSearchEngine: DEFAULT_UNIFIED_SETTINGS.browserSearchEngine,
        browserCustomSearchUrl: DEFAULT_UNIFIED_SETTINGS.browserCustomSearchUrl,
        browserAutoShowFloatingPreview: DEFAULT_UNIFIED_SETTINGS.browserAutoShowFloatingPreview,
        pullRequestLinksOpenInApp: DEFAULT_UNIFIED_SETTINGS.pullRequestLinksOpenInApp,
        enableAgentBrowserAccess: DEFAULT_UNIFIED_SETTINGS.enableAgentBrowserAccess,
      },
      { differingOn: writableIds },
    );
    setHiddenNavigationEntries([]);
    setPageStyle(DEFAULT_PAGE_STYLE);
    setNavigationPosition(DEFAULT_NAVIGATION_POSITION);
    setResizeImageAttachments(DEFAULT_RESIZE_IMAGE_ATTACHMENTS);
    onRestored?.();
  };

  return {
    changedSettingLabels,
    keptOn,
    restoreDefaults,
  };
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

function AutoSettleDaysInput({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (days: number, options: { onFailed: () => void }) => void;
}) {
  const gt = useGT();
  const [stored, setField] = useState(() => autoSettleDaysField(value));
  const field = syncAutoSettleDaysField(stored, value);
  if (field !== stored) setField(field);

  const commit = () => {
    const next = commitAutoSettleDaysField(field);
    setField(next.field);
    if (next.submit === null) return;
    const { revision } = next.field;
    onCommit(next.submit, {
      onFailed: () => setField((current) => failAutoSettleDaysField(current, revision)),
    });
  };

  return (
    <Input
      size="sm"
      type="number"
      min={MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
      max={MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
      className="w-20"
      value={field.draft}
      onChange={(event) => setField(editAutoSettleDaysField(field, event.target.value))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          // Base UI's Escape dismiss skips isComposing, not a bare keyCode 229 from an IME.
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Enter") commit();
        if (event.key === "Escape" && field.dirty) {
          // An unhandled Escape closes the settings page, and the blur that follows would save.
          event.preventDefault();
          event.stopPropagation();
          setField(cancelAutoSettleDaysField(field));
        }
      }}
      aria-label={gt`Days of inactivity before auto-settle`}
    />
  );
}

const TIME_FORMAT_OPTIONS = [
  { value: "locale", label: msg("System default") },
  { value: "12-hour", label: msg("12-hour") },
  { value: "24-hour", label: msg("24-hour") },
] as const;

const QUIT_CONFIRMATION_OPTIONS = [
  { value: "direct", label: msg("Instant") },
  { value: "hold", label: msg("Hold") },
  { value: "double-click", label: msg("Press twice") },
] as const;

function ConfirmationSettings() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const actions = [
    { key: "confirmThreadUnpin", label: gt`Unpin thread` },
    { key: "confirmThreadArchive", label: gt`Archive thread` },
    { key: "confirmThreadDelete", label: gt`Delete thread` },
    { key: "confirmTerminalClose", label: gt`Close terminal` },
  ] as const;
  const quit = setting("quit-confirmation");
  const ask = gt`Ask before`;
  return (
    <SettingsSection {...subsection("confirmations")}>
      {isElectron ? (
        <SettingsRow
          {...quit}
          devicePreference
          description={
            settings.confirmQuit === "hold"
              ? isMacPlatform(navigator.platform)
                ? gt`Pressing ⌘Q twice also quits.`
                : gt`Pressing Ctrl+Q twice also quits.`
              : undefined
          }
          resetAction={
            settings.confirmQuit !== DEFAULT_UNIFIED_SETTINGS.confirmQuit ? (
              <SettingResetButton
                ariaLabel={gt`Reset ${{ title: quit.title }} to default`}
                onClick={() => update({ confirmQuit: DEFAULT_UNIFIED_SETTINGS.confirmQuit })}
              />
            ) : null
          }
          control={
            <ToggleGroup
              aria-label={quit.title}
              value={[settings.confirmQuit]}
              onValueChange={(values) => {
                const choice = QUIT_CONFIRMATION_OPTIONS.find((o) => o.value === values[0]);
                if (choice) update({ confirmQuit: choice.value });
              }}
            >
              {QUIT_CONFIRMATION_OPTIONS.map(({ value, label }) => (
                <Toggle key={value} value={value}>
                  {m(label)}
                </Toggle>
              ))}
            </ToggleGroup>
          }
        />
      ) : null}
      <SettingsRow
        id="delete-confirmation"
        title={ask}
        devicePreference
        resetAction={
          actions.some(({ key }) => settings[key] !== DEFAULT_UNIFIED_SETTINGS[key]) ? (
            <SettingResetButton
              ariaLabel={gt`Reset ${{ title: ask }} to default`}
              onClick={() =>
                update({
                  confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
                  confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
                  confirmThreadUnpin: DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin,
                  confirmTerminalClose: DEFAULT_UNIFIED_SETTINGS.confirmTerminalClose,
                })
              }
            />
          ) : null
        }
        control={
          <SettingsCheckboxMenu
            label={ask}
            options={actions.map((action) => ({ ...action, checked: settings[action.key] }))}
            onChange={(key, checked) => update({ [key]: checked })}
          />
        }
      />
    </SettingsSection>
  );
}

const LANGUAGE_OPTIONS = [
  { value: SYSTEM_LANGUAGE, label: msg("System default") },
  ...SUPPORTED_LOCALES.map((locale) => ({ value: locale, label: nativeLanguageName(locale) })),
];

const supportsAgentFeedback = (environment: EnvironmentPresentation) =>
  environment.serverConfig?.environment.capabilities.agentFeedback === true;

export function GeneralSettingsPanel() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  return (
    <SettingsPageContainer
      searchTargetFallbacks={{
        ...(mode === "off" ? { "notifications-only-when-needed": "thread-notifications" } : {}),
        "unpin-confirmation": "delete-confirmation",
        "archive-confirmation": "delete-confirmation",
        "terminal-close-confirmation": "delete-confirmation",
      }}
    >
      <SettingsSection {...subsection("display")}>
        <DeviceSelectRow id="language" settingKey="language" options={LANGUAGE_OPTIONS} />
        <DeviceSelectRow
          id="time-format"
          settingKey="timestampFormat"
          options={TIME_FORMAT_OPTIONS}
        />
      </SettingsSection>

      <NotificationRows />
      <ConfirmationSettings />

      <SettingsSection {...subsection("privacy")}>
        <TelemetrySettings />
        <EmbeddedEnvironmentScope includes={supportsAgentFeedback}>
          <AgentFeedbackRow />
        </EmbeddedEnvironmentScope>
      </SettingsSection>

      <TelemetryExportSettings />

      <SettingsSection title={gt`Defaults`} hideTitle>
        <EmbeddedEnvironmentScope>
          <RestoreDefaultsRow />
        </EmbeddedEnvironmentScope>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function RestoreDefaultsRow() {
  const gt = useGT();
  const { changedSettingLabels, keptOn, restoreDefaults } = useSettingsRestore();
  const count = changedSettingLabels.length;
  return (
    <SettingsRow
      title={gt`Restore default settings`}
      description={
        count === 0
          ? keptOn
            ? gt`This connection can only view settings on ${{ environments: keptOn }}.`
            : gt`Every setting this covers is at its default.`
          : gt`${plural(
              { count },
              {
                one: part`${{ count }} setting is changed. You see it before it resets.`,
                other: part`${{ count }} settings are changed. You see them before they reset.`,
              },
            )}`
      }
      control={
        count === 0 ? null : (
          <Button size="sm" variant="outline" onClick={() => void restoreDefaults()}>
            <T>Restore</T>
          </Button>
        )
      }
    />
  );
}

const FOLLOW_UP_OPTIONS = [
  { value: "queue", label: msg("Queue") },
  { value: "steer", label: msg("Steer") },
] as const;

const EFFORT_DISPLAY_OPTIONS = [
  { value: "label", label: msg({ context: "show effort as a word" })`Word` },
  { value: "bars", label: msg({ context: "show effort as bars" })`Bars` },
] as const;

const CHAT_WIDTH_OPTIONS = [
  { value: "comfortable", label: msg("Comfortable") },
  { value: "wide", label: msg("Wide") },
  { value: "full", label: msg({ context: "chat width" })`Full` },
] as const;

const HTML_PREVIEW_WIDTH_OPTIONS = [
  { value: "chat", label: msg({ context: "HTML preview width" })`Match chat` },
  { value: "wide", label: msg("Wide") },
  { value: "full", label: msg({ context: "chat width" })`Full` },
] as const;

const TOOL_CALL_VISIBILITY_LABELS: Record<ToolCallVisibility, string | Msg> = {
  showAll: msg("Show all"),
  hideSuccessful: msg("Hide successful"),
  hideAll: msg("Hide all"),
  zen: msg({ context: "tool call visibility" })`Zen`,
};
const TOOL_CALL_VISIBILITY_OPTIONS = ToolCallVisibility.literals.map((value) => ({
  value,
  label: TOOL_CALL_VISIBILITY_LABELS[value],
}));
const TOOL_CALL_VISIBILITY_DESCRIPTIONS: Record<ToolCallVisibility, string> = {
  showAll: msg("Every command, edit and search an agent runs."),
  hideSuccessful: msg("Only failed tool calls. Approvals, questions and errors always show."),
  hideAll: msg("No tool calls. Approvals, questions and errors always show."),
  zen: msg("Only final answers. Approvals, questions and errors always show."),
};

const FINISHED_STEP_MARK_OPTIONS = [
  { value: "squares", label: msg("Squares") },
  { value: "icons", label: msg("Icons") },
] as const;

const SIDE_THREAD_TARGET_OPTIONS = [
  { value: "panel", label: msg("Side panel") },
  { value: "main", label: msg("Main view") },
] as const;

const FILE_LINK_TARGET_OPTIONS = [
  { value: "dialog", label: msg("Dialog") },
  { value: "panel", label: msg("Side panel") },
] as const;

const SCREEN_READER_ANNOUNCEMENTS_LABELS: Record<ScreenReaderAnnouncements, string> = {
  status: msg("Status only"),
  messages: msg("Status and messages"),
  everything: msg("Everything"),
};
const SCREEN_READER_ANNOUNCEMENTS_OPTIONS = ScreenReaderAnnouncements.literals.map((value) => ({
  value,
  label: SCREEN_READER_ANNOUNCEMENTS_LABELS[value],
}));
const SCREEN_READER_ANNOUNCEMENTS_DESCRIPTIONS: Record<ScreenReaderAnnouncements, string> = {
  status: msg("Says when a turn starts, needs you, or ends."),
  messages: msg("Also reads what the agent writes before its last message."),
  everything: msg("Also reads each step."),
};

export function ChatSettingsPanel() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const m = useMessages();
  const modifier = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  const settings = useScopedSettings();
  const setting = useSearchableSetting();
  const [resizeImageAttachments, setResizeImageAttachments] = useResizeImageAttachments();
  const sendShortcutOptions = [
    { value: "enter", label: gt`Enter` },
    { value: "mod-enter-multiline", label: gt`${{ modifier }} + Enter if multiline` },
    { value: "mod-enter", label: gt`${{ modifier }} + Enter` },
  ] as const;

  return (
    <SettingsPageContainer>
      <SettingsSection {...subsection("composer")}>
        <DeviceSelectRow
          id="send-shortcut"
          settingKey="sendShortcut"
          description={
            settings.sendShortcut === "enter"
              ? gt`Shift + Enter starts a new line.`
              : settings.sendShortcut === "mod-enter"
                ? gt`Enter starts a new line.`
                : gt`Enter sends a single line, and starts a new line once there are more.`
          }
          options={sendShortcutOptions}
        />
        <DeviceSelectRow
          id="follow-up-behavior"
          settingKey="followUpBehavior"
          description={
            <>
              {settings.followUpBehavior === "queue"
                ? gt`A message sent while the agent works waits for its turn.`
                : gt`A message sent while the agent works reaches it right away.`}{" "}
              {settings.sendShortcut === "mod-enter-multiline"
                ? gt`${{ modifier }} + Enter does the opposite once, or ${{ modifier }} + Shift + Enter when there are more lines.`
                : settings.sendShortcut === "mod-enter"
                  ? gt`${{ modifier }} + Shift + Enter does the opposite once.`
                  : gt`${{ modifier }} + Enter does the opposite once.`}
            </>
          }
          options={FOLLOW_UP_OPTIONS}
        />
        <DeviceSwitchRow
          id="composer-rich-text"
          settingKey="composerRichTextEnabled"
          description={gt`Show Markdown formatted while you type.`}
        />
        <DeviceSelectRow
          id="effort-display"
          settingKey="effortDisplay"
          description={gt`How the composer shows reasoning effort.`}
          options={EFFORT_DISPLAY_OPTIONS}
        />
        <DeviceSwitchRow
          id="skills-in-slash-menu"
          settingKey="showSkillsInSlashMenu"
          description={gt`List skills under / too. They always show when you type $.`}
        />
        <SettingsRow
          {...setting("resize-image-attachments")}
          devicePreference
          description={gt`Shrink images to 2000px. Some providers reject larger ones in long threads.`}
          resetAction={
            resizeImageAttachments !== DEFAULT_RESIZE_IMAGE_ATTACHMENTS ? (
              <SettingResetButton
                ariaLabel={gt`Reset image attachment resizing to default`}
                onClick={() => setResizeImageAttachments(DEFAULT_RESIZE_IMAGE_ATTACHMENTS)}
              />
            ) : null
          }
          control={
            <Switch
              checked={resizeImageAttachments}
              onCheckedChange={(checked) => setResizeImageAttachments(Boolean(checked))}
              aria-label={gt`Resize image attachments`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection {...subsection("activity")}>
        <DeviceSelectRow
          id="tool-call-visibility"
          settingKey="toolCallVisibility"
          description={m(TOOL_CALL_VISIBILITY_DESCRIPTIONS[settings.toolCallVisibility])}
          options={TOOL_CALL_VISIBILITY_OPTIONS}
        />
        <DeviceSelectRow
          id="finished-step-marks"
          settingKey="finishedStepMarks"
          description={gt`The mark beside a step once it is done. Running steps always show moving squares.`}
          options={FINISHED_STEP_MARK_OPTIONS}
          renderPreview={(marks) => <FinishedStepMarksPreview marks={marks} />}
        />
        <DeviceSelectRow
          id="chat-width"
          settingKey="chatWidth"
          description={gt`How wide messages and the composer grow on a large screen.`}
          options={CHAT_WIDTH_OPTIONS}
          renderPreview={(width) => <ChatWidthPreview width={width} />}
        />
        <DeviceSelectRow
          id="html-preview-width"
          settingKey="htmlPreviewWidth"
          description={gt`HTML previews can be wider than the messages around them.`}
          options={HTML_PREVIEW_WIDTH_OPTIONS}
        />
        <ThreadDetailsItemsRow />
        <DeviceSwitchRow
          id="open-threads-at-last-user-message"
          settingKey="openThreadsAtLastUserMessage"
          description={gt`Your message sits at the top with the reply below it. Off opens the end of the thread.`}
        />
        <DeviceSwitchRow
          id="math-rendering"
          settingKey="mathRenderingEnabled"
          description={gt`Typeset LaTeX such as $x^2$ in messages and Markdown previews.`}
        />
      </SettingsSection>

      <SettingsSection {...subsection("opens-in")}>
        <DeviceSelectRow
          id="side-thread-open-target"
          settingKey="sideThreadOpenTarget"
          description={
            settings.sideThreadOpenTarget === "panel"
              ? gt`${{ modifier }}-click opens the main view instead.`
              : gt`${{ modifier }}-click opens the side panel instead.`
          }
          options={SIDE_THREAD_TARGET_OPTIONS}
        />
        <DeviceSelectRow
          id="file-link-open-target"
          settingKey="fileLinkOpenTarget"
          description={gt`Where a click on a file in the chat opens it.`}
          options={FILE_LINK_TARGET_OPTIONS}
        />
        {isElectron ? <BrowserLinkTargetSetting disabled={false} /> : null}
        <PullRequestLinksOpenInAppSetting />
        <DeviceSwitchRow
          id="proactive-panels"
          settingKey="proactivePanelsEnabled"
          description={gt`Show active subagents, linked pull requests, or larger changes without a click.`}
        />
        <DeviceSwitchRow
          id="shared-panel-width"
          settingKey="sharedPanelWidth"
          description={gt`Off lets each thread keep its own side panel width.`}
        />
      </SettingsSection>

      <SettingsSection {...subsection("screen-reader")}>
        <DeviceSelectRow
          id="screen-reader-announcements"
          settingKey="screenReaderAnnouncements"
          description={m(
            SCREEN_READER_ANNOUNCEMENTS_DESCRIPTIONS[settings.screenReaderAnnouncements],
          )}
          options={SCREEN_READER_ANNOUNCEMENTS_OPTIONS}
        />
        <DeviceSwitchRow
          id="screen-reader-window-title"
          settingKey="screenReaderWindowTitle"
          description={gt`Start the window title with the thread's status and name. Anyone who sees your screen sees it too.`}
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

const DIFF_LAYOUT_OPTIONS = [
  { value: "stacked", label: msg({ context: "diff layout" })`Stacked` },
  { value: "split", label: msg({ context: "diff layout" })`Split` },
] as const;

const DIFF_COLOR_OPTIONS = [
  { value: "red-green", label: msg("Red & green") },
  { value: "blue-orange", label: msg("Blue & orange") },
] as const;

export function DiffsSettingsPanel() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsPageContainer>
      <SettingsSection id="diffs" title={gt`Diffs`} hideTitle>
        <DeviceSelectRow
          id="diff-layout"
          settingKey="diffLayout"
          description={gt`The button in the diff toolbar changes this too.`}
          options={DIFF_LAYOUT_OPTIONS}
          renderPreview={(layout) => <DiffLayoutPreview split={layout === "split"} />}
        />
        <DeviceSelectRow
          id="diff-color-scheme"
          settingKey="diffColorScheme"
          description={gt`Colors for removed and added lines, and for change counts.`}
          icon={
            <span
              aria-hidden="true"
              className={
                settings.diffColorScheme === "blue-orange"
                  ? "flex shrink-0 flex-row-reverse gap-1"
                  : "flex shrink-0 gap-1"
              }
            >
              <span className="size-2 rounded-full bg-diff-deletion" />
              <span className="size-2 rounded-full bg-diff-addition" />
            </span>
          }
          options={DIFF_COLOR_OPTIONS}
        />
        <SettingsRow
          {...setting("default-diff-file-state")}
          description={gt`Also in the Code tab of a pull request.`}
          resetAction={
            settings.diffFilesCollapsed !== DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed ? (
              <SettingResetButton
                ariaLabel={gt`Reset default diff file state to default`}
                onClick={() =>
                  updateSettings({
                    diffFilesCollapsed: DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.diffFilesCollapsed ? "collapsed" : "expanded"}
              onValueChange={(value) => {
                if (value === "expanded" || value === "collapsed") {
                  updateSettings({ diffFilesCollapsed: value === "collapsed" });
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Default diff file state`}>
                <SelectValue>
                  {settings.diffFilesCollapsed ? gt`Collapsed` : gt`Expanded`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="expanded">
                  <T>Expanded</T>
                </SelectItem>
                <SelectItem value="collapsed">
                  <T>Collapsed</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <DeviceSwitchRow
          id="hide-whitespace-changes"
          settingKey="diffIgnoreWhitespace"
          description={gt`Leaves out edits that only change spacing or indentation.`}
        />
        <DeviceSwitchRow
          id="word-wrap"
          settingKey="wordWrap"
          description={gt`Also in code blocks and file previews.`}
        />
      </SettingsSection>

      <ReviewGuideSettings />
    </SettingsPageContainer>
  );
}

function PromptSuggestionsRow() {
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["promptSuggestionsEnabled"]);
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...setting("prompt-suggestions")}
      settingKeys={["promptSuggestionsEnabled"]}
      description={gt`A likely next message in the empty composer; Tab accepts it. Each one is an extra request on your plan.`}
      resetAction={
        mixed ||
        settings.promptSuggestionsEnabled !== DEFAULT_UNIFIED_SETTINGS.promptSuggestionsEnabled ? (
          <SettingResetButton
            ariaLabel={gt`Reset suggest next prompt to default`}
            onClick={() =>
              updateSettings({
                promptSuggestionsEnabled: DEFAULT_UNIFIED_SETTINGS.promptSuggestionsEnabled,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["promptSuggestionsEnabled"]}
          checked={settings.promptSuggestionsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ promptSuggestionsEnabled: Boolean(checked) })
          }
          aria-label={gt`Suggest next prompt`}
        />
      }
    />
  );
}

const IDLE_COMPACTION_MODE_LABELS: Record<IdleCompactionMode, string | Msg> = {
  onReturn: msg("When you return"),
  beforeCacheExpires: msg("Before the cache expires (beta)"),
  off: msg({ context: "idle thread compaction mode" })`Never`,
};

function CompactIdleThreadsRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  const idleCompaction = scopedIdleCompaction(targets.length > 0 ? targets : [{ settings }]);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["idleCompaction", "compactIdleThreads"]}
      mixed={idleCompaction.mixed}
      {...setting("compact-idle-threads")}
      description={gt`For Claude threads over 200,000 tokens. Each Claude provider can have its own.`}
      resetAction={
        globalIdleCompaction(settings) !== globalIdleCompaction(DEFAULT_UNIFIED_SETTINGS) ? (
          <SettingResetButton
            ariaLabel={gt`Reset compact idle threads to default`}
            onClick={() =>
              updateSettings({ idleCompaction: globalIdleCompaction(DEFAULT_UNIFIED_SETTINGS) })
            }
          />
        ) : null
      }
      control={
        <Select
          value={idleCompaction.mixed ? null : globalIdleCompaction(settings)}
          onValueChange={(value) => {
            const mode = IDLE_COMPACTION_MODES.find((candidate) => candidate.value === value);
            if (mode) updateSettings({ idleCompaction: mode.value });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Compact idle threads`}>
            <SelectValue>
              {(value: string | null) =>
                value === null
                  ? gt`Mixed`
                  : IDLE_COMPACTION_MODES.some((mode) => mode.value === value)
                    ? messages(IDLE_COMPACTION_MODE_LABELS[value as IdleCompactionMode])
                    : undefined
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {IDLE_COMPACTION_MODES.map((mode) => (
              <SelectItem
                key={mode.value}
                value={mode.value}
                // A server from before modes has only the on/off switch, so it cannot store "Never".
                disabled={mode.value === "off" && !idleCompaction.neverAvailable}
              >
                {messages(IDLE_COMPACTION_MODE_LABELS[mode.value])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function ThreadsSettingsPanel() {
  const subsection = useSettingsSubsection();
  const setting = useSearchableSetting();
  const messages = useMessages();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { environment, connectedEnvironments, target, scope, configPending } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const environmentId = environment?.environmentId ?? null;
  const hasServerTargets = connectedEnvironments.length > 0;
  const mixedResponseStreamingMode = useScopedSettingsMixed(["responseStreamingMode"]);
  const changedAdvanced = (["threadTitleInstructions", "responseStreamingMode"] as const).filter(
    (key) => settings[key] !== DEFAULT_UNIFIED_SETTINGS[key],
  ).length;
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const supportsAutoSettlementScope = connectedEnvironments.every(
    (target) => target.serverConfig?.environment.capabilities.threadAutoSettlementScope === true,
  );

  const textGenerationTargets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: target?.projectId ?? null,
    selections: [settings.textGenerationModelSelection],
  });
  const textGenerationProviders = textGenerationTargets.providers;
  const textGenerationModelSelection = resolveAppModelSelectionState(
    settings,
    textGenerationProviders,
    textGenerationTargets.entries,
  );
  const textGenInstanceId = textGenerationModelSelection.instanceId;
  const textGenModel = textGenerationModelSelection.model;
  const textGenModelOptions = textGenerationModelSelection.options;
  const textGenerationModelInstanceEntries = textGenerationTargets.entries;
  const hasTextGenerationProvider = textGenerationModelInstanceEntries.some(
    (entry) => entry.enabled && entry.isAvailable,
  );
  const textGenInstanceEntry = textGenerationModelInstanceEntries.find(
    (entry) => entry.instanceId === textGenInstanceId,
  );
  const textGenProvider: ProviderDriverKind =
    textGenInstanceEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const textGenerationModelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    textGenerationProviders,
    textGenInstanceId,
    textGenModel,
  );
  const isTextGenerationModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );
  const textGenerationModelDisabledReason = useScopedModelDisabledReason(
    "textGenerationModelSelection",
    settings,
    textGenerationModelInstanceEntries,
  );
  const mixedTextGenerationModel = useScopedSettingsMixed(["textGenerationModelSelection"]);

  return (
    <SettingsPageContainer>
      <ProjectDefaultsSettings category="general" />

      <SettingsSection {...subsection("usage-limits")}>
        <SettingsRow
          serverScoped
          {...setting("auto-resume-limited-threads")}
          description={gt`You can cancel it in each thread.`}
          settingKeys={["autoResumeLimitedThreads"]}
          control={
            <ScopedSwitch
              settingKeys={["autoResumeLimitedThreads"]}
              checked={settings.autoResumeLimitedThreads}
              onCheckedChange={(checked) =>
                updateSettings({ autoResumeLimitedThreads: Boolean(checked) })
              }
              aria-label={gt`Resume after usage limits`}
            />
          }
        />
        <SettingsRow
          serverScoped
          {...setting("snooze-limited-threads")}
          description={gt`Puts the thread away until then. The agent continues only if resuming is on.`}
          settingKeys={["snoozeLimitedThreads"]}
          control={
            <ScopedSwitch
              settingKeys={["snoozeLimitedThreads"]}
              checked={settings.snoozeLimitedThreads}
              onCheckedChange={(checked) =>
                updateSettings({ snoozeLimitedThreads: Boolean(checked) })
              }
              aria-label={gt`Snooze until limits reset`}
            />
          }
        />
        <SettingsRow
          {...setting("continue-threads-after-server-update")}
          serverScoped
          settingKeys={["continueThreadsAfterServerUpdate"]}
          description={gt`Threads cut off by an update, a crash, or a restart go on by themselves.`}
          status={
            !configPending && !hasServerTargets
              ? gt`All selected connected environments must support restart continuation.`
              : undefined
          }
          resetAction={
            hasServerTargets &&
            settings.continueThreadsAfterServerUpdate !==
              DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate ? (
              <SettingResetButton
                ariaLabel={gt`Reset continue threads after restarts to default`}
                onClick={() =>
                  updateSettings({
                    continueThreadsAfterServerUpdate:
                      DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["continueThreadsAfterServerUpdate"]}
              checked={settings.continueThreadsAfterServerUpdate}
              disabled={!hasServerTargets}
              onCheckedChange={(checked) =>
                updateSettings({ continueThreadsAfterServerUpdate: Boolean(checked) })
              }
              aria-label={gt`Continue threads after restarts`}
            />
          }
        />
        <CompactIdleThreadsRow />
      </SettingsSection>

      <SettingsSection {...subsection("auto-settle")}>
        {hasServerTargets ? (
          <>
            <SettingsRow
              serverScoped
              settingKeys={["sidebarAutoSettleOnMerge"]}
              {...setting("auto-settle-merged-threads")}
              description={gt`When the pull request merges. A closed one always settles its thread.`}
              resetAction={
                settings.sidebarAutoSettleOnMerge !==
                DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge ? (
                  <SettingResetButton
                    ariaLabel={gt`Reset auto-settle on merge to default`}
                    onClick={() =>
                      updateSettings({
                        sidebarAutoSettleOnMerge: DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge,
                      })
                    }
                  />
                ) : null
              }
              control={
                <ScopedSwitch
                  settingKeys={["sidebarAutoSettleOnMerge"]}
                  checked={settings.sidebarAutoSettleOnMerge}
                  onCheckedChange={(checked) =>
                    updateSettings({ sidebarAutoSettleOnMerge: Boolean(checked) })
                  }
                  aria-label={gt`Auto-settle merged threads`}
                />
              }
            />

            <SettingsRow
              serverScoped
              settingKeys={["sidebarAutoSettleAfterDays"]}
              {...setting("auto-settle-inactive-threads")}
              description={gt`New activity brings a thread back.`}
              resetAction={
                settings.sidebarAutoSettleAfterDays !==
                DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays ? (
                  <SettingResetButton
                    ariaLabel={gt`Reset auto-settle to default`}
                    onClick={() =>
                      updateSettings({
                        sidebarAutoSettleAfterDays:
                          DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays,
                      })
                    }
                  />
                ) : null
              }
              control={
                <>
                  {settings.sidebarAutoSettleAfterDays !== null ? (
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      <AutoSettleDaysInput
                        value={settings.sidebarAutoSettleAfterDays}
                        onCommit={(days, options) =>
                          updateSettings({ sidebarAutoSettleAfterDays: days }, options)
                        }
                      />
                      {gt`${plural(
                        { count: settings.sidebarAutoSettleAfterDays },
                        { one: "day", other: "days" },
                      )}`}
                    </span>
                  ) : null}
                  <ScopedSwitch
                    settingKeys={["sidebarAutoSettleAfterDays"]}
                    checked={settings.sidebarAutoSettleAfterDays !== null}
                    onCheckedChange={(checked) =>
                      updateSettings({
                        sidebarAutoSettleAfterDays: checked ? AUTO_SETTLE_DEFAULT_DAYS : null,
                      })
                    }
                    aria-label={gt`Auto-settle inactive threads`}
                  />
                </>
              }
            />
            {settings.sidebarAutoSettleAfterDays !== null && supportsAutoSettlementScope ? (
              <SettingsRow
                serverScoped
                settingKeys={["sidebarAutoSettleKeepPullRequests"]}
                title={gt`Keep threads with a PR`}
                description={gt`They settle only when the pull request merges or closes.`}
                control={
                  <ScopedSwitch
                    settingKeys={["sidebarAutoSettleKeepPullRequests"]}
                    checked={settings.sidebarAutoSettleKeepPullRequests}
                    onCheckedChange={(checked) =>
                      updateSettings({ sidebarAutoSettleKeepPullRequests: checked })
                    }
                    aria-label={gt`Keep threads with a PR`}
                  />
                }
              />
            ) : null}
          </>
        ) : null}
        {!isProjectScope ? <SnoozePresetsRow /> : null}
      </SettingsSection>

      <SettingsSection {...subsection("text-generation")}>
        <SettingsRow
          serverScoped
          settingKeys={["textGenerationModelSelection"]}
          {...setting("text-generation-model")}
          description={gt`Writes thread titles and other short text.`}
          resetAction={
            hasServerTargets && isTextGenerationModelDirty ? (
              <SettingResetButton
                ariaLabel={gt`Reset text generation model to default`}
                onClick={() =>
                  updateSettings({
                    textGenerationModelSelection:
                      DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
                  })
                }
              />
            ) : null
          }
          control={
            !hasServerTargets ? (
              <span className="text-sm text-muted-foreground">
                {configPending ? (
                  <T>Loading…</T>
                ) : (
                  <T>Connect an environment to choose its text generation model.</T>
                )}
              </span>
            ) : !hasTextGenerationProvider ? (
              <span className="text-sm text-muted-foreground">
                <T>No text generation providers available.</T>
              </span>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={textGenInstanceId}
                  model={textGenModel}
                  lockedProvider={null}
                  instanceEntries={textGenerationModelInstanceEntries}
                  modelOptionsByInstance={textGenerationModelOptionsByInstance}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  settingLabel={gt`Text generation model`}
                  {...(mixedTextGenerationModel ? { triggerLabel: gt`Mixed` } : {})}
                  getModelDisabledReason={textGenerationModelDisabledReason}
                  {...(environmentId
                    ? {
                        onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
                          void navigate({
                            to: "/settings/providers",
                            search: { environmentId, instanceId },
                          });
                        },
                      }
                    : {})}
                  onInstanceModelChange={(instanceId, model) => {
                    const reason = textGenerationModelDisabledReason(instanceId, model);
                    if (reason) {
                      toastManager.add({
                        type: "error",
                        title: gt`Text generation model not saved`,
                        description: reason,
                      });
                      return;
                    }
                    updateSettings({
                      textGenerationModelSelection: resolveAppModelSelectionState(
                        {
                          ...settings,
                          textGenerationModelSelection: pickModelSelection(
                            textGenerationModelSelection,
                            instanceId,
                            model,
                          ),
                        },
                        textGenerationProviders,
                        textGenerationTargets.entries,
                      ),
                    });
                  }}
                />
                {textGenInstanceEntry ? (
                  <TraitsPicker
                    provider={textGenProvider}
                    models={textGenInstanceEntry?.models ?? []}
                    model={textGenModel}
                    modelOptions={textGenModelOptions}
                    allowPromptInjectedEffort={false}
                    includePlanAgent={selectsPlanAgent(textGenModelOptions)}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(nextOptions) => {
                      updateSettings({
                        textGenerationModelSelection: resolveAppModelSelectionState(
                          {
                            ...settings,
                            textGenerationModelSelection: createModelSelection(
                              textGenInstanceId,
                              textGenModel,
                              nextOptions,
                            ),
                          },
                          textGenerationProviders,
                          textGenerationTargets.entries,
                        ),
                      });
                    }}
                  />
                ) : null}
              </div>
            )
          }
        />
        <SourceControlWriterModelRow />
        <PromptSuggestionsRow />
      </SettingsSection>

      <MachineTextGenerators />

      <SettingsSection
        {...subsection("threads-advanced")}
        collapsible
        summary={changedAdvanced === 0 ? undefined : gt`${{ count: changedAdvanced }} changed`}
      >
        <ThreadTitleInstructionsSettings />
        <SettingsRow
          serverScoped
          settingKeys={["responseStreamingMode"]}
          {...setting("response-streaming")}
          description={
            mixedResponseStreamingMode
              ? gt`The selected targets use different streaming modes.`
              : messages(RESPONSE_STREAMING_MODE_DESCRIPTIONS[settings.responseStreamingMode])
          }
          resetAction={
            settings.responseStreamingMode !== DEFAULT_UNIFIED_SETTINGS.responseStreamingMode ? (
              <SettingResetButton
                ariaLabel={gt`Reset response streaming to default`}
                onClick={() =>
                  updateSettings({
                    responseStreamingMode: DEFAULT_UNIFIED_SETTINGS.responseStreamingMode,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={mixedResponseStreamingMode ? null : settings.responseStreamingMode}
              onValueChange={(value) => {
                if (value === "turn" || value === "paragraph") {
                  updateSettings({ responseStreamingMode: value });
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Response streaming`}>
                <SelectValue>
                  {(value: ResponseStreamingMode | null) =>
                    value === null ? gt`Mixed` : messages(RESPONSE_STREAMING_MODE_LABELS[value])
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="turn">
                  {messages(RESPONSE_STREAMING_MODE_LABELS.turn)}
                </SelectItem>
                <SelectItem value="paragraph">
                  {messages(RESPONSE_STREAMING_MODE_LABELS.paragraph)}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

const AGENT_FEEDBACK_MODES = AgentFeedbackMode.literals;
const AGENT_FEEDBACK_MODE_LABELS: Record<AgentFeedbackMode, string> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};
const AGENT_FEEDBACK_MODE_DESCRIPTIONS: Record<AgentFeedbackMode, string> = {
  off: msg("Agents send no feedback to the T3 team."),
  "on-request": msg(
    "When you ask, agents show you a short report about T3 Code and send it to the T3 team if you approve.",
  ),
  auto: msg(
    "Agents also report T3 Code problems they hit on their own, such as a T3 tool that failed.",
  ),
};

function AgentFeedbackRow() {
  const searchableSetting = useSearchableSetting();
  const { availableEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  const mixed = useScopedSettingsMixed(["agentFeedback"]);
  if (availableEnvironments.length === 0) return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("agent-feedback")}
      settingKeys={["agentFeedback"]}
      status={<SettingsEnvironmentPicker />}
      description={
        mixed
          ? gt`The selected machines use different agent feedback modes.`
          : m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[settings.agentFeedback.mode])
      }
      control={
        <Select
          value={mixed ? null : settings.agentFeedback.mode}
          onValueChange={(mode) => {
            if (mode !== null) updateSettings({ agentFeedback: { mode } });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Agent feedback`}>
            <SelectValue>
              {(mode: AgentFeedbackMode | null) =>
                mode === null ? gt`Mixed` : m(AGENT_FEEDBACK_MODE_LABELS[mode])
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {AGENT_FEEDBACK_MODES.map((mode) => (
              <SelectItem key={mode} value={mode}>
                {m(AGENT_FEEDBACK_MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function MaintenanceSettingsPanel() {
  const subsection = useSettingsSubsection();
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const environmentId = useSettingsScope().environment?.environmentId ?? null;

  return (
    <SettingsPageContainer>
      <SettingsSection {...subsection("background")}>
        <BackgroundActivitySettingsRow />
        <SettingsRow
          serverScoped
          settingKeys={["keepAwakeWhileAgentsWork"]}
          {...setting("keep-awake-while-agents-work")}
          description={gt`The computer sleeps again once they finish. Closing a laptop lid still puts it to sleep.`}
          resetAction={
            settings.keepAwakeWhileAgentsWork !==
            DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork ? (
              <SettingResetButton
                ariaLabel={gt`Reset keep awake while agents work to default`}
                onClick={() =>
                  updateSettings({
                    keepAwakeWhileAgentsWork: DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["keepAwakeWhileAgentsWork"]}
              checked={settings.keepAwakeWhileAgentsWork}
              onCheckedChange={(checked) =>
                updateSettings({ keepAwakeWhileAgentsWork: Boolean(checked) })
              }
              aria-label={gt`Keep awake while agents work`}
            />
          }
        />
        <SettingsRow
          {...setting("diagnostics")}
          description={gt`Processes, resource use, traces and logs.`}
          control={
            <Button
              render={
                <Link to="/settings/diagnostics" search={{ machine: environmentId ?? undefined }} />
              }
              size="sm"
              variant="outline"
            >
              <T context="verb, opens a page">Open</T>
            </Button>
          }
        />
      </SettingsSection>

      <StorageCleanupSections />
    </SettingsPageContainer>
  );
}

export function AboutSettingsPanel() {
  const subsection = useSettingsSubsection();
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const primaryPolicy = usePrimaryManagedPolicy();
  // The Welcome page sets up this computer, so it needs one.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const telemetryOff = managedTelemetryOffMessage(primaryPolicy, messages);
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt`Versions`} hideTitle variant="plain">
        {isElectron || HOSTED_APP_CHANNEL ? (
          <AboutVersionSection />
        ) : (
          <div>
            <AboutApps id={setting("app-version").id} />
          </div>
        )}
      </SettingsSection>
      <SettingsSection {...subsection("about")} hideTitle>
        {primaryPolicy ? (
          <SettingsRow
            title={gt`Organization`}
            description={gt`This environment is managed by ${{ organization: primaryPolicy.organization }}. Some settings and features follow its policy.`}
            control={
              primaryPolicy.supportUrl ? (
                <Button
                  render={
                    <a href={primaryPolicy.supportUrl} target="_blank" rel="noreferrer noopener" />
                  }
                  size="sm"
                  variant="outline"
                >
                  <T>Get help</T>
                </Button>
              ) : null
            }
          />
        ) : null}
        <MobileAppSettingsRow />
        {primaryEnvironmentId === null ? null : (
          <SettingsRow
            {...setting("welcome-page")}
            description={gt`See your agents, import projects, and set up your phone.`}
            control={
              // The agents hash opens setup itself, past the first-run sign-in step.
              <Button
                size="sm"
                variant="outline"
                render={<Link to="/welcome" hash={`agents:${primaryEnvironmentId}`} />}
              >
                <T context="verb, opens a page">Open</T>
              </Button>
            }
          />
        )}
      </SettingsSection>

      <BetterT3Section />
      <SettingsSection id="legal" title={gt`Legal`}>
        <SettingsRow
          {...setting("privacy-policy")}
          description={
            telemetryOff === undefined
              ? gt`How we handle your data, including usage data.`
              : gt`How we handle your data. ${{ telemetryOff }}`
          }
          control={
            <Button
              render={<a href={PRIVACY_POLICY_URL} target="_blank" rel="noreferrer noopener" />}
              size="sm"
              variant="outline"
            >
              <T>View policy</T>
            </Button>
          }
        />
        <SettingsRow
          {...setting("open-source-licenses")}
          description={gt`Everything T3 Code is built with.`}
          control={
            <Button
              render={<Link to="/settings/open-source-licenses" />}
              size="sm"
              variant="outline"
            >
              <T>View licenses</T>
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
