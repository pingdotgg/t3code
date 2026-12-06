import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import type { ComposerTextPaste } from "../../native/T3ComposerEditor.types";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { isSkillReloadCommand } from "@t3tools/client-runtime/providerSkills";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomValue } from "@effect/atom-react";
import { mobilePreferencesAtom } from "../../state/preferences";
import { selectThreadModel } from "../../state/thread-model-selection";
import {
  describeModelPresetEffort,
  presetSelectionKey,
  resolveModelPreset,
} from "../../lib/modelPresets";
import {
  ModelPresetRail,
  resolveAndroidPresetRailBounds,
  type ModelPresetChoice,
  type ModelPresetRailHandle,
} from "./ModelPresetRail";
import {
  modelFamilyAccent,
  modelSupportsPresetRuntime,
  suggestedModelPresets,
} from "./model-preset-switcher";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { dispatchHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { pastedTextDisposition, replaceTextSelection } from "@t3tools/client-runtime/text-paste";
import {
  AuthOrchestrationOperateScope,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type ServerConfig as T3ServerConfig,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import {
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  isUsageLimitsCommand,
} from "@t3tools/shared/usageLimits";
import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { Keyboard, Platform, Pressable, View, type ViewInstance } from "react-native";
import { composerImageGallery } from "../../lib/composerImageGallery";
import { filePreviewGallery } from "../../lib/filePreviewGallery";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
  composerAttachmentUploadsAtom,
  retryComposerAttachmentUpload,
} from "../../state/composer-attachment-uploads";
import Animated, {
  FadeIn,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  withTiming,
} from "react-native-reanimated";
import { MOBILE_MOTION } from "../../lib/designTokens";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { SYSTEM_FONT_FAMILY } from "../../lib/fontFamilies";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  getComposerDraftSnapshot,
  setComposerDraftText,
  composerContextImportsAtom,
  countComposerDraftAttachmentsAfterSelection,
  useComposerDraft,
  useComposerDraftResetGeneration,
} from "../../state/use-composer-drafts";
import { keptQueuedEditAttachments, type QueuedRunEdit } from "../../state/queued-run-edit";
import type { ComposerDocumentAttachment } from "../../lib/composerContext";
import { useProject, useProjects, useVisibleThreadShells } from "../../state/entities";
import { useMentionableEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { readEnvironmentScopeDenied, useEnvironmentScopeDenied } from "../../state/session";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import { useInterruptedComposerFocus } from "./use-interrupted-composer-focus";
import {
  ComposerAttachmentStrip,
  ComposerAttachmentThumbnail,
} from "../../components/ComposerAttachmentStrip";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import {
  COMPOSER_BOTTOM_GUTTER,
  COMPOSER_TRANSITION_DURATION_MS,
  ComposerSurface,
  EXPANDED_COMPOSER_MIN_VIEWPORT_HEIGHT,
  INLINE_EDITOR_MIN_WIDTH,
  useComposerChrome,
  useCompactComposerEditor,
} from "../../components/ComposerSurface";
import { fileRoutePathSegments } from "../files/filePath";
import {
  ComposerActionButton,
  ComposerInlineControl,
  ComposerToolbarRow,
} from "../../components/ComposerToolbar";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { ComposerModelControl } from "../../components/ComposerModelControl";
import {
  composerStripAttachments,
  type DraftComposerFileAttachment,
} from "../../lib/composerImages";
import { composerAttachmentUploadKey } from "../../lib/composerAttachmentUploadQueue";
import {
  buildModelOptions,
  isModelSelectionUnavailable,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import type { RemoteClientConnectionState } from "../../lib/connection";
import { Menu } from "../../components/ui/Menu";
import {
  composerRunsDraftLocally,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  resolveComposerSendPresentation,
  type ComposerSendPresentation,
} from "./composerSendPresentation";
import { useSubmitAfterNativeImages } from "./useSubmitAfterNativeImages";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { ComposerPopoverAnchor } from "./ComposerPopoverAnchor";
import { useComposerPopoverHost } from "./ComposerPopoverHost";
import { ComposerQueuedEditAttachments } from "./ComposerQueuedEdit";
import { useComposerCommandMenu } from "./use-composer-command-menu";
import type { ComposerEnvironmentCandidate } from "@t3tools/client-runtime/composerThreadItems";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  ComposerDictationCancelAction,
  ComposerDictationDraftContent,
  ComposerDictationError,
  ComposerDictationPrimaryAction,
  ComposerDictationStartAction,
  ComposerDictationStatus,
  ComposerDictationToolbar,
  useDictationAccessibilityFocus,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import type { ExistingThreadSettingsRouteParams } from "./ThreadSettingsSheet";
import { perfProbe } from "../development/perf-probe-hooks";
import { RUNTIME_MODE_CHOICES } from "./thread-settings-options";
import {
  useThreadSettingsSheetPresentation,
  type NavigationWithFinishTransitioning,
} from "./use-thread-settings-sheet-presentation";

export const COMPOSER_COLLAPSED_CHROME = 60;
export const THREAD_COMPOSER_BOTTOM_GUTTER = COMPOSER_BOTTOM_GUTTER;

const NO_MACHINES: ReadonlyArray<ComposerEnvironmentCandidate> = [];

export interface ThreadComposerProps {
  readonly isDraft?: boolean;
  readonly canOperateThread: boolean;
  readonly placeholder: string;
  readonly contentMaxWidth?: number;
  readonly viewportHeight: number;
  readonly draftControls?: ReactNode;
  readonly onSelectDraftModelPreset?: (selection: ModelSelection) => void;
  readonly modelSwitcherOpen: boolean;
  readonly registerModelPresetRailActions: (actions: ModelPresetRailHandle | null) => void;
  readonly onConfirmModelSwitcher: () => void;
  readonly onModelSwitcherOpenChange: (open: boolean) => void;
  readonly bottomInset?: number;
  readonly connectionState: RemoteClientConnectionState;
  readonly environmentLabel: string | null;
  readonly selectedThread: EnvironmentThreadShell;
  readonly reportedModelSelection?: ModelSelection | null;
  readonly hasCompactableConversation: boolean;
  /** Set while the next send compacts the thread first. */
  readonly compactBeforeSend?: {
    readonly tokens: number;
    readonly keepFullHistory: boolean;
    readonly toggleKeepFullHistory: () => void;
  } | null;
  /** Arms a fresh session for the next message; absent where `/clear` is unavailable. */
  readonly onFreshSession?: () => void;
  readonly offersSideChat?: boolean;
  readonly serverConfig: T3ServerConfig | null;
  readonly queueCount: number;
  readonly activeThreadBusy: boolean;
  /** Sending declines a pending approval and redirects the agent, so `/side` is plain text. */
  readonly redirectsApproval: boolean;
  readonly canStopThread: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly sendBlockedReason?: string | null;
  readonly interactionLocked?: boolean;
  readonly draftKey?: string;
  readonly queuedEdit?: {
    readonly edit: QueuedRunEdit;
    readonly saving: boolean;
    readonly onRemoveExistingAttachment: (attachmentId: string) => void;
  } | null;
  readonly followUpBehavior: FollowUpBehavior;
  readonly canSteerActiveTurn: boolean;
  readonly hidden: boolean;
  readonly editorRef?: RefObject<ComposerEditorHandle | null>;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftMedia: () => Promise<void>;
  readonly onPickDraftFiles: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onNativePasteText: (paste: ComposerTextPaste) => Promise<void>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  /** Present while the thread's queue is held. */
  readonly onResumeQueue: (() => Promise<void>) | null;
  /** `stillSendable` reports whether the draft is unchanged after any wait before sending. */
  readonly onSendMessage: (
    followUp?: ActiveTurnComposerAction,
    stillSendable?: () => boolean,
  ) => Promise<MessageId | null>;
  readonly onShowUsageLimits: (report: UsageLimitsReport | null) => void;
  readonly canSwitchProvider: boolean;
  readonly onHeightChange?: (height: number) => void;
  readonly onEditorFocusChange?: (focused: boolean) => void;
}

const COMPOSER_ATTACHMENT_ENTERING =
  Platform.OS === "android"
    ? FadeIn.duration(160)
    : FadeIn.delay(COMPOSER_TRANSITION_DURATION_MS).duration(160).reduceMotion(ReduceMotion.System);

const FOLLOW_UP_ACTION_LABEL = {
  queue: msg({ context: "verb, send after the current turn" })`Queue`,
  steer: msg("Steer now"),
  restart: msg("Restart turn"),
} as const;

const FOLLOW_UP_ACTION_SUBTITLE = {
  queue: msg("Run after the current turn"),
  steer: msg("Interrupt what the agent is doing"),
  restart: msg("Start the turn over with this message"),
} as const;

function SendActionButton(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly presentation: ComposerSendPresentation;
  readonly disabled: boolean;
  readonly onSend: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const { presentation } = props;
  const gt = useGT();
  const m = useMessages();
  const offersMenu =
    presentation.offersFollowUpChoice && presentation.action !== null && !props.disabled;
  const button = (
    <ComposerActionButton
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={offersMenu ? gt`Long press to choose how to send` : undefined}
      size={props.size}
      icon={presentation.icon}
      variant="primary"
      disabled={props.disabled}
      onPress={() => props.onSend()}
    />
  );
  if (!offersMenu || presentation.action === null) {
    return button;
  }
  const actions = [presentation.action, presentation.alternate].filter(
    (action): action is ActiveTurnComposerAction => action !== null,
  );
  return (
    <Menu
      accessibilityLabel={gt`Choose how to send this message`}
      shouldOpenOnLongPress
      actions={actions.map((action) => ({
        id: action,
        title: m(FOLLOW_UP_ACTION_LABEL[action]),
        subtitle: m(FOLLOW_UP_ACTION_SUBTITLE[action]),
        state: action === presentation.action ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) =>
        props.onSend(nativeEvent.event as ActiveTurnComposerAction)
      }
    >
      {button}
    </Menu>
  );
}

function readComposerUsageLimits(config: T3ServerConfig | null, selection: ModelSelection) {
  return collectProviderUsageLimits(
    selection.instanceId,
    config?.providers ?? [],
    config?.usageLimitSources ?? [],
    Date.now(),
    selection.model,
  );
}

function AndroidModelPresetRailPortal(props: { readonly children: ReactNode }) {
  const host = useComposerPopoverHost();
  const anchorRef = useRef<ViewInstance>(null);
  const [frame, setFrame] = useState<{
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const setHostContent = host?.setContent;

  const measure = () => {
    const hostView = host?.hostRef.current;
    if (!hostView) return;
    anchorRef.current?.measureLayout(hostView, (x, y, width, height) => {
      setFrame((current) =>
        current?.x === x && current.y === y && current.width === width && current.height === height
          ? current
          : { x, y, width, height },
      );
    });
  };
  const measureAnchor = useEffectEvent(measure);

  const hostLayoutVersion = host?.layoutVersion;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measures the composer anchor when the popover host resizes
  useEffect(() => {
    if (hostLayoutVersion === undefined) return;
    measureAnchor();
  }, [hostLayoutVersion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- portals the preset rail into the full-height host so Android does not clip touches above a collapsed composer
  useEffect(() => {
    measureAnchor();
    setHostContent?.(
      frame === null ? null : (
        <View
          pointerEvents="box-none"
          className="absolute top-0 z-20 justify-end"
          style={resolveAndroidPresetRailBounds(frame)}
        >
          {props.children}
        </View>
      ),
    );
  }, [frame, props.children, setHostContent]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the portaled preset rail when the switcher closes
  useEffect(
    () => () => {
      setHostContent?.(null);
    },
    [setHostContent],
  );

  if (host === null) {
    return (
      <View pointerEvents="box-none" className="absolute inset-x-0 bottom-0 z-20">
        {props.children}
      </View>
    );
  }

  return (
    <View
      ref={anchorRef}
      collapsable={false}
      pointerEvents="none"
      className="absolute inset-0"
      onLayout={measure}
    />
  );
}

export const ThreadComposer = function ThreadComposer(props: ThreadComposerProps) {
  const gt = useGT();
  const messages = useMessages();
  const project = useProject(scopeProjectRef(props.environmentId, props.selectedThread.projectId));
  const projects = useProjects();
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const composerPanel = materialTheme["--color-composer-panel"];
  const navigation = useNavigation();
  const foregroundColor = useUniwindTheme()["--color-foreground"];
  const bodyText = useComposerTextRole();
  const fallbackInputRef = useRef<ComposerEditorHandle>(null);
  const inputRef = props.editorRef ?? fallbackInputRef;
  const [isFocused, setIsFocused] = useState(false);
  const [animatedDraftKey, setAnimatedDraftKey] = useState<string | null>(null);
  const pendingPastedTextAttachmentCountRef = useRef(0);
  const pendingNativeImagePasteCountRef = useRef(0);
  const [pendingNativeImageCount, setPendingNativeImageCount] = useState(0);
  const [pendingPastedTextAttachmentCount, setPendingPastedTextAttachmentCount] = useState(0);
  const settingsRoutePresentedRef = useRef(false);
  const settingsSheetPresentation = useThreadSettingsSheetPresentation({
    editorRef: inputRef,
    onPresent: (section) => {
      if (settingsRoutePresentedRef.current) return;
      settingsRoutePresentedRef.current = true;
      // The draft composer edits the new-task flow, which owns its own settings route.
      if (section === "runtime") {
        navigation.dispatch(
          props.isDraft
            ? StackActions.push("NewTaskRuntimeSheet")
            : StackActions.push("ThreadRuntimeSheet", {
                environmentId: props.environmentId,
                threadId: props.selectedThread.id,
                draftKey: composerDraftKey,
              }),
        );
        return;
      }
      navigation.dispatch(
        props.isDraft
          ? StackActions.push("NewTaskThreadSettings", section ? { section } : undefined)
          : StackActions.push("ThreadSettingsSheet", {
              environmentId: props.environmentId,
              threadId: props.selectedThread.id,
              draftKey: composerDraftKey,
              ...(section ? { section } : {}),
            } satisfies ExistingThreadSettingsRouteParams),
      );
    },
  });
  const disposeSettingsSheetPresentation = useEffectEvent(settingsSheetPresentation.dispose);
  const wasExpandedBeforePreviewRef = useRef(false);
  const inFlightThreadIdsRef = useRef(new Set<string>());

  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [previewVideo, setPreviewVideo] = useState<VideoPreviewSource | null>(null);
  const composerOwnerKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  const composerDraftKey = props.draftKey ?? composerOwnerKey;
  const readResetGeneration = useComposerDraftResetGeneration(composerDraftKey);
  const {
    text: draftMessage,
    attachments: draftAttachments,
    context: draftContext,
  } = useComposerDraft(composerDraftKey);
  const queuedEdit = props.queuedEdit ?? null;
  const queuedEditAttachments =
    queuedEdit === null ? [] : keptQueuedEditAttachments(queuedEdit.edit, draftContext);
  const hasContent =
    draftMessage.trim().length > 0 ||
    draftAttachments.length > 0 ||
    queuedEditAttachments.length > 0;
  const showStopAction = !hasContent && props.canStopThread && queuedEdit === null;
  const onResumeQueue = props.onResumeQueue;
  const [resumingQueue, setResumingQueue] = useState(false);
  const showResumeAction =
    !hasContent && !showStopAction && queuedEdit === null && onResumeQueue !== null;
  const handleResumeQueue = async () => {
    if (resumingQueue || onResumeQueue === null) return;
    setResumingQueue(true);
    await onResumeQueue();
    setResumingQueue(false);
  };

  const operateDenied = useEnvironmentScopeDenied(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const stripAttachments = composerStripAttachments(
    draftAttachments,
    (attachment) => uploadStates[composerAttachmentUploadKey(props.environmentId, attachment.id)],
  );
  const attachmentsUploading =
    props.connectionState === "connected" &&
    composerAttachmentsStillUploading({
      environmentId: props.environmentId,
      attachments: draftAttachments,
      serverConfig: props.serverConfig,
      states: uploadStates,
    });
  const currentModelSelection = props.selectedThread.modelSelection;
  const modelUnavailable =
    props.connectionState === "connected" &&
    isModelSelectionUnavailable(
      props.serverConfig,
      currentModelSelection,
      props.selectedThread.projectId,
    );
  const selectedProviderStatus = (() => {
    if (!props.serverConfig) return null;
    return (
      props.serverConfig.providers.find(
        (p) => p.instanceId === props.selectedThread.modelSelection.instanceId,
      ) ?? null
    );
  })();
  const openDraftDocument = (attachment: ComposerDocumentAttachment) => {
    Keyboard.dismiss();
    navigation.navigate("ThreadAttachment", {
      environmentId: String(props.environmentId),
      threadId: String(props.selectedThread.id),
      attachmentId: attachment.attachmentId,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: String(attachment.sizeBytes),
      draftKey: composerDraftKey,
    });
  };
  const { onSendMessage, onChangeDraftMessage, onShowUsageLimits } = props;
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  // Updating a queued message saves `/usage-limits` as its text.
  const usageLimitsOffered =
    queuedEdit === null &&
    selectedProviderStatus !== null &&
    hasProviderUsageLimits(
      selectedProviderStatus.driver,
      props.serverConfig?.providers ?? [],
      props.serverConfig?.usageLimitSources ?? [],
    );
  const draftRunsLocally = composerRunsDraftLocally({
    text: draftMessage,
    holdsOnlyText: draftAttachments.length === 0,
    // A redirect's text answers its approval, so `/side` there is that text.
    sideChat: !props.redirectsApproval,
    usageLimits: usageLimitsOffered,
    codexFeedback: selectedProviderStatus?.driver === "codex",
    freshSession: props.onFreshSession !== undefined && draftContext === undefined,
  });
  const sendPresentation = resolveComposerSendPresentation(
    {
      editingQueuedMessage: queuedEdit !== null,
      running: props.activeThreadBusy && !draftRunsLocally,
      canSteer: props.canSteerActiveTurn,
      followUpBehavior: props.followUpBehavior,
      deliveryDeferred:
        !draftRunsLocally &&
        (props.connectionState !== "connected" || props.queueCount > 0 || attachmentsUploading),
      redirectsApproval: props.redirectsApproval,
    },
    messages,
  );
  const sendLabel = sendPresentation.label;
  const openUsageLimits = () => {
    const report = readComposerUsageLimits(props.serverConfig, currentModelSelection);
    onShowUsageLimits(report);
    if (!report) {
      Dialog.alert(
        gt`Usage limits unavailable`,
        gt`This provider does not currently report limits.`,
      );
    }
    return report !== null;
  };

  const mentionableEnvironments = useMentionableEnvironments();
  // Mentions name any model for the agent, so they aren't limited to models this thread can switch to.
  const mentionModelOptions = buildModelOptions(
    props.serverConfig,
    currentModelSelection,
    undefined,
    props.selectedThread.projectId,
  );
  const composerMenu = useComposerCommandMenu({
    projects,
    draftMessage: draftMessage,
    ownerKey: composerDraftKey,
    environmentId: props.environmentId,
    threadShells: useVisibleThreadShells(),
    environments: offersLinkedEnvironments(props.serverConfig)
      ? mentionableEnvironments
      : NO_MACHINES,
    linkedEnvironments: useLinkedEnvironments(props.environmentId),
    currentThreadId: props.selectedThread.id,
    projectCwd: props.projectCwd,
    pullRequestProjectId: props.serverConfig ? (project?.id ?? null) : null,
    pullRequestRepository: project?.repositoryIdentity?.displayName ?? null,
    threadPullRequests: props.selectedThread.pullRequests,
    selectedProviderStatus,
    hasThread: !props.isDraft,
    hasCompactableConversation: props.hasCompactableConversation,
    onChangeDraftMessage: props.onChangeDraftMessage,
    offersUsageLimits: usageLimitsOffered,
    onUsageLimits:
      usageLimitsOffered && draftAttachments.length === 0 ? openUsageLimits : undefined,
    onOpenModelPicker: () => settingsSheetPresentation.open(),
    modelOptions: mentionModelOptions,
    modelProviders: props.serverConfig?.providers,
    ...(props.onFreshSession === undefined ? {} : { onFreshSession: props.onFreshSession }),
    offersSideChat: props.offersSideChat === true,
  });
  const voiceInput = useVoiceInputController({
    ownerKey: composerDraftKey,
    label: props.selectedThread.title || gt`Untitled thread`,
    readDraftMessage: () => getComposerDraftSnapshot(composerDraftKey).text,
    selection: composerMenu.selection,
    hidden: props.hidden,
    onChangeDraftMessage: (text) => setComposerDraftText(composerDraftKey, text),
    onChangeSelection: composerMenu.onSelectionChange,
  });
  const isSubmissionLocked =
    props.interactionLocked === true || queuedEdit?.saving === true || voiceInput.blocksSubmission;
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    voiceInput.elapsedSeconds,
    messages,
  );
  const isVoiceInputPresented = voicePresentation.statusKind === "active";
  const isExpanded = isFocused || settingsSheetPresentation.keepsComposerExpanded;
  const hasRoomForExpandedEditor = props.viewportHeight >= EXPANDED_COMPOSER_MIN_VIEWPORT_HEIGHT;
  const hasQueuedAttachments = queuedEdit !== null && queuedEditAttachments.length > 0;
  const hasDraftAttachments = stripAttachments.length > 0 || pendingNativeImageCount > 0;
  const hasEditingAttachments = hasQueuedAttachments || hasDraftAttachments;
  const attachmentViewportReserve =
    (hasQueuedAttachments ? 48 : 0) + (hasDraftAttachments ? 82 : 0);
  const focusedLineLimit = hasRoomForExpandedEditor
    ? Math.max(
        4,
        Math.min(
          8,
          Math.floor(
            (props.viewportHeight - 120 - attachmentViewportReserve) / bodyText.lineHeight,
          ),
        ),
      )
    : Math.max(
        2,
        Math.min(
          4,
          Math.floor((props.viewportHeight - 80 - attachmentViewportReserve) / bodyText.lineHeight),
        ),
      );
  const { usesLargeControls, paddingVertical: surfacePaddingVertical } = useComposerChrome();
  const [compactRowWidth, setCompactRowWidth] = useState(0);
  const compactAttachmentLimit = compactRowWidth >= 500 ? 3 : 1;
  // Animate focus/blur and typing on the active draft; a thread switch or restored draft lands in place.
  const compactEditor = useCompactComposerEditor(
    bodyText,
    draftMessage,
    Platform.OS === "ios" && animatedDraftKey === composerDraftKey,
    {
      // Open or closed, the composer keeps one shape: editor above, model and controls below.
      keepExpanded: hasRoomForExpandedEditor,
      lineLimit: isFocused ? focusedLineLimit : 1,
      collapsed: !isFocused,
    },
  );
  const showsCompactDictation = isVoiceInputPresented;
  const isToolbarVisible = isVoiceInputPresented;
  const {
    startRef: dictationStartRef,
    finishRef: dictationFinishRef,
    focusStart,
    focusFinish,
  } = useDictationAccessibilityFocus();
  const attachmentBlockReason = composerAttachmentUploadBlockReason(
    {
      environmentId: props.environmentId,
      attachments: draftAttachments,
      connected: props.connectionState === "connected",
      serverConfig: props.serverConfig,
      states: uploadStates,
    },
    messages,
  );
  const contextImports = useAtomValue(composerContextImportsAtom);
  const sendBlockedReason =
    (queuedEdit?.saving === true ? gt`Saving…` : null) ??
    props.sendBlockedReason ??
    (pendingPastedTextAttachmentCount > 0 ? gt`Attaching pasted text` : null) ??
    attachmentBlockReason;
  const failedAttachmentIds = draftAttachments
    .filter(
      (attachment) =>
        uploadStates[composerAttachmentUploadKey(props.environmentId, attachment.id)]?.status ===
        "failed",
    )
    .map((attachment) => attachment.id);
  const visibleSendBlockedReason =
    sendBlockedReason !== null &&
    (attachmentBlockReason !== null ||
      pendingPastedTextAttachmentCount > 0 ||
      hasContent ||
      queuedEdit?.saving === true)
      ? sendBlockedReason
      : null;
  const canSend =
    (props.canOperateThread || props.connectionState !== "connected") &&
    hasContent &&
    !contextImports[composerDraftKey] &&
    !isSubmissionLocked &&
    !props.modelSwitcherOpen &&
    sendBlockedReason === null &&
    !modelUnavailable;

  // A pending sheet presentation or focus restore has no composer left to act on.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the pending settings sheet presentation and focus restore on unmount
  useEffect(() => () => disposeSettingsSheetPresentation(), []);

  const onPressPreview = (source: FilePreviewSource) => {
    wasExpandedBeforePreviewRef.current = isFocused;
    setPreviewVideo(null);
    setPreviewFile(
      (current) =>
        current ?? {
          ...source,
          gallery: filePreviewGallery(source, composerImageGallery(draftAttachments)),
        },
    );
  };

  const closePreview = () => {
    setPreviewFile(null);
    setPreviewVideo(null);
    if (wasExpandedBeforePreviewRef.current) {
      setTimeout(() => {
        if (navigation.isFocused()) inputRef.current?.focus();
      }, 100);
    }
  };

  const onPressVideo = (attachment: DraftComposerFileAttachment, sourceIdentifier: string) => {
    wasExpandedBeforePreviewRef.current = isFocused;
    setPreviewFile(null);
    setPreviewVideo((current) => current ?? { type: "local", attachment, sourceIdentifier });
  };

  const onEditorFocusChange = props.onEditorFocusChange;
  const interruptedFocus = useInterruptedComposerFocus({
    editorRef: inputRef,
    draftKey: composerDraftKey,
    hidden: props.hidden === true,
    onBlur: () => {
      setIsFocused(false);
      settingsSheetPresentation.onEditorFocusChange(false);
      onEditorFocusChange?.(false);
    },
  });
  const handleFocus = () => {
    interruptedFocus.onFocus();
    setIsFocused(true);
    setAnimatedDraftKey(composerDraftKey);
    settingsSheetPresentation.onEditorFocusChange(true);
    onEditorFocusChange?.(true);
  };

  const handleSend = async (followUp?: ActiveTurnComposerAction) => {
    if (isSubmissionLocked || props.modelSwitcherOpen || sendBlockedReason !== null) return;
    // Sending now would leave a still-converting pasted image out of the turn, so wait for it.
    if (nativeImageSubmit.deferSend(followUp)) return;
    if (pendingPastedTextAttachmentCountRef.current > 0) return;
    if (usageLimitsOffered && isUsageLimitsCommand(draftMessage) && draftAttachments.length === 0) {
      if (openUsageLimits()) onChangeDraftMessage("");
      return;
    }
    const threadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
    if (inFlightThreadIdsRef.current.has(threadKey)) return;
    inFlightThreadIdsRef.current.add(threadKey);
    await inputRef.current?.flushPendingInput();
    const draftAtSend = getComposerDraftSnapshot(composerDraftKey);
    const stillSendable = () => {
      const draft = getComposerDraftSnapshot(composerDraftKey);
      return (
        pendingPastedTextAttachmentCountRef.current === 0 &&
        pendingNativeImagePasteCountRef.current === 0 &&
        draft.text === draftAtSend.text &&
        draft.attachments.length === draftAtSend.attachments.length &&
        draft.attachments.every(
          (attachment, index) => attachment.id === draftAtSend.attachments[index]?.id,
        )
      );
    };
    const sent = await settlePromise(() => onSendMessage(followUp, stillSendable));
    inFlightThreadIdsRef.current.delete(threadKey);
    if (AsyncResult.isFailure(sent)) {
      console.error("[composer] send failed", squashAtomCommandFailure(sent));
      return;
    }
    if (sent.value === null) return;
    if (isSkillReloadCommand(draftAtSend.text) && props.projectCwd) {
      void refreshProviders({
        environmentId: props.environmentId,
        input: {
          instanceId: currentModelSelection.instanceId,
          cwd: props.projectCwd,
          fresh: true,
        },
      });
    }
    // Arm after send so preference reads and native Activity startup do not delay tap-frame feedback.
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: props.environmentId,
      threadTitle: props.selectedThread.title,
      projectTitle: props.environmentLabel ?? "Halo",
    });
  };

  const nativeImageSubmit = useSubmitAfterNativeImages({
    draftKey: composerDraftKey,
    readResetGeneration,
    blocked: isSubmissionLocked || props.modelSwitcherOpen || sendBlockedReason !== null,
    onPasteImages: props.onNativePasteImages,
    onSubmit: (followUp) => void handleSend(followUp),
  });

  const lockedProviderInstanceId = props.canSwitchProvider
    ? undefined
    : currentModelSelection.instanceId;
  const composerServerConfig = serverConfigForCwd(props.serverConfig, props.projectCwd);
  const modelOptions = buildModelOptions(
    composerServerConfig,
    currentModelSelection,
    lockedProviderInstanceId,
    props.selectedThread.projectId,
  );
  const currentModelOption =
    modelOptions.find(
      (option) =>
        option.selection.instanceId === currentModelSelection.instanceId &&
        option.selection.model === currentModelSelection.model,
    ) ?? null;
  const openSettings = () => {
    props.onModelSwitcherOpenChange(false);
    settingsSheetPresentation.open();
  };
  const modelPreferences = useAtomValue(mobilePreferencesAtom);
  const savedPresets = AsyncResult.isSuccess(modelPreferences)
    ? modelPreferences.value.modelPresets?.filter(
        (preset) => preset.environmentId === props.environmentId,
      )
    : undefined;
  const showPresetRail = props.modelSwitcherOpen && !props.hidden;
  const underPresetRail = {
    pointerEvents: showPresetRail ? ("none" as const) : ("auto" as const),
    accessibilityElementsHidden: showPresetRail,
    importantForAccessibility: showPresetRail
      ? ("no-hide-descendants" as const)
      : ("auto" as const),
  };
  const dimTiming = { duration: MOBILE_MOTION.enter, reduceMotion: ReduceMotion.System };
  const composerDimStyle = useAnimatedStyle(() => ({
    opacity: withTiming(showPresetRail ? 0 : 1, dimTiming),
    transform: [{ scale: withTiming(showPresetRail ? 0.96 : 1, dimTiming) }],
  }));
  const draftControlsDimStyle = useAnimatedStyle(() => ({
    opacity: withTiming(showPresetRail ? 0.25 : 1, dimTiming),
  }));
  const presetCatalog =
    showPresetRail && props.connectionState === "connected"
      ? buildModelOptions(
          composerServerConfig,
          null,
          lockedProviderInstanceId,
          props.selectedThread.projectId,
        )
      : [];
  const runtimeMode = props.selectedThread.runtimeMode;
  const currentPresetOption = presetCatalog.find(
    (option) =>
      option.selection.instanceId === currentModelSelection.instanceId &&
      option.selection.model === currentModelSelection.model,
  );
  const modelSelectionKey = showPresetRail
    ? presetSelectionKey(currentModelSelection, currentPresetOption, props.reportedModelSelection)
    : null;
  const presets =
    showPresetRail && AsyncResult.isSuccess(modelPreferences)
      ? savedPresets?.length
        ? savedPresets
        : suggestedModelPresets(
            props.environmentId,
            currentModelSelection,
            presetCatalog.filter((option) => modelSupportsPresetRuntime(option, runtimeMode)),
          )
      : [];
  const canApplyPreset =
    props.canOperateThread && !operateDenied && !isSubmissionLocked && !props.redirectsApproval;
  const stops = presets.map((preset) => {
    const option = resolveModelPreset(preset, presetCatalog);
    const displayOption =
      option ??
      modelOptions.find(
        (candidate) =>
          candidate.selection.instanceId === preset.selection.instanceId &&
          candidate.selection.model === preset.selection.model,
      );
    const provider = composerServerConfig?.providers.find(
      (candidate) => candidate.instanceId === preset.selection.instanceId,
    );
    return {
      id: preset.id,
      isDefault: preset.isDefault === true,
      selectionKey: presetSelectionKey(preset.selection),
      matchesCurrent:
        presetSelectionKey(preset.selection, option ?? currentPresetOption) === modelSelectionKey,
      label:
        preset.label?.trim() ||
        displayOption?.shortName ||
        displayOption?.label ||
        preset.selection.model,
      effort: displayOption ? describeModelPresetEffort(displayOption, preset.selection) : "",
      model: preset.selection.model,
      driver: displayOption?.providerDriver ?? provider?.driver,
      iconUrl: displayOption?.providerIconUrl ?? provider?.iconUrl,
      accentColor:
        modelFamilyAccent(
          preset.selection.model,
          displayOption?.providerDriver ?? provider?.driver,
        ) ?? displayOption?.providerBadge?.accentColor,
      available:
        canApplyPreset && option !== null && modelSupportsPresetRuntime(option, runtimeMode),
    };
  });
  const currentPresetId =
    stops.find((stop) => stop.matchesCurrent && stop.isDefault)?.id ??
    stops.find((stop) => stop.matchesCurrent)?.id;
  const applyModelPreset = (choice: ModelPresetChoice) => {
    const preset = presets.find(
      (candidate) =>
        candidate.id === choice.id &&
        presetSelectionKey(candidate.selection) === choice.selectionKey,
    );
    const option = preset && resolveModelPreset(preset, presetCatalog);
    if (
      !showPresetRail ||
      !canApplyPreset ||
      readEnvironmentScopeDenied(props.environmentId, AuthOrchestrationOperateScope) ||
      !preset ||
      !option ||
      !modelSupportsPresetRuntime(option, runtimeMode)
    )
      return;
    if (modelSelectionsEqual(currentModelSelection, preset.selection)) return;
    if (props.isDraft) {
      props.onSelectDraftModelPreset?.(preset.selection);
    } else {
      selectThreadModel(
        {
          environmentId: props.environmentId,
          threadId: props.selectedThread.id,
          draftKey: composerDraftKey,
        },
        preset.selection,
      );
    }
  };

  useFocusEffect(() => {
    if (!settingsRoutePresentedRef.current) {
      return;
    }

    settingsRoutePresentedRef.current = false;
    settingsSheetPresentation.onDismissed();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the native stack's finishTransitioning event to restore the keyboard after a sheet dismisses
  useEffect(
    () =>
      // The native-stack patch exposes UIKit dismissal completion; restore the keyboard then.
      (navigation as unknown as NavigationWithFinishTransitioning).addListener(
        "finishTransitioning",
        settingsSheetPresentation.onStackTransitionsFinished,
      ),
    [navigation, settingsSheetPresentation.onStackTransitionsFinished],
  );

  // Removable attachments: inside the card, or above the focused one-row composer.
  const editingAttachments = hasEditingAttachments ? (
    <>
      {queuedEdit !== null && queuedEditAttachments.length > 0 ? (
        <Animated.View
          className="px-[14px] pb-2.5 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerQueuedEditAttachments
            environmentId={props.environmentId}
            attachments={queuedEditAttachments}
            disabled={isSubmissionLocked}
            onRemove={queuedEdit.onRemoveExistingAttachment}
          />
        </Animated.View>
      ) : null}
      {stripAttachments.length > 0 || pendingNativeImageCount > 0 ? (
        <Animated.View
          className="px-[14px] pb-1 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerAttachmentStrip
            environmentId={props.environmentId}
            attachments={stripAttachments}
            pendingImageCount={pendingNativeImageCount}
            onRemove={isSubmissionLocked ? () => undefined : props.onRemoveDraftImage}
            onPressPreview={isSubmissionLocked ? undefined : onPressPreview}
            onPressVideo={isSubmissionLocked ? undefined : onPressVideo}
            onPressDocument={
              isSubmissionLocked
                ? undefined
                : (attachment) =>
                    openDraftDocument({
                      attachmentId: attachment.id,
                      name: attachment.name,
                      mimeType: attachment.mimeType,
                      sizeBytes: attachment.sizeBytes,
                    })
            }
          />
        </Animated.View>
      ) : null}
    </>
  ) : null;

  const runtimeChoice = RUNTIME_MODE_CHOICES.find((choice) => choice.mode === runtimeMode);
  const runtimeLabel = gt({ context: "agent permission mode setting" })`Runtime`;
  const modelControl = (
    // Only the expanded label can truncate; shrinking the icon-only control clips the icon.
    <View className={compactEditor.isExpanded ? "min-w-0 shrink" : "shrink-0"}>
      <ComposerModelControl
        size={usesLargeControls ? "large" : "regular"}
        modelOption={currentModelOption}
        selection={currentModelSelection}
        provider={selectedProviderStatus?.driver}
        reportedSelection={props.reportedModelSelection}
        prompt={draftMessage}
        surfaceColor={composerPanel}
        iconOnly={!compactEditor.isExpanded}
        onPress={() => {
          if (
            props.viewportHeight < EXPANDED_COMPOSER_MIN_VIEWPORT_HEIGHT ||
            props.redirectsApproval
          )
            openSettings();
          else props.onModelSwitcherOpenChange(!showPresetRail);
        }}
        onLongPress={openSettings}
      />
    </View>
  );

  const compactBeforeSend =
    props.compactBeforeSend && !showResumeAction && queuedEdit === null
      ? props.compactBeforeSend
      : null;
  const compactTokens = compactBeforeSend ? formatTokens(compactBeforeSend.tokens) : null;
  const compactControl =
    compactBeforeSend && compactTokens !== null ? (
      <ComposerInlineControl
        size={usesLargeControls ? "large" : "regular"}
        icon="arrow.down.right.and.arrow.up.left"
        label={compactTokens}
        selected={!compactBeforeSend.keepFullHistory}
        showChevron={false}
        disabled={!props.canOperateThread}
        accessibilityLabel={
          compactBeforeSend.keepFullHistory
            ? gt`Next send keeps all ${{ tokens: compactTokens }} tokens of history`
            : gt`Next send compacts ${{ tokens: compactTokens }} tokens of history first`
        }
        accessibilityHint={
          compactBeforeSend.keepFullHistory ? gt`Compacts first` : gt`Keeps the full history`
        }
        onPress={compactBeforeSend.toggleKeepFullHistory}
      />
    ) : null;

  const modelPresetRail = showPresetRail ? (
    <ModelPresetRail
      key={composerDraftKey}
      registerActions={props.registerModelPresetRailActions}
      activeModel={{
        label:
          currentModelOption?.shortName ?? currentModelOption?.label ?? currentModelSelection.model,
        effort: currentModelOption
          ? describeModelPresetEffort(
              currentModelOption,
              currentModelSelection,
              props.reportedModelSelection,
            )
          : "",
        model: currentModelSelection.model,
        driver: currentModelOption?.providerDriver ?? selectedProviderStatus?.driver,
        iconUrl: currentModelOption?.providerIconUrl ?? selectedProviderStatus?.iconUrl,
        accentColor:
          modelFamilyAccent(
            currentModelSelection.model,
            currentModelOption?.providerDriver ?? selectedProviderStatus?.driver,
          ) ?? currentModelOption?.providerBadge?.accentColor,
      }}
      currentPresetId={currentPresetId}
      stops={stops}
      onApply={applyModelPreset}
      onDismiss={() => props.onModelSwitcherOpenChange(false)}
      onOpenSettings={openSettings}
    />
  ) : null;

  return (
    <Animated.View
      pointerEvents={showPresetRail ? "box-none" : "auto"}
      onLayout={(event) => props.onHeightChange?.(event.nativeEvent.layout.height)}
      className="px-[12px]"
      style={{
        paddingTop: 6,
        paddingBottom: (props.bottomInset ?? 0) + THREAD_COMPOSER_BOTTOM_GUTTER,
        backgroundColor:
          Platform.OS === "android"
            ? showPresetRail
              ? "transparent"
              : themeColorWithAlpha(composerPanel, 1)
            : undefined,
      }}
    >
      {/* Use a plain View: Reanimated Animated.View drops experimental_backgroundImage on Android. */}
      <View
        className={
          Platform.OS === "android" || showPresetRail
            ? "hidden"
            : "absolute inset-0 bg-linear-to-b from-screen/0 via-screen/60 to-screen/90"
        }
        pointerEvents="none"
      />
      <Animated.View
        pointerEvents={showPresetRail ? "box-none" : "auto"}
        className="relative w-full self-center"
        style={{ maxWidth: props.contentMaxWidth }}
      >
        {props.draftControls ? (
          <Animated.View {...underPresetRail} style={draftControlsDimStyle}>
            {props.draftControls}
          </Animated.View>
        ) : null}
        {!showPresetRail &&
        !isSubmissionLocked &&
        composerMenu.trigger &&
        (composerMenu.items.length > 0 || composerMenu.trigger.kind === "pull-request") ? (
          <ComposerPopoverAnchor>
            <ComposerCommandPopover
              items={composerMenu.items}
              triggerKind={composerMenu.trigger.kind}
              isLoading={composerMenu.isLoading}
              error={composerMenu.error}
              onSelect={composerMenu.onSelect}
            />
          </ComposerPopoverAnchor>
        ) : null}

        <View {...underPresetRail}>
          {selectedProviderStatus?.compatibilityAdvisory?.message &&
          (selectedProviderStatus.compatibilityAdvisory.status === "unsupported" ||
            selectedProviderStatus.compatibilityAdvisory.status === "broken") ? (
            <Text
              accessibilityRole={
                selectedProviderStatus.compatibilityAdvisory.status === "broken"
                  ? "alert"
                  : undefined
              }
              accessibilityLiveRegion={
                selectedProviderStatus.compatibilityAdvisory.status === "broken"
                  ? "assertive"
                  : "polite"
              }
              className={
                selectedProviderStatus.compatibilityAdvisory.status === "broken"
                  ? "bg-danger px-3 py-2 text-xs text-danger-foreground"
                  : "px-3 py-2 text-xs text-foreground"
              }
            >
              {selectedProviderStatus.compatibilityAdvisory.message}
            </Text>
          ) : null}
          {modelUnavailable ? (
            <Button
              label={gt`Model unavailable. Open model settings.`}
              tone="text"
              onPress={openSettings}
            />
          ) : null}
        </View>

        <Animated.View style={composerDimStyle}>
          <ComposerSurface
            accessibilityHidden={showPresetRail}
            animateLayout={false}
            style={{
              borderRadius: usesLargeControls ? 31 : 27,
              borderCurve: "continuous",
              overflow: "hidden",
              paddingVertical: surfacePaddingVertical,
            }}
          >
            <ComposerDictationError
              error={voiceInput.state.phase === "error" ? voiceInput.state.error : null}
              errorAction={voiceInput.state.phase === "error" ? voiceInput.state.errorAction : null}
              onRetry={voiceInput.retry}
              onDismiss={voiceInput.cancel}
            />
            {isExpanded || queuedEditAttachments.length > 0 ? editingAttachments : null}
            {visibleSendBlockedReason !== null ? (
              <View className="flex-row items-center gap-1.5 px-4 py-1.5">
                <SymbolView
                  name="exclamationmark.triangle"
                  size={13}
                  tintColorClassName="accent-warning-foreground"
                  type="monochrome"
                />
                <Text
                  accessibilityRole="alert"
                  className="min-w-0 flex-1 text-xs text-warning-foreground"
                >
                  {visibleSendBlockedReason}
                </Text>
                {failedAttachmentIds.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Retry upload`}
                    hitSlop={8}
                    onPress={() => {
                      for (const id of failedAttachmentIds) {
                        retryComposerAttachmentUpload(props.environmentId, id);
                      }
                    }}
                    className="min-h-7 shrink-0 items-center justify-center rounded-full bg-subtle px-2.5 active:opacity-70"
                  >
                    <Text className="text-xs font-t3-semibold text-foreground">{gt`Retry`}</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            <View
              onLayout={(event) => {
                compactEditor.onRowLayout(event);
                setCompactRowWidth(event.nativeEvent.layout.width);
              }}
            >
              <ComposerDictationDraftContent
                className="flex-row items-end"
                compact
                hidden={showsCompactDictation}
              >
                <ComposerAttachmentButton
                  opensUpward
                  size={usesLargeControls ? "large" : "regular"}
                  disabled={isSubmissionLocked}
                  supportsFiles={props.serverConfig !== null}
                  onPickMedia={props.onPickDraftMedia}
                  onPickFiles={props.onPickDraftFiles}
                />
                <Animated.View
                  className="min-w-0 flex-1"
                  onLayout={compactEditor.onEditorLayout}
                  style={[
                    {
                      minWidth:
                        compactEditor.isExpanded ||
                        stripAttachments.length > 0 ||
                        compactControl !== null
                          ? 0
                          : INLINE_EDITOR_MIN_WIDTH,
                    },
                    compactEditor.containerStyle,
                    compactEditor.isExpanded ? { flex: 0, width: 0 } : undefined,
                  ]}
                ></Animated.View>
                {/* TalkBack orders siblings by position; outside this row the editor reads after Send. */}
                <Animated.View
                  collapsable={false}
                  nativeID={
                    Platform.OS === "android" && showPresetRail
                      ? "model-preset-rail-composer"
                      : undefined
                  }
                  style={[
                    compactEditor.editorStyle,
                    // iOS destroys a view under display: none; the editor would lose its focus and caret.
                    Platform.OS === "android" && showsCompactDictation
                      ? { display: "none" }
                      : undefined,
                  ]}
                >
                  <ComposerEditor
                    hidden={props.hidden}
                    draftKey={composerDraftKey}
                    environmentId={props.environmentId}
                    onOpenMention={(path) => {
                      Keyboard.dismiss();
                      if (props.isDraft) {
                        navigation.navigate("NewTaskFile", {
                          environmentId: String(props.environmentId),
                          cwd: props.projectCwd ?? undefined,
                          path: fileRoutePathSegments(path),
                        });
                      } else {
                        navigation.navigate("ThreadFile", {
                          environmentId: String(props.environmentId),
                          threadId: String(props.selectedThread.id),
                          path: fileRoutePathSegments(path),
                        });
                      }
                    }}
                    onOpenAttachment={openDraftDocument}
                    chipsInert={!isExpanded}
                    onInertChipPress={() => inputRef.current?.focus()}
                    ref={inputRef}
                    multiline
                    value={draftMessage}
                    // The save uses a draft snapshot; further typing would be discarded on success.
                    readOnly={isSubmissionLocked}
                    skills={composerMenu.skills}
                    selection={composerMenu.selection}
                    onChangeText={(text) => {
                      perfProbe?.key();
                      if (!isSubmissionLocked) props.onChangeDraftMessage(text);
                    }}
                    onSelectionChange={composerMenu.onSelectionChange}
                    onPasteImages={(uris) => {
                      if (isSubmissionLocked) return;
                      pendingNativeImagePasteCountRef.current += 1;
                      setPendingNativeImageCount((count) => count + uris.length);
                      void nativeImageSubmit.pasteImages(uris).finally(() => {
                        pendingNativeImagePasteCountRef.current -= 1;
                        setPendingNativeImageCount((count) => count - uris.length);
                      });
                    }}
                    onPasteImagesPending={(delta) =>
                      setPendingNativeImageCount((count) => count + delta)
                    }
                    onPasteText={(paste) => {
                      if (isSubmissionLocked) return;
                      const insertPaste = () => {
                        const insertion = replaceTextSelection({
                          value: paste.value,
                          selection: paste.selection,
                          text: paste.text,
                        });
                        const selection = { start: insertion.cursor, end: insertion.cursor };
                        props.onChangeDraftMessage(insertion.value);
                        composerMenu.onSelectionChange(selection);
                      };
                      const capabilities = props.serverConfig?.environment.capabilities;
                      const advertisedMax = capabilities?.fileAttachments?.maxUploadBytes;
                      const maxBytes =
                        advertisedMax === undefined
                          ? null
                          : clampFileAttachmentUploadBytes(advertisedMax);
                      const wouldExceedInputLimit =
                        paste.value.length -
                          Math.max(0, paste.selection.end - paste.selection.start) +
                          paste.text.length >
                        PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
                      const canAttach =
                        maxBytes !== null &&
                        countComposerDraftAttachmentsAfterSelection(composerDraftKey, {
                          text: paste.value,
                          ...paste.selection,
                        }) < PROVIDER_SEND_TURN_MAX_ATTACHMENTS &&
                        new TextEncoder().encode(paste.text).byteLength <= maxBytes;
                      if (
                        pastedTextDisposition({
                          text: paste.text,
                          wouldExceedInputLimit,
                          canAttach: true,
                        }) === "attachment"
                      ) {
                        if (canAttach) {
                          pendingPastedTextAttachmentCountRef.current += 1;
                          setPendingPastedTextAttachmentCount(
                            pendingPastedTextAttachmentCountRef.current,
                          );
                          const finishAttachment = () => {
                            pendingPastedTextAttachmentCountRef.current = Math.max(
                              0,
                              pendingPastedTextAttachmentCountRef.current - 1,
                            );
                            setPendingPastedTextAttachmentCount(
                              pendingPastedTextAttachmentCountRef.current,
                            );
                          };
                          void props
                            .onNativePasteText(paste)
                            .then(finishAttachment, finishAttachment);
                        } else if (!wouldExceedInputLimit) {
                          insertPaste();
                        } else {
                          Dialog.alert(
                            gt`Pasted text is too large for this message`,
                            gt`Remove some text or an attachment, then paste again.`,
                          );
                        }
                        return;
                      }
                      insertPaste();
                    }}
                    placeholder={props.placeholder}
                    onFocus={handleFocus}
                    onBlur={interruptedFocus.onBlur}
                    enterBehavior={showPresetRail ? "send" : undefined}
                    onSubmit={(alternate) => {
                      if (showPresetRail) {
                        dispatchHardwareKeyboardCommand("modelPresetConfirm");
                        return;
                      }
                      void handleSend(
                        alternate && sendPresentation.alternate !== null
                          ? sendPresentation.alternate
                          : undefined,
                      );
                    }}
                    submitTitle={showPresetRail ? gt`Select` : sendPresentation.label}
                    alternateSubmitTitle={
                      showPresetRail
                        ? gt`Select`
                        : sendPresentation.alternate === null
                          ? sendPresentation.label
                          : messages(FOLLOW_UP_ACTION_LABEL[sendPresentation.alternate])
                    }
                    {...compactEditor.editorProps}
                    textStyle={{
                      ...bodyText,
                      fontFamily: SYSTEM_FONT_FAMILY,
                      color: foregroundColor,
                    }}
                  />
                </Animated.View>
                {!isExpanded &&
                queuedEditAttachments.length === 0 &&
                stripAttachments.length > 0 ? (
                  <View className="h-[44px] shrink-0 flex-row items-center gap-1 pl-1">
                    {stripAttachments.slice(0, compactAttachmentLimit).map((attachment) => (
                      <ComposerAttachmentThumbnail
                        environmentId={props.environmentId}
                        key={attachment.id}
                        attachment={attachment}
                        size={30}
                        borderRadius={8}
                        compact
                        onPressPreview={isSubmissionLocked ? undefined : onPressPreview}
                        onPressVideo={isSubmissionLocked ? undefined : onPressVideo}
                        onPressDocument={
                          isSubmissionLocked
                            ? undefined
                            : (file) =>
                                openDraftDocument({
                                  attachmentId: file.id,
                                  name: file.name,
                                  mimeType: file.mimeType,
                                  sizeBytes: file.sizeBytes,
                                })
                        }
                      />
                    ))}
                    {stripAttachments.length > compactAttachmentLimit ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Show all ${{ count: stripAttachments.length }} attachments`}
                        hitSlop={7}
                        onPress={() => inputRef.current?.focus()}
                        className="size-[30px] items-center justify-center rounded-lg bg-subtle-strong active:opacity-70"
                      >
                        <Text className="text-foreground-muted text-2xs font-t3-bold">
                          +{stripAttachments.length - compactAttachmentLimit}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
                <View
                  className="min-w-0 shrink flex-row items-center"
                  style={compactEditor.isExpanded ? { flex: 1 } : undefined}
                >
                  <Animated.View
                    key={compactEditor.isExpanded ? "expanded" : "compact"}
                    className={
                      compactEditor.isExpanded
                        ? "min-w-0 flex-1 flex-row items-center"
                        : "min-w-0 shrink flex-row items-center"
                    }
                    entering={compactEditor.toolbarControlsEntering}
                  >
                    {compactControl}
                    {modelControl}
                  </Animated.View>
                  {compactEditor.isExpanded ? (
                    <Pressable
                      accessibilityLabel={
                        runtimeChoice
                          ? `${runtimeLabel}, ${messages(runtimeChoice.label)}`
                          : runtimeLabel
                      }
                      accessibilityRole="button"
                      accessibilityState={{ disabled: isSubmissionLocked }}
                      className="size-[44px] shrink-0 items-center justify-center rounded-full active:bg-subtle"
                      disabled={isSubmissionLocked}
                      onPress={() => settingsSheetPresentation.open("runtime")}
                    >
                      <SymbolView
                        name="exclamationmark.shield"
                        size={19}
                        tintColorClassName={
                          runtimeMode === "full-access"
                            ? "accent-warning-foreground"
                            : "accent-icon"
                        }
                        type="monochrome"
                      />
                    </Pressable>
                  ) : null}
                  <ComposerDictationStartAction
                    ref={dictationStartRef}
                    size={usesLargeControls ? "large" : "regular"}
                    state={voiceInput.state}
                    isAvailable={voiceInput.isAvailable}
                    disabled={isSubmissionLocked}
                    onStart={voiceInput.start}
                    onCancel={voiceInput.cancel}
                  />
                  {showStopAction ? (
                    <ComposerActionButton
                      size={usesLargeControls ? "large" : "regular"}
                      accessibilityLabel={gt`Stop agent`}
                      icon="stop.fill"
                      variant="danger"
                      disabled={!props.canOperateThread}
                      onPress={props.onStopThread}
                    />
                  ) : showResumeAction ? (
                    <ComposerActionButton
                      size={usesLargeControls ? "large" : "regular"}
                      accessibilityLabel={gt`Resume thread`}
                      icon="play"
                      disabled={!props.canOperateThread || resumingQueue}
                      onPress={() => void handleResumeQueue()}
                    />
                  ) : (
                    <SendActionButton
                      size={usesLargeControls ? "large" : "regular"}
                      accessibilityLabel={sendBlockedReason ?? sendLabel}
                      presentation={sendPresentation}
                      disabled={!canSend}
                      onSend={handleSend}
                    />
                  )}
                </View>
              </ComposerDictationDraftContent>
            </View>
            <Animated.View
              accessibilityElementsHidden={!isToolbarVisible}
              collapsable={false}
              importantForAccessibility={isToolbarVisible ? "auto" : "no-hide-descendants"}
              pointerEvents={isToolbarVisible ? "auto" : "none"}
              style={{ position: "absolute", bottom: surfacePaddingVertical, left: 0, right: 0 }}
            >
              <ComposerDictationToolbar
                showsDictation={isVoiceInputPresented}
                onShown={focusFinish}
                onHidden={focusStart}
                visible={isToolbarVisible}
              >
                <ComposerToolbarRow
                  paddingBottom={0}
                  paddingHorizontal={0}
                  paddingTop={0}
                  style={{ gap: 0 }}
                >
                  <ComposerDictationCancelAction
                    size={usesLargeControls ? "large" : "regular"}
                    presentation={voicePresentation}
                    onCancel={voiceInput.cancel}
                  />
                  <ComposerDictationStatus
                    audioLevels={voiceInput.audioLevels}
                    elapsedSeconds={voiceInput.elapsedSeconds}
                    phase={voiceInput.state.phase}
                    presentation={voicePresentation}
                  />
                  <View className="shrink-0 flex-row items-center">
                    <ComposerDictationPrimaryAction
                      ref={dictationFinishRef}
                      size={usesLargeControls ? "large" : "regular"}
                      state={voiceInput.state}
                      presentation={voicePresentation}
                      isAvailable={voiceInput.isAvailable}
                      disabled={isSubmissionLocked}
                      onStart={voiceInput.start}
                      onConfirm={voiceInput.stop}
                      onCancel={voiceInput.cancel}
                    />
                    {showStopAction ? (
                      <ComposerActionButton
                        size={usesLargeControls ? "large" : "regular"}
                        accessibilityLabel={gt`Stop agent`}
                        icon="stop.fill"
                        variant="danger"
                        disabled={!props.canOperateThread}
                        onPress={props.onStopThread}
                      />
                    ) : showResumeAction && voicePresentation.showsSend ? (
                      <ComposerActionButton
                        size={usesLargeControls ? "large" : "regular"}
                        accessibilityLabel={gt`Resume thread`}
                        icon="play"
                        disabled={!props.canOperateThread || resumingQueue}
                        onPress={() => void handleResumeQueue()}
                      />
                    ) : voicePresentation.showsSend ? (
                      <SendActionButton
                        size={usesLargeControls ? "large" : "regular"}
                        accessibilityLabel={sendBlockedReason ?? sendLabel}
                        presentation={sendPresentation}
                        disabled={!canSend}
                        onSend={handleSend}
                      />
                    ) : null}
                  </View>
                </ComposerToolbarRow>
              </ComposerDictationToolbar>
            </Animated.View>
          </ComposerSurface>
        </Animated.View>

        {props.connectionState === "connected" && operateDenied ? (
          <View {...underPresetRail}>
            <Text className="pt-2 text-xs text-foreground-muted">
              <T>This connection cannot control this task. You can still edit your draft.</T>
            </Text>
          </View>
        ) : null}
        {showPresetRail ? (
          <Pressable
            accessible={false}
            focusable={false}
            importantForAccessibility="no-hide-descendants"
            className="absolute inset-0"
            onPress={props.onConfirmModelSwitcher}
          />
        ) : null}
        {Platform.OS === "android" ? (
          showPresetRail ? (
            <AndroidModelPresetRailPortal>{modelPresetRail}</AndroidModelPresetRailPortal>
          ) : null
        ) : (
          /* Always mounted so the rail can play its exit animation. */
          <View pointerEvents="box-none" className="absolute inset-x-0 bottom-0 z-20">
            {modelPresetRail}
          </View>
        )}
      </Animated.View>

      <VideoPreviewModal source={previewVideo} onRequestClose={closePreview} />
      <FilePreviewModal source={previewFile} onRequestClose={closePreview} />
    </Animated.View>
  );
};
