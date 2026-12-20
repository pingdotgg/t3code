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
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomValue } from "@effect/atom-react";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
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
import { isForkComposerCommand } from "@t3tools/shared/composerTrigger";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import type { ComponentProps, ReactNode } from "react";
import {
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Keyboard, Platform, View } from "react-native";
import { composerImageGallery } from "../../lib/composerImageGallery";
import { filePreviewGallery } from "../../lib/filePreviewGallery";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
  composerAttachmentUploadsAtom,
} from "../../state/composer-attachment-uploads";
import Animated, {
  type AnimatedRef,
  FadeIn,
  FadeOut,
  ReduceMotion,
  type SharedValue,
  useAnimatedReaction,
} from "react-native-reanimated";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  type ComposerDraftInsertion,
  captureComposerDraftInsertion,
  insertComposerDraftText,
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
  composerContextImportsAtom,
  getComposerDraftAfterSelection,
  useComposerDraft,
  useComposerDraftResetGeneration,
  waitForComposerContextImport,
} from "../../state/use-composer-drafts";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getQueuedRunEdit,
  keptQueuedEditAttachments,
  type QueuedRunEdit,
} from "../../state/queued-run-edit";
import type { ComposerDocumentAttachment } from "../../lib/composerContext";
import { useProject, useProjects, useVisibleThreadShells } from "../../state/entities";
import { useMentionableEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentScopeDenied } from "../../state/session";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import { ComposerAddSecretSheet } from "./ComposerAddSecretSheet";
import { useSecurePastedKeys } from "./useSecurePastedKeys";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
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
  INLINE_EDITOR_MIN_WIDTH,
  useComposerChrome,
  useCompactComposerEditor,
} from "../../components/ComposerSurface";
import { fileRoutePathSegments } from "../files/filePath";
import { ComposerActionButton, ComposerInlineControl } from "../../components/ComposerToolbar";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { ComposerModelControl } from "../../components/ComposerModelControl";
import {
  composerStripAttachments,
  type DraftComposerFileAttachment,
  type ComposerMediaSource,
} from "../../lib/composerImages";
import { composerAttachmentUploadKey } from "../../lib/composerAttachmentUploadQueue";
import {
  buildModelOptions,
  findSelectedModel,
  isModelSelectionUnavailable,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import type { RemoteClientConnectionState } from "../../lib/connection";
import { Menu } from "../../components/ui/Menu";
import {
  composerRunsDraftLocally,
  FORK_UNAVAILABLE,
  type ActiveTurnComposerAction,
  type ForkLatest,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  resolveComposerSendPresentation,
  type ComposerSendPresentation,
} from "./composerSendPresentation";
import { useSubmitAfterNativeImages } from "./useSubmitAfterNativeImages";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { ComposerPopoverAnchor } from "./ComposerPopoverAnchor";
import { ComposerQueuedEditAttachments } from "./ComposerQueuedEdit";
import { watchShownPage } from "./threadForkNavigation";
import { useComposerCommandMenu } from "./use-composer-command-menu";
import type { ComposerEnvironmentCandidate } from "@t3tools/client-runtime/composerThreadItems";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
} from "../voice-input/ComposerDictationControl";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { rawAudioChoiceAtom, voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { useReadAloudSettings } from "../read-aloud/useReadAloudSettings";
import { voiceModePreferenceAtom } from "../voice-mode/appVoiceModePlatform";
import { useThreadVoiceMode } from "../voice-mode/useThreadVoiceMode";
import { VoiceModePanel, VoiceModeStartButton } from "../voice-mode/VoiceModePanel";
import { openVoiceModeMicrophone } from "../voice-mode/voiceModeMicrophone";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { attachVoiceRecording } from "../voice-input/rawAudio";
import { hasEnvironmentVoiceCapture } from "../voice-input/voiceDestination";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import type { ExistingThreadSettingsRouteParams } from "./ThreadSettingsSheet";
import { perfProbe } from "../development/perf-probe-hooks";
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
  /** The provider's predicted next prompt; a space typed into the empty composer inserts it. */
  readonly promptSuggestion?: string | null;
  readonly contentMaxWidth?: number;
  readonly draftControls?: ReactNode;
  readonly commandMenuStyle?: ComponentProps<typeof Animated.View>["style"];
  readonly bottomInset?: number;
  /** The editor row, and its height on the UI thread, which leads the row's layout while it animates. */
  readonly rowRef?: AnimatedRef<Animated.View>;
  readonly rowHeight?: SharedValue<number>;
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
  readonly onForkLatest?: ForkLatest | undefined;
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
  readonly onPickDraftMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickDraftFiles: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onNativePasteText: (paste: ComposerTextPaste) => Promise<boolean>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  /** Present while the thread's queue is held. */
  readonly onResumeQueue: (() => Promise<void>) | null;
  /** `stillSendable` reports whether the draft is unchanged after any wait before sending. */
  readonly onSendMessage: (
    followUp?: ActiveTurnComposerAction,
    stillSendable?: () => boolean,
    voiceMode?: boolean,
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
  const button = (
    <ComposerActionButton
      accessibilityLabel={props.accessibilityLabel}
      size={props.size}
      icon={presentation.icon}
      variant="primary"
      disabled={props.disabled}
      onPress={() => props.onSend()}
    />
  );
  if (!presentation.offersFollowUpChoice || presentation.action === null || props.disabled) {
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
  const { rowRef, rowHeight } = props;
  const acceptedSuggestionRef = useRef<string | null>(null);
  const [isFocused, setIsFocused] = useState(false);
  const settingsRoutePresentedRef = useRef(false);
  const settingsSheetPresentation = useThreadSettingsSheetPresentation({
    editorRef: inputRef,
    onPresent: () => {
      if (settingsRoutePresentedRef.current) return;
      settingsRoutePresentedRef.current = true;
      // The draft composer edits the new-task flow, which owns its own settings route.
      navigation.dispatch(
        props.isDraft
          ? StackActions.push("NewTaskThreadSettings")
          : StackActions.push("ThreadSettingsSheet", {
              environmentId: props.environmentId,
              threadId: props.selectedThread.id,
              draftKey: composerDraftKey,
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
  const ownsActiveDraft = () =>
    props.isDraft || getQueuedRunEdit(composerOwnerKey)?.runId === queuedEdit?.edit.runId;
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
  const workspaceConfig = serverConfigForCwd(props.serverConfig, props.projectCwd);
  const modelUnavailable =
    props.connectionState === "connected" &&
    isModelSelectionUnavailable(
      workspaceConfig,
      currentModelSelection,
      props.selectedThread.projectId,
    );
  const selectedProviderStatus =
    workspaceConfig?.providers.find((p) => p.instanceId === currentModelSelection.instanceId) ??
    null;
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
  const handlesFork = queuedEdit === null && !props.redirectsApproval;
  const draftRunsLocally = composerRunsDraftLocally({
    text: draftMessage,
    holdsOnlyText: draftAttachments.length === 0,
    // A redirect's text answers its approval, so `/side` there is that text.
    sideChat: !props.redirectsApproval,
    usageLimits: usageLimitsOffered,
    codexFeedback: selectedProviderStatus?.driver === "codex",
    fork: handlesFork && draftContext === undefined,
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
    },
    messages,
  );
  const sendLabel = sendPresentation.label;
  const openUsageLimits = useCallback(() => {
    const report = collectProviderUsageLimits(
      currentModelSelection.instanceId,
      props.serverConfig?.providers ?? [],
      props.serverConfig?.usageLimitSources ?? [],
      Date.now(),
      currentModelSelection.model,
    );
    onShowUsageLimits(report);
    if (!report) {
      Dialog.alert(
        gt`Usage limits unavailable`,
        gt`This provider does not currently report limits.`,
      );
    }
    return report !== null;
  }, [currentModelSelection, props.serverConfig, onShowUsageLimits, gt]);

  const mentionableEnvironments = useMentionableEnvironments();
  // Mentions name any model for the agent, so they aren't limited to models this thread can switch to.
  const mentionModelOptions = buildModelOptions(
    props.serverConfig,
    currentModelSelection,
    undefined,
    props.selectedThread.projectId,
  );
  const supportsPastedSecretFiles = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.pastedSecretFiles === true,
  );
  const mayStorePastedSecret = useAtomValue(
    serverEnvironment.storePastedSecret.permissionAtom(props.environmentId),
  );
  const canAddSecret = props.canOperateThread && mayStorePastedSecret && supportsPastedSecretFiles;
  const offerToSecurePastedKeys = useSecurePastedKeys({
    environmentId: props.environmentId,
    threadId: props.selectedThread.id,
    draftKey: composerDraftKey,
    canStore: canAddSecret,
    canFill: props.canOperateThread,
  });
  const [addingSecret, setAddingSecret] = useState<{
    readonly target: ComposerDraftInsertion;
    readonly takenNames: readonly string[];
  } | null>(null);
  // A caret, never a selection: edits made while the sheet is open must not be replaced.
  const openAddSecret = (target: ComposerDraftInsertion) =>
    setAddingSecret({
      target: { ...target, end: target.start },
      takenNames: pastedSecretReferenceFiles(target.text).map((ref) => ref.name),
    });
  const insertSecretReference = (reference: string) => {
    const target = addingSecret?.target;
    if (!target) return;
    const before = target.text[target.start - 1];
    const prefix = before !== undefined && !/\s/u.test(before) ? " " : "";
    insertComposerDraftText(composerDraftKey, `${prefix}${reference} `, target);
  };
  const composerMenu = useComposerCommandMenu({
    projects,
    draftMessage: draftMessage,
    ownerKey: composerDraftKey,
    environmentId: props.environmentId,
    threadShells: useVisibleThreadShells(draftMessage.includes("@")),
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
    onOpenModelPicker: settingsSheetPresentation.open,
    modelOptions: mentionModelOptions,
    modelProviders: props.serverConfig?.providers,
    ...(props.onFreshSession === undefined ? {} : { onFreshSession: props.onFreshSession }),
    onForkLatest: props.onForkLatest,
    offersSideChat: props.offersSideChat === true,
    ...(canAddSecret ? { onAddSecret: openAddSecret } : {}),
  });
  const rawAudioEnabled = useAtomValue(rawAudioChoiceAtom);
  const showingAudioHint = useRef(false);
  const closeInspectorSheet = use(InspectorSheetContext);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const maxAudioBytes =
    props.serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const acceptsAudio =
    hasEnvironmentVoiceCapture &&
    maxAudioBytes !== undefined &&
    findSelectedModel(selectedProviderStatus ?? undefined, currentModelSelection.model)
      ?.supportsAudioInput === true;
  const composerLocked = props.interactionLocked === true || queuedEdit?.saving === true;
  const voiceInput = useVoiceInputController({
    disabled: composerLocked,
    ownerKey: composerDraftKey,
    recordingHandler:
      acceptsAudio && rawAudioEnabled
        ? (uri, { signal }) =>
            attachVoiceRecording({
              draftKey: composerDraftKey,
              uri,
              signal,
              maxBytes: maxAudioBytes,
              readExistingCount: () => {
                if (!queuedEdit) return 0;
                const edit = getQueuedRunEdit(composerOwnerKey);
                if (edit?.runId !== queuedEdit.edit.runId) return null;
                return keptQueuedEditAttachments(
                  edit,
                  getComposerDraftSnapshot(composerDraftKey).context,
                ).length;
              },
            })
        : null,
    label: props.selectedThread.title || gt`Untitled thread`,
    readDraftMessage: () => getComposerDraftSnapshot(composerDraftKey).text,
    waitForDraft: (signal) => waitForComposerContextImport(composerDraftKey, signal),
    readResetGeneration,
    selection: composerMenu.selection,
    readSelection: () => captureComposerDraftInsertion(composerDraftKey),
    hidden: props.hidden,
    onChangeDraftMessage: (text, selection) => {
      setComposerDraftText(composerDraftKey, text);
      rememberComposerDraftSelection(composerDraftKey, text, selection);
    },
    onChangeSelection: composerMenu.onSelectionChange,
  });
  const startVoiceInput = () => {
    if (showingAudioHint.current) return;
    if (!acceptsAudio || rawAudioEnabled !== undefined) return void voiceInput.start();
    showingAudioHint.current = true;
    const dismiss = () => {
      showingAudioHint.current = false;
    };
    void savePreferences({ rawAudioEnabled: false });
    Dialog.alert(
      gt`Raw audio`,
      gt`This model accepts audio. You can turn on raw audio in Voice settings.`,
      [
        { text: gt`Cancel`, style: "cancel", onPress: dismiss },
        {
          text: gt`Voice settings`,
          onPress: () => {
            dismiss();
            const openVoice = () => navigation.navigate("SettingsVoice");
            if (closeInspectorSheet) closeInspectorSheet(openVoice);
            else openVoice();
          },
        },
        {
          text: gt`Start dictation`,
          onPress: () => {
            dismiss();
            void voiceInput.start();
          },
        },
      ],
      { onDismiss: dismiss },
    );
  };
  const voiceModeOffered = useAtomValue(voiceModePreferenceAtom);
  const readAloudProvider = useReadAloudSettings().provider;
  const { session: voiceInputSession } = useAtomValue(voiceInputAtom);
  const [voiceModeSend, setVoiceModeSend] = useState<{
    readonly text: string;
    readonly canDispatch: () => boolean;
    readonly resolve: (messageId: MessageId | null | undefined) => void;
  } | null>(null);
  const voiceMode = useThreadVoiceMode({
    threadRef: { environmentId: props.environmentId, threadId: props.selectedThread.id },
    enabled: voiceModeOffered && readAloudProvider !== "off",
    connected: props.connectionState === "connected",
    hidden: props.hidden,
    composer: {
      openMicrophone: (signal) =>
        openVoiceModeMicrophone(
          voiceInputSession,
          {
            ownerKey: composerDraftKey,
            start: () => voiceInput.start("voice-mode"),
            readDraft: () => getComposerDraftSnapshot(composerDraftKey).text,
          },
          signal,
        ),
      readComposer: (transcript) => {
        const draft = getComposerDraftSnapshot(composerDraftKey);
        return {
          rawAudio: acceptsAudio && rawAudioEnabled === true,
          connected: props.connectionState === "connected",
          hasContent:
            draft.text.trim() !== transcript.trim() ||
            draft.attachments.length > 0 ||
            draft.context !== undefined ||
            queuedEdit !== null,
        };
      },
      submit: (text) =>
        new Promise((resolve) => {
          const { controller } = voiceMode;
          const pending = controller.state;
          setVoiceModeSend({
            text,
            resolve,
            canDispatch: () => controller.canDispatch(pending, text),
          });
        }),
    },
  });
  const voiceModeActive = voiceMode.state.phase !== "off";
  // While Voice Mode listens, the draft is its transcript; typing or a tap on Send would change
  // what it sends.
  const voiceModeHoldsDraft =
    voiceMode.state.phase === "starting" ||
    voiceMode.state.phase === "listening" ||
    voiceMode.state.phase === "finalizing" ||
    voiceMode.state.phase === "submitting";
  const voiceModeUnavailableReason =
    readAloudProvider === "off"
      ? gt`Turn on Read aloud in Voice settings to hear replies.`
      : acceptsAudio && rawAudioEnabled === true
        ? gt`Voice Mode needs transcripts. Turn off Raw audio in Voice settings.`
        : voiceInput.isBusy
          ? gt`Finish voice input first.`
          : null;
  const isEditorLocked = composerLocked || voiceInput.freezesEditor || voiceModeHoldsDraft;
  const isSubmissionLocked = composerLocked || voiceInput.blocksSubmission;
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    messages,
    voiceInput.rawAudio,
  );
  const isRecordingDictation = voiceInput.state.phase === "recording";
  const showDictationLevel =
    isRecordingDictation ||
    voiceInput.state.phase === "transcribing" ||
    voiceInput.state.phase === "post-processing";
  // The spoken message is the content, so Send takes the slot an empty draft gives to Stop or Resume.
  const dictationOwnsSend = isRecordingDictation || voiceInput.sendPending;
  const isExpanded = isFocused || settingsSheetPresentation.keepsComposerExpanded;
  const showAttachmentStrip =
    isExpanded ||
    stripAttachments.some((attachment) => voiceMessageDuration(attachment) !== null) ||
    queuedEditAttachments.some((attachment) => voiceMessageDuration(attachment) !== null);
  const offeredPromptSuggestion =
    draftMessage.length === 0 ? (props.promptSuggestion ?? null) : null;
  const editorPlaceholder = offeredPromptSuggestion ?? props.placeholder;
  const editorPlaceholderHint = offeredPromptSuggestion === null ? undefined : gt`Space to use`;
  const { usesLargeControls, paddingVertical: surfacePaddingVertical } = useComposerChrome();
  const showsCommandMenu =
    !isEditorLocked &&
    composerMenu.trigger !== null &&
    composerMenu.trigger !== undefined &&
    (composerMenu.items.length > 0 || composerMenu.trigger.kind === "pull-request");
  const dictationError =
    voiceInput.state.phase === "error" &&
    (!showsCommandMenu || voiceInput.state.errorCode !== "no-speech") ? (
      <ComposerDictationError
        floating={!showsCommandMenu}
        error={voiceInput.state.error}
        code={voiceInput.state.errorCode}
        onDismiss={voiceInput.cancel}
      />
    ) : null;
  const [compactRowWidth, setCompactRowWidth] = useState(0);
  const compactAttachmentLimit = compactRowWidth >= 500 ? 3 : 1;
  // Animate only while typing; a thread switch or restored draft lands in place.
  const compactEditor = useCompactComposerEditor(
    bodyText,
    draftMessage.length > 0 || offeredPromptSuggestion !== null,
    Platform.OS === "ios" && isFocused,
  );
  useAnimatedReaction(
    () => compactEditor.rowHeight.get(),
    (height) => rowHeight?.set(height),
  );
  const nativePasteSubmit = useSubmitAfterNativeImages({
    draftKey: composerDraftKey,
    readResetGeneration,
    blocked: voiceInput.blocksSubmission,
    onPasteImages: props.onNativePasteImages,
    onSubmit: (followUp) => {
      if (canSend) void handleSend(followUp);
    },
  });

  const { pendingImages: pendingNativeImageCount, pendingText: pendingPastedTextAttachmentCount } =
    nativePasteSubmit;
  const hasEditingAttachments =
    queuedEditAttachments.length > 0 || stripAttachments.length > 0 || pendingNativeImageCount > 0;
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
  // Dictation adds the content and lifts its own lock before the queued send runs.
  const canSendAfterDictation =
    (props.canOperateThread || props.connectionState !== "connected") &&
    !contextImports[composerDraftKey] &&
    props.interactionLocked !== true &&
    queuedEdit?.saving !== true &&
    sendBlockedReason === null &&
    !modelUnavailable;
  const canSend = canSendAfterDictation && hasContent && !isSubmissionLocked;
  const canTapSend = isRecordingDictation
    ? canSendAfterDictation && pendingNativeImageCount === 0 && !voiceInput.sendPending
    : canSend;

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
  const handleFocus = () => {
    setIsFocused(true);
    settingsSheetPresentation.onEditorFocusChange(true);
    onEditorFocusChange?.(true);
  };

  const handleBlur = () => {
    setIsFocused(false);
    settingsSheetPresentation.onEditorFocusChange(false);
    onEditorFocusChange?.(false);
  };
  /** The id of the message the thread will show, null when nothing was sent, or undefined when the send failed. */
  const handleSend = async (
    followUp?: ActiveTurnComposerAction,
    voiceSend?: NonNullable<typeof voiceModeSend>,
  ): Promise<MessageId | null | undefined> => {
    if (isSubmissionLocked || sendBlockedReason !== null) return null;
    // Native can accept a paste before the render that disables Send.
    if (voiceSend ? nativePasteSubmit.isPending() : nativePasteSubmit.deferSend(followUp))
      return null;
    if (usageLimitsOffered && isUsageLimitsCommand(draftMessage) && draftAttachments.length === 0) {
      if (openUsageLimits()) onChangeDraftMessage("");
      return null;
    }
    const threadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
    if (inFlightThreadIdsRef.current.has(threadKey)) return null;
    inFlightThreadIdsRef.current.add(threadKey);
    const stillOnSourcePage = watchShownPage();
    const flushed = await inputRef.current?.flushPendingInput();
    if (
      !flushed ||
      !ownsActiveDraft() ||
      (voiceSend
        ? nativePasteSubmit.isPending() ||
          !voiceSend.canDispatch() ||
          getComposerDraftSnapshot(composerDraftKey).text !== voiceSend.text
        : nativePasteSubmit.deferSend(followUp)) ||
      appAtomRegistry.get(composerContextImportsAtom)[composerDraftKey]
    ) {
      inFlightThreadIdsRef.current.delete(threadKey);
      return null;
    }
    const draftAtSend = getComposerDraftSnapshot(composerDraftKey);
    if (
      handlesFork &&
      draftAtSend.attachments.length === 0 &&
      draftAtSend.context === undefined &&
      isForkComposerCommand(draftAtSend.text)
    ) {
      inFlightThreadIdsRef.current.delete(threadKey);
      if (!stillOnSourcePage()) return null;
      if (!props.onForkLatest) {
        Dialog.alert(messages(FORK_UNAVAILABLE));
        return null;
      }
      await props.onForkLatest(() => {
        const draft = getComposerDraftSnapshot(composerDraftKey);
        if (
          !ownsActiveDraft() ||
          nativePasteSubmit.isPending() ||
          appAtomRegistry.get(composerContextImportsAtom)[composerDraftKey] ||
          draft.text !== draftAtSend.text ||
          draft.attachments.length > 0 ||
          draft.context !== undefined
        )
          return false;
        onChangeDraftMessage("");
        return true;
      });
      return null;
    }
    const stillSendable = () => {
      const draft = getComposerDraftSnapshot(composerDraftKey);
      return (
        !nativePasteSubmit.isPending() &&
        draft.text === draftAtSend.text &&
        draft.attachments.length === draftAtSend.attachments.length &&
        draft.attachments.every(
          (attachment, index) => attachment.id === draftAtSend.attachments[index]?.id,
        )
      );
    };
    const sent = await settlePromise(() =>
      onSendMessage(followUp, stillSendable, voiceSend !== undefined),
    );
    inFlightThreadIdsRef.current.delete(threadKey);
    if (AsyncResult.isFailure(sent)) {
      console.error("[composer] send failed", squashAtomCommandFailure(sent));
      return undefined;
    }
    if (sent.value === null) return null;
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
      projectTitle: props.environmentLabel ?? "T3 Code",
    });
    return sent.value;
  };

  const voiceModeSendTaken = useRef<typeof voiceModeSend>(null);
  const sendForVoiceMode = useEffectEvent((pending: NonNullable<typeof voiceModeSend>) => {
    if (voiceModeSendTaken.current === pending) return;
    voiceModeSendTaken.current = pending;
    const draft = getComposerDraftSnapshot(composerDraftKey);
    if (
      !pending.canDispatch() ||
      !canSend ||
      draft.text !== pending.text ||
      draft.attachments.length > 0 ||
      draft.context !== undefined ||
      queuedEdit !== null
    ) {
      pending.resolve(null);
      return;
    }
    void handleSend(undefined, pending).then(pending.resolve, () => pending.resolve(undefined));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends Voice Mode's transcript from the render that holds it, once dictation has released the composer
  useEffect(() => {
    if (voiceModeSend && !voiceInput.blocksSubmission) sendForVoiceMode(voiceModeSend);
  }, [voiceModeSend, voiceInput.blocksSubmission]);

  const handleDictationSend = (followUp?: ActiveTurnComposerAction) => {
    // Native paste events can precede the render that disables Send.
    if (!canTapSend || nativePasteSubmit.isPending()) return;
    voiceInput.queueSend(nativePasteSubmit.afterDictation(followUp));
  };
  const submitDraft = voiceModeHoldsDraft
    ? () => undefined
    : isRecordingDictation
      ? handleDictationSend
      : handleSend;

  const lockedProviderInstanceId = props.canSwitchProvider
    ? undefined
    : currentModelSelection.instanceId;
  const modelOptions = buildModelOptions(
    workspaceConfig,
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
    settingsSheetPresentation.open();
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
            disabled={isEditorLocked}
            onRemove={queuedEdit.onRemoveExistingAttachment}
          />
        </Animated.View>
      ) : null}
      {stripAttachments.length > 0 || pendingNativeImageCount > 0 ? (
        <Animated.View
          className="px-[14px] pb-2.5 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerAttachmentStrip
            environmentId={props.environmentId}
            attachments={stripAttachments}
            pendingImageCount={pendingNativeImageCount}
            onRemove={isEditorLocked ? () => undefined : props.onRemoveDraftImage}
            onPressPreview={isEditorLocked ? undefined : onPressPreview}
            onPressVideo={isEditorLocked ? undefined : onPressVideo}
            onPressDocument={
              isEditorLocked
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
        onPress={openSettings}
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

  return (
    <Animated.View
      onLayout={(event) => props.onHeightChange?.(event.nativeEvent.layout.height)}
      className="px-[12px]"
      style={{
        paddingTop: 6,
        paddingBottom: (props.bottomInset ?? 0) + THREAD_COMPOSER_BOTTOM_GUTTER,
        backgroundColor:
          Platform.OS === "android" ? themeColorWithAlpha(composerPanel, 1) : undefined,
      }}
    >
      {/* Use a plain View: Reanimated Animated.View drops experimental_backgroundImage on Android. */}
      <View
        className={
          Platform.OS === "android"
            ? "hidden"
            : "absolute inset-0 bg-linear-to-b from-screen/0 via-screen/60 to-screen/90"
        }
        pointerEvents="none"
      />
      <Animated.View
        className="relative w-full self-center"
        style={{ maxWidth: props.contentMaxWidth }}
      >
        {props.draftControls}
        {showsCommandMenu || showDictationLevel ? (
          <ComposerPopoverAnchor passthrough={!showsCommandMenu}>
            <Animated.View
              className="gap-2"
              style={showsCommandMenu ? props.commandMenuStyle : undefined}
            >
              {showsCommandMenu && composerMenu.trigger ? (
                <ComposerCommandPopover
                  items={composerMenu.items}
                  triggerKind={composerMenu.trigger.kind}
                  isLoading={composerMenu.isLoading}
                  error={composerMenu.error}
                  onSelect={async (item) => {
                    if (
                      !showDictationLevel &&
                      voiceInput.dictationEdit.idFor(draftMessage) === undefined
                    ) {
                      composerMenu.onSelect(item);
                      return;
                    }
                    const generation = readResetGeneration();
                    const stillOnSourcePage = watchShownPage();
                    const flushed = await inputRef.current?.flushPendingInput();
                    if (
                      !flushed ||
                      !stillOnSourcePage() ||
                      !inputRef.current ||
                      !ownsActiveDraft() ||
                      !voiceInput.canApplySuggestion() ||
                      inFlightThreadIdsRef.current.has(composerOwnerKey) ||
                      generation !== readResetGeneration()
                    )
                      return;
                    composerMenu.onSelect(item, captureComposerDraftInsertion(composerDraftKey));
                  }}
                />
              ) : null}
              {showDictationLevel && !voiceModeActive ? (
                <ComposerDictationLevelPill audioLevels={voiceInput.audioLevels} />
              ) : null}
            </Animated.View>
          </ComposerPopoverAnchor>
        ) : null}

        {selectedProviderStatus?.compatibilityAdvisory?.message &&
        (selectedProviderStatus.compatibilityAdvisory.status === "unsupported" ||
          selectedProviderStatus.compatibilityAdvisory.status === "broken") ? (
          <Text
            accessibilityRole={
              selectedProviderStatus.compatibilityAdvisory.status === "broken" ? "alert" : undefined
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
        {/* The menu owns the popover. Let silence wait, but keep other errors dismissible. */}
        {dictationError && !showsCommandMenu ? (
          <ComposerPopoverAnchor passthrough={voiceInput.state.errorCode === "no-speech"}>
            {dictationError}
          </ComposerPopoverAnchor>
        ) : null}
        {modelUnavailable ? (
          <Button
            label={gt`Model unavailable. Open model settings.`}
            tone="text"
            onPress={openSettings}
          />
        ) : null}
        {voiceModeActive ? (
          <View className="pb-2">
            <VoiceModePanel
              state={voiceMode.state}
              controller={voiceMode.controller}
              audioLevels={voiceInput.audioLevels}
            />
          </View>
        ) : null}

        <ComposerSurface
          animateLayout={false}
          style={{
            borderRadius: usesLargeControls ? 31 : 27,
            borderCurve: "circular",
            overflow: "hidden",
            paddingVertical: surfacePaddingVertical,
          }}
        >
          {showsCommandMenu ? dictationError : null}
          {showAttachmentStrip ? editingAttachments : null}
          {attachmentBlockReason !== null ? (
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
                {attachmentBlockReason}
              </Text>
            </View>
          ) : null}
          <View
            onLayout={(event) => {
              compactEditor.onRowLayout(event);
              setCompactRowWidth(event.nativeEvent.layout.width);
            }}
          >
            <View className="flex-row items-end">
              <ComposerAttachmentButton
                size={usesLargeControls ? "large" : "regular"}
                disabled={isEditorLocked}
                supportsFiles={
                  props.serverConfig?.environment.capabilities.fileAttachments !== undefined
                }
                onPickMedia={props.onPickDraftMedia}
                onPickFiles={props.onPickDraftFiles}
                {...(canAddSecret
                  ? {
                      onAddSecret: () =>
                        openAddSecret(captureComposerDraftInsertion(composerDraftKey)),
                    }
                  : {})}
              />
              {addingSecret ? (
                <ComposerAddSecretSheet
                  environmentId={props.environmentId}
                  threadId={props.selectedThread.id}
                  takenNames={addingSecret.takenNames}
                  onAdded={insertSecretReference}
                  onClose={() => setAddingSecret(null)}
                />
              ) : null}
              <Animated.View
                ref={rowRef}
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
              <Animated.View style={compactEditor.editorStyle}>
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
                  readOnly={isEditorLocked}
                  onContextPasteStart={nativePasteSubmit.beginContextPaste}
                  acceptPendingContextPaste={voiceInput.sendPending && !composerLocked}
                  skills={composerMenu.skills}
                  selection={composerMenu.selection}
                  dictationEdit={voiceInput.dictationEdit}
                  onChangeText={(text) => {
                    perfProbe?.key();
                    // Native readOnly blocks new input. Events already accepted before a queued send still belong to this draft.
                    if (composerLocked || !ownsActiveDraft()) return;
                    // Mobile has no Tab key; a leading space has no other use in an empty draft.
                    if (offeredPromptSuggestion !== null && text === " ") {
                      const end = offeredPromptSuggestion.length;
                      props.onChangeDraftMessage(offeredPromptSuggestion);
                      // The typed space's caret is reported next and would be paired with the suggestion.
                      acceptedSuggestionRef.current = offeredPromptSuggestion;
                      // UIKit places its caret after the typed space once this edit returns.
                      requestAnimationFrame(() =>
                        inputRef.current?.setSelection({ start: end, end }),
                      );
                      return;
                    }
                    const previous = getComposerDraftSnapshot(composerDraftKey).text;
                    props.onChangeDraftMessage(text);
                    offerToSecurePastedKeys(previous, text);
                  }}
                  onSelectionChange={(selection) => {
                    const accepted = acceptedSuggestionRef.current;
                    acceptedSuggestionRef.current = null;
                    if (accepted === null) {
                      composerMenu.onSelectionChange(selection);
                      return;
                    }
                    const caret = { start: accepted.length, end: accepted.length };
                    rememberComposerDraftSelection(composerDraftKey, accepted, caret);
                    composerMenu.onSelectionChange(caret);
                  }}
                  onPasteImages={(uris) => {
                    if (isEditorLocked) return;
                    void nativePasteSubmit.pasteImages(uris);
                  }}
                  onPasteImagesPending={nativePasteSubmit.imagesPending}
                  onPasteText={(paste) => {
                    if (composerLocked || !ownsActiveDraft()) return;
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
                    const retained = getComposerDraftAfterSelection(composerDraftKey, {
                      text: paste.value,
                      ...paste.selection,
                    });
                    const keptCount =
                      queuedEdit === null
                        ? 0
                        : keptQueuedEditAttachments(queuedEdit.edit, retained.context).length;
                    const canAttach =
                      maxBytes !== null &&
                      retained.attachments.length + keptCount <
                        PROVIDER_SEND_TURN_MAX_ATTACHMENTS &&
                      new TextEncoder().encode(paste.text).byteLength <= maxBytes;
                    if (
                      pastedTextDisposition({
                        text: paste.text,
                        wouldExceedInputLimit,
                        canAttach: true,
                      }) === "attachment"
                    ) {
                      if (!canAttach && !wouldExceedInputLimit) {
                        insertPaste();
                        return;
                      }
                      const finish = nativePasteSubmit.beginTextPaste();
                      if (canAttach) {
                        void props.onNativePasteText(paste).then(finish, () => finish(false));
                      } else {
                        finish(false);
                        Dialog.alert(
                          gt`Pasted text is too large for this message`,
                          gt`Remove some text or an attachment, then paste again.`,
                        );
                      }
                      return;
                    }
                    insertPaste();
                  }}
                  placeholder={editorPlaceholder}
                  placeholderHint={editorPlaceholderHint}
                  onFocus={handleFocus}
                  onBlur={handleBlur}
                  onSubmit={(alternate) =>
                    void submitDraft(
                      alternate && sendPresentation.alternate !== null
                        ? sendPresentation.alternate
                        : undefined,
                    )
                  }
                  submitTitle={sendPresentation.label}
                  alternateSubmitTitle={
                    sendPresentation.alternate === null
                      ? sendPresentation.label
                      : messages(FOLLOW_UP_ACTION_LABEL[sendPresentation.alternate])
                  }
                  {...compactEditor.editorProps}
                  textStyle={{
                    ...bodyText,
                    color: foregroundColor,
                  }}
                />
              </Animated.View>
              {!showAttachmentStrip && stripAttachments.length > 0 ? (
                <View className="h-[44px] shrink-0 flex-row items-center gap-1 pl-1">
                  {stripAttachments.slice(0, compactAttachmentLimit).map((attachment) => (
                    <ComposerAttachmentThumbnail
                      environmentId={props.environmentId}
                      key={attachment.id}
                      attachment={attachment}
                      size={30}
                      borderRadius={8}
                      compact
                      onPressPreview={isEditorLocked ? undefined : onPressPreview}
                      onPressVideo={isEditorLocked ? undefined : onPressVideo}
                    />
                  ))}
                  {stripAttachments.length > compactAttachmentLimit ? (
                    <View className="size-[30px] items-center justify-center rounded-lg bg-subtle-strong">
                      <Text className="text-foreground-muted text-2xs font-t3-bold">
                        +{stripAttachments.length - compactAttachmentLimit}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
              <View
                className="min-w-0 shrink flex-row items-center"
                style={
                  compactEditor.isExpanded ? { flex: 1, justifyContent: "flex-end" } : undefined
                }
              >
                <Animated.View
                  key={compactEditor.isExpanded ? "expanded" : "compact"}
                  className="min-w-0 shrink flex-row items-center"
                  entering={compactEditor.toolbarControlsEntering}
                >
                  {compactControl}
                  {modelControl}
                </Animated.View>
                {/* Voice Mode records through dictation, so the two take turns. */}
                {voiceModeActive ? null : (
                  <ComposerDictationButton
                    size={usesLargeControls ? "large" : "regular"}
                    state={voiceInput.state}
                    statusLabel={voicePresentation.statusLabel}
                    rawAudio={acceptsAudio && rawAudioEnabled === true}
                    isAvailable={voiceInput.isAvailable}
                    disabled={isSubmissionLocked}
                    onStart={startVoiceInput}
                    onStop={voiceInput.stop}
                    onCancel={voiceInput.cancel}
                  />
                )}
                {showStopAction && !dictationOwnsSend ? (
                  <ComposerActionButton
                    size={usesLargeControls ? "large" : "regular"}
                    accessibilityLabel={gt`Stop agent`}
                    icon="stop.fill"
                    variant="danger"
                    disabled={!props.canOperateThread}
                    onPress={props.onStopThread}
                  />
                ) : showResumeAction && !dictationOwnsSend ? (
                  <ComposerActionButton
                    size={usesLargeControls ? "large" : "regular"}
                    accessibilityLabel={gt`Resume thread`}
                    icon="play"
                    disabled={!props.canOperateThread || resumingQueue}
                    onPress={() => void handleResumeQueue()}
                  />
                ) : voiceModeOffered &&
                  (voiceModeActive || voiceInput.isAvailable) &&
                  ((!hasContent && !dictationOwnsSend) || voiceModeHoldsDraft) ? (
                  <VoiceModeStartButton
                    size={usesLargeControls ? "large" : "regular"}
                    active={voiceModeActive}
                    unavailableReason={voiceModeUnavailableReason}
                    onStart={() => {
                      Keyboard.dismiss();
                      void voiceMode.controller.start({
                        environmentId: props.environmentId,
                        threadId: props.selectedThread.id,
                      });
                    }}
                    onExit={() => voiceMode.controller.end()}
                  />
                ) : (
                  <SendActionButton
                    size={usesLargeControls ? "large" : "regular"}
                    accessibilityLabel={sendBlockedReason ?? sendLabel}
                    presentation={sendPresentation}
                    disabled={!canTapSend || voiceModeHoldsDraft}
                    onSend={submitDraft}
                  />
                )}
              </View>
            </View>
          </View>
        </ComposerSurface>

        {props.connectionState === "connected" && operateDenied ? (
          <Text className="pt-2 text-xs text-foreground-muted">
            <T>This connection cannot control this task. You can still edit your draft.</T>
          </Text>
        ) : null}
      </Animated.View>

      <VideoPreviewModal source={previewVideo} onRequestClose={closePreview} />
      <FilePreviewModal source={previewFile} onRequestClose={closePreview} />
    </Animated.View>
  );
};
