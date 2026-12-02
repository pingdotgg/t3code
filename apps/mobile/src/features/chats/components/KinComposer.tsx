import { useAtomValue } from "@effect/atom-react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type KinAttachment,
  type KinChatId,
  type KinPresence,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useEffect, useImperativeHandle, useState, type Ref, type RefObject } from "react";
import { Platform, Pressable, View } from "react-native";

import { ComposerAttachmentStrip } from "../../../components/ComposerAttachmentStrip";
import * as Dialog from "../../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../../components/ui/FilePreviewModal";
import {
  VideoPreviewModal,
  type VideoPreviewSource,
} from "../../../components/ui/VideoPreviewModal";
import * as Effect from "effect/Effect";
import { prepareTurnAttachments } from "../../../lib/attachmentUpload";
import { uploadComposerAttachmentShared } from "../../../state/composer-attachment-uploads";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentUploadsAtom,
  composerAttachmentsStillUploading,
} from "../../../state/composer-attachment-uploads";
import { useServerConfigs } from "../../../state/entities";
import { kinClient } from "../state/kinClient";
import { useComposerAttachmentActions } from "../../../state/use-composer-attachment-actions";
import { ComposerAttachmentButton } from "../../threads/ComposerAttachmentButton";

import { ComposerEditor, type ComposerEditorSelection } from "../../../components/ComposerEditor";
import { AppText as Text } from "../../../components/ui/AppText";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { useSidebarWorkspaceTabs } from "../../layout/workspace/useSystemWorkspaceTabBar";
import { useComposerTextRole } from "../../settings/appearance/useScaledTextRole";
import type { ComposerSendPresentation } from "../../threads/composerSendPresentation";
import { ComposerSurface } from "../../../components/ComposerSurface";
import { SendActionButton } from "../../threads/ThreadComposer";
import { ComposerActionButton } from "../../../components/ComposerToolbar";
import { Menu } from "../../../components/ui/Menu";
import { KIN_CHAT_COPY } from "@t3tools/client-runtime/kin/kinChatFeed";
import { KIN_WORKING_COPY } from "@t3tools/client-runtime/kin/kinChatWorking";
import { kinComposerAction, type KinStopState } from "@t3tools/client-runtime/kin/kinLive";
import { useKinSendHoldNow } from "@t3tools/client-runtime/kin/react/kinSendHold";
import type { ComposerEditorHandle } from "../../../native/T3ComposerEditor.types";
import { appAtomRegistry } from "../../../state/atom-registry";
import {
  ComposerDictationCancelAction,
  ComposerDictationError,
  ComposerDictationPrimaryAction,
  ComposerDictationStartAction,
  ComposerDictationStatus,
  ComposerDictationToolbar,
} from "../../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../../voice-input/voiceInputPresentation";
import {
  appendComposerDraftAttachments,
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  removeComposerDraftAttachment,
  scheduleUnusedComposerAttachmentCleanup,
  setComposerDraftText,
  useComposerDraft,
} from "../../../state/use-composer-drafts";
import {
  kinApplyMention,
  kinMentionQuery,
  kinMentionsIn,
  type KinMentionCandidate,
} from "@t3tools/client-runtime/kin/kinGroups";
import {
  kinDocAskPlaceholder,
  kinDocRefLabel,
  kinDocSuggestStarter,
  kinPendingRefAtom,
  kinPendingRefKey,
} from "@t3tools/client-runtime/kin/kinDocs";
import { KIN_MESSAGE_MAX_LENGTH, KIN_COMPOSER_COPY } from "@t3tools/client-runtime/kin/kinOutbox";
import {
  KIN_WAITING_COPY,
  KIN_WAITING_DEFAULT,
  type KinSendChoice,
} from "@t3tools/client-runtime/kin/kinWaiting";
import type { KinWaitingControls } from "@t3tools/client-runtime/kin/react/kinWaitingHooks";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { Chip } from "../../../components/ui/Chip";
import { kinDraftKey } from "../state/kinDraftKey";
import { deliverKinOutbox, kinOutbox } from "../state/kinOutboxDelivery";
import { kinAttachmentFailure } from "../state/kinAttachmentFailure";
import { fitKinChatPhotos } from "../kinChatPhotoFit";
import { kinPickPhotosAtom } from "@t3tools/client-runtime/kin/kinDraft";
import { KIN_CHAT_PHOTO_MAX_EDGE } from "@t3tools/client-runtime/kin/kinPhotoFit";

// The native editor has no intrinsic height: it grows with its text from one line to four.
// iOS reports at most four lines of content, so a taller cap would never turn scrolling on.
const EDITOR_MIN_HEIGHT = 36;
const EDITOR_MAX_LINES = 4;
const EDITOR_INSET = 6;

const lengthFormat = new Intl.NumberFormat();
const NO_MENTIONS: ReadonlyArray<KinMentionCandidate> = [];

/** The space under the Send row while the keyboard is up, and the least it gets without one. */
export const KIN_COMPOSER_GUTTER = 12;
/** The composer's height above `bottomInset` with one line and no hint, until it's measured. */
export const KIN_COMPOSER_COLLAPSED_HEIGHT = 54;

const KIN_SEND: ComposerSendPresentation = {
  label: "Send",
  icon: "arrow.up",
  action: null,
  alternate: null,
  offersFollowUpChoice: false,
};

// T3's press-and-hold menu: its "steer" goes into the running turn now, its "queue" waits.
const CHOICE_ACTION = { now: "steer", wait: "queue" } as const satisfies Record<
  KinSendChoice,
  ActiveTurnComposerAction
>;
const KIN_SEND_CHOICE: ComposerSendPresentation = {
  ...KIN_SEND,
  action: CHOICE_ACTION[KIN_WAITING_DEFAULT],
  alternate: CHOICE_ACTION[KIN_WAITING_DEFAULT === "now" ? "wait" : "now"],
  offersFollowUpChoice: true,
};
const KIN_CHOICE_LABELS = {
  steer: { title: KIN_WAITING_COPY.sendNow, subtitle: KIN_WAITING_COPY.sendNowDetail },
  queue: { title: KIN_WAITING_COPY.wait, subtitle: KIN_WAITING_COPY.waitDetail },
};

/** Puts an unsent body back in the draft, ahead of anything typed since. */
function restoredDraft(draftKey: string, body: string) {
  const typed = getComposerDraftSnapshot(draftKey).text;
  return typed.trim().length === 0 ? body : `${body}\n\n${typed}`;
}

/** How the feed writes into the composer; each call leaves the caret after what it wrote. */
export interface KinComposerHandle {
  /** Replaces the draft and focuses the editor. */
  readonly fill: (text: string) => void;
  /** Moves an unsent message back into the draft; false once it is already going out. */
  readonly edit: (clientMessageId: string) => Promise<boolean>;
}

/**
 * The chat's text box. The draft lives in the shared composer drafts, so it survives a restart;
 * a send goes to the outbox, which shows it at once and delivers it when the host is reachable.
 * Attachments are the thread composer's: the same picker, strip, limits and upload queue. They
 * sit beside the text, not in it, since a Kin message has no context chips.
 */
export function KinComposer({
  ref,
  ...props
}: {
  readonly orgId: string;
  readonly chatId: KinChatId;
  readonly environmentId: EnvironmentId;
  /** Who reads the message; null for a direct chat whose agent this phone can't name yet. */
  readonly recipient: string | null;
  /** The host is reachable: uploads need it, though text alone can wait in the outbox. */
  readonly connected: boolean;
  /** Space under the Send row: the bottom safe area, at least `KIN_COMPOSER_GUTTER`. */
  readonly bottomInset: number;
  /** Called once the message is in the outbox, so the feed can show the end. */
  readonly onSend: () => void;
  /** Called as the box empties for a send, which starts the hold before Send can turn into Stop. */
  readonly onSending: () => void;
  /** When this person last sent in this chat, from any send path; null before any. */
  readonly sentAt: number | null;
  readonly onFocusChange?: (focused: boolean) => void;
  /** Owned by the feed, which writes into the composer through `ref`. */
  readonly editorRef: RefObject<ComposerEditorHandle | null>;
  readonly ref?: Ref<KinComposerHandle>;
  /** The group's leads, offered on `@`; a message that names one is answered by it. */
  readonly mentionable?: ReadonlyArray<KinMentionCandidate>;
  /** What an empty composer's Stop can end; null where this person can stop nothing here. */
  readonly stop: {
    readonly presence: ReadonlyArray<KinPresence>;
    readonly mayStop: (agentId: string) => boolean;
    readonly stops: ReadonlyMap<string, KinStopState>;
    readonly agentNames: ReadonlyMap<string, string>;
    readonly onStop: (wakeupId: string) => void;
  } | null;
  /** While a direct chat's agent works: a message can wait for its reply instead. */
  readonly waiting: Pick<KinWaitingControls, "add"> | null;
}) {
  const draftKey = kinDraftKey(props.environmentId, props.orgId, props.chatId);
  const draft = useComposerDraft(draftKey);
  const { editorRef } = props;
  const full = useAtomValue(kinOutbox.fullAtom(props.environmentId));
  const pendingAtom = kinPendingRefAtom(kinPendingRefKey(props.environmentId, props.chatId));
  const pending = useAtomValue(pendingAtom);
  const [contentHeight, setContentHeight] = useState(0);
  const { lineHeight } = useComposerTextRole();
  // The thread composer's sizing: larger controls on iPad and with the sidebar's tab picker.
  const deviceType = useDeviceType();
  const largeControls = useSidebarWorkspaceTabs() === "picker" || deviceType === "pad";
  const maxContentHeight = lineHeight * EDITOR_MAX_LINES;
  const editorHeight = Math.max(
    EDITOR_MIN_HEIGHT,
    Math.ceil(Math.min(maxContentHeight, contentHeight)) + 2 * EDITOR_INSET,
  );
  const [selection, setSelection] = useState<ComposerEditorSelection>({ start: 0, end: 0 });
  // Text and caret land in one render, so the native editor never keeps a caret at 0.
  const write = (text: string, caret: number) => {
    setComposerDraftText(draftKey, text);
    setSelection({ start: caret, end: caret });
    editorRef.current?.focus();
  };
  useImperativeHandle(ref, () => ({
    fill: (text) => write(text, text.length),
    edit: async (clientMessageId) => {
      const body = await kinOutbox.discard(clientMessageId);
      if (body === null) return false;
      write(restoredDraft(draftKey, body), body.length);
      return true;
    },
  }));
  // T3's dictation: it writes into this chat's draft at the cursor, as in the thread composer.
  const voice = useVoiceInputController({
    ownerKey: draftKey,
    label: props.recipient ?? "Avalon Flow chat",
    readDraftMessage: () => getComposerDraftSnapshot(draftKey).text,
    selection,
    onChangeDraftMessage: (text) => setComposerDraftText(draftKey, text),
    onChangeSelection: setSelection,
  });
  const voicePresentation = resolveVoiceComposerPresentation(voice.state, voice.elapsedSeconds);
  const showsDictation = voicePresentation.statusKind === "active";
  const controlSize = largeControls ? "large" : "regular";
  const navigation = useNavigation();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the chat losing focus; nothing focuses the box on entry, so iOS gets no focus to restore
  useEffect(
    () => navigation.addListener("blur", () => editorRef.current?.blur()),
    [navigation, editorRef],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the chat leaving the stack, which ends a doc change begun for it
  useEffect(
    () =>
      navigation.addListener("beforeRemove", () => {
        const held = appAtomRegistry.get(pendingAtom);
        if (held === null) return;
        appAtomRegistry.set(pendingAtom, null);
        if (getComposerDraftSnapshot(draftKey).text === kinDocSuggestStarter(held.ref))
          setComposerDraftText(draftKey, "");
      }),
    [navigation, pendingAtom, draftKey],
  );
  const serverConfig = useServerConfigs().get(props.environmentId) ?? null;
  // Whoever may post in a Kin chat may attach: the upload stays theirs alone until a send the
  // host checks against the chat claims it.
  const canAttach =
    useAtomValue(kinClient.send.permissionAtom(props.environmentId)) && serverConfig !== null;
  const [sending, setSending] = useState(false);
  // The text a wait was refused for, and why: said until the box changes.
  const [refused, setRefused] = useState<{ readonly text: string; readonly why: string } | null>(
    null,
  );
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [previewVideo, setPreviewVideo] = useState<VideoPreviewSource | null>(null);
  const attach = useComposerAttachmentActions({
    draftKey,
    serverConfig,
    locked: sending,
    inlineReferences: false,
    photoMaxEdge: KIN_CHAT_PHOTO_MAX_EDGE,
  });
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const hasAttachments = draft.attachments.length > 0;
  // Photos that can't go together even re-encoded: said until the set in the box changes.
  const [tooLarge, setTooLarge] = useState<{ readonly ids: string; readonly text: string } | null>(
    null,
  );
  const attachmentIds = draft.attachments.map((attachment) => attachment.id).join(",");
  const tooLargeText = tooLarge !== null && tooLarge.ids === attachmentIds ? tooLarge.text : null;
  // Money's Add › Bills opens this chat to pick its photos here.
  const pickPhotos = useAtomValue(kinPickPhotosAtom(draftKey));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the system photo picker once, when a screen asked for it and attaching is possible
  useEffect(() => {
    if (!pickPhotos || !canAttach) return;
    appAtomRegistry.set(kinPickPhotosAtom(draftKey), false);
    void attach.onPickDraftMedia();
  }, [pickPhotos, canAttach, draftKey, attach]);
  const uploading =
    hasAttachments &&
    composerAttachmentsStillUploading({
      environmentId: props.environmentId,
      attachments: draft.attachments,
      serverConfig,
      states: uploadStates,
    });
  const uploadBlock = composerAttachmentUploadBlockReason({
    environmentId: props.environmentId,
    attachments: draft.attachments,
    connected: props.connected,
    serverConfig,
    states: uploadStates,
  });
  const mentionable = props.mentionable ?? NO_MENTIONS;
  const mention =
    selection.start === selection.end
      ? kinMentionQuery(draft.text, selection.end, mentionable)
      : null;
  const length = draft.text.trim().length;
  const now = useKinSendHoldNow(props.sentAt);
  // As in a coding thread: with nothing typed or attached, the Send spot is Stop while an agent works.
  const action =
    props.stop === null
      ? ({ kind: "send" } as const)
      : kinComposerAction({
          ...props.stop,
          hasContent: length > 0 || hasAttachments,
          sentAt: props.sentAt,
          now,
        });
  const tooLong = length > KIN_MESSAGE_MAX_LENGTH;
  const canSend =
    (length > 0 || hasAttachments) &&
    !tooLong &&
    !full &&
    !voice.blocksSubmission &&
    !sending &&
    !uploading &&
    tooLargeText === null &&
    uploadBlock === null &&
    (!hasAttachments || props.connected);
  const hint = tooLong
    ? KIN_COMPOSER_COPY.tooLong(
        lengthFormat.format(length),
        lengthFormat.format(KIN_MESSAGE_MAX_LENGTH),
      )
    : full
      ? KIN_COMPOSER_COPY.tooMany
      : tooLargeText !== null
        ? tooLargeText
        : uploadBlock !== null
          ? `${uploadBlock}.`
          : hasAttachments && !props.connected
            ? "Attachments send once the server is connected."
            : refused?.text === draft.text
              ? refused.why
              : null;

  /** The uploads the host already holds for this draft, as the references a message carries. */
  const uploadedAttachments = async (
    attachments: ReturnType<typeof getComposerDraftSnapshot>["attachments"],
  ): Promise<ReadonlyArray<KinAttachment> | null> => {
    if (attachments.length === 0) return [];
    setSending(true);
    const fitted = await fitKinChatPhotos(attachments);
    if (fitted._tag === "tooLarge") {
      setSending(false);
      setTooLarge({ ids: attachments.map((one) => one.id).join(","), text: fitted.text });
      return null;
    }
    const prepared = await settlePromise(() =>
      Effect.runPromise(
        prepareTurnAttachments({
          environmentId: props.environmentId,
          attachments: fitted.attachments,
          supportsImageUploads: true,
          uploadAttachment: (attachment) =>
            uploadComposerAttachmentShared(props.environmentId, attachment),
        }),
      ),
    );
    setSending(false);
    if (AsyncResult.isFailure(prepared)) {
      const failure = kinAttachmentFailure(
        squashAtomCommandFailure(prepared),
        attachments.map((attachment) => attachment.type),
      );
      Dialog.alert(failure.title, failure.message);
      return null;
    }
    if (prepared.value.status !== "ready") return null;
    const references = prepared.value.attachments.flatMap((uploaded): Array<KinAttachment> => {
      if ("dataUrl" in uploaded) return [];
      const { id, name, mimeType, sizeBytes } = uploaded;
      return [{ type: uploaded.type, id, name, mimeType, sizeBytes }];
    });
    return references.length === fitted.attachments.length ? references : null;
  };

  const send = async (choice: KinSendChoice = KIN_WAITING_DEFAULT) => {
    if (sending) return;
    await editorRef.current?.flushPendingInput();
    const snapshot = getComposerDraftSnapshot(draftKey);
    const body = snapshot.text.trim();
    if (body.length === 0 && snapshot.attachments.length === 0) return;
    if (body.length > KIN_MESSAGE_MAX_LENGTH) return;
    if (choice === "wait" && props.waiting !== null) {
      // A kept message is text only: uploads and doc links are the host's, not this phone's.
      if (snapshot.attachments.length > 0 || appAtomRegistry.get(pendingAtom) !== null)
        return setRefused({ text: snapshot.text, why: KIN_WAITING_COPY.onlyText });
      // The same guard as Send: a second press while this one saves does nothing.
      setSending(true);
      const added = await (
        body.length > 0 ? props.waiting.add(body) : Promise.resolve("notOffered" as const)
      ).finally(() => setSending(false));
      // Not saved on this phone: the text stays as typed, and the hint line says so.
      if (added === "notSaved")
        return setRefused({ text: snapshot.text, why: KIN_WAITING_COPY.notKept });
      if (added === "added") {
        // Only once it is kept; anything typed meanwhile stays.
        const typed = getComposerDraftSnapshot(draftKey).text;
        if (typed === snapshot.text) clearComposerDraftContent(draftKey);
        else if (typed.startsWith(snapshot.text))
          setComposerDraftText(draftKey, typed.slice(snapshot.text.length));
        Haptics.selectionAsync().catch(() => undefined);
        return;
      }
    }
    const attachments = await uploadedAttachments(snapshot.attachments);
    if (attachments === null) return;
    // The outbox entry owns the uploads from here; only this device's copies are swept below.
    props.onSending();
    clearComposerDraftContent(draftKey, { deferAttachmentCleanup: true });
    const held = appAtomRegistry.get(pendingAtom);
    const queued = await kinOutbox.enqueue({
      environmentId: props.environmentId,
      chatId: props.chatId,
      body,
      attachments,
      mentions: kinMentionsIn(body, mentionable),
      ...(held === null ? {} : { refs: [held.ref] }),
    });
    if (queued._tag !== "queued") {
      setComposerDraftText(draftKey, restoredDraft(draftKey, body));
      appendComposerDraftAttachments(draftKey, snapshot.attachments);
      return;
    }
    // Best effort: devices without a haptics engine reject.
    Haptics.selectionAsync().catch(() => undefined);
    scheduleUnusedComposerAttachmentCleanup(
      snapshot.attachments.map(
        ({ uploadedAttachmentId: _id, uploadEnvironmentId: _environment, ...local }) => local,
      ),
    );
    if (appAtomRegistry.get(pendingAtom) === held) appAtomRegistry.set(pendingAtom, null);
    props.onSend();
    await deliverKinOutbox();
  };

  return (
    <View className="gap-1 px-3 pt-1.5" style={{ paddingBottom: props.bottomInset }}>
      {/* Solid, as on Android: through a fade, text scrolled behind the glass pill stays legible. */}
      <View className="absolute inset-0 bg-screen" pointerEvents="none" />
      {hint === null ? null : (
        <Text
          textRole="caption"
          accessibilityLiveRegion="polite"
          className="px-1 text-danger-foreground"
        >
          {hint}
        </Text>
      )}
      {mention === null || showsDictation ? null : (
        <View
          accessibilityRole="menu"
          accessibilityLabel={KIN_COMPOSER_COPY.agentsYouCanAsk}
          className="flex-row flex-wrap gap-2 px-1 pb-1"
        >
          {mention.matches.map((lead) => (
            <Chip
              key={lead.memberId}
              label={`@${lead.name}`}
              accessibilityLabel={`Ask ${lead.name}`}
              onPress={() => {
                const next = kinApplyMention(draft.text, mention.start, selection.end, lead.name);
                setComposerDraftText(draftKey, next.text);
                setSelection({ start: next.cursor, end: next.cursor });
              }}
            />
          ))}
        </View>
      )}
      {pending === null ? null : (
        <View className="flex-row items-center gap-1 px-1 pb-1">
          <Chip size="small" icon="doc.text" label={kinDocRefLabel(pending.ref)} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remove ${kinDocRefLabel(pending.ref)}`}
            hitSlop={12}
            onPress={() => appAtomRegistry.set(pendingAtom, null)}
            className="h-8 w-8 items-center justify-center active:opacity-60"
          >
            <SymbolView
              name="xmark"
              size={12}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        </View>
      )}
      <ComposerSurface
        animateLayout={false}
        style={{
          borderRadius: largeControls ? 31 : 27,
          borderCurve: "circular",
          overflow: "hidden",
          paddingVertical: largeControls ? 9 : 2,
        }}
      >
        <ComposerDictationError
          error={voice.state.phase === "error" ? voice.state.error : null}
          onDismiss={voice.cancel}
        />
        {hasAttachments ? (
          <View className="px-[14px] pb-1 pt-2.5">
            <ComposerAttachmentStrip
              environmentId={props.environmentId}
              attachments={draft.attachments}
              onRemove={(id) => {
                if (!sending) removeComposerDraftAttachment(draftKey, id);
              }}
              onPressPreview={setPreviewFile}
              onPressVideo={(attachment, sourceIdentifier) =>
                setPreviewVideo({ type: "local", attachment, sourceIdentifier })
              }
              onPressDocument={(attachment) =>
                navigation.navigate("ThreadAttachment", {
                  environmentId: String(props.environmentId),
                  attachmentId: attachment.id,
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                  sizeBytes: String(attachment.sizeBytes),
                  draftKey,
                })
              }
            />
          </View>
        ) : null}
        {showsDictation ? (
          <ComposerDictationToolbar showsDictation>
            <View className="min-h-11 flex-row items-center">
              <ComposerDictationCancelAction
                size={controlSize}
                presentation={voicePresentation}
                onCancel={voice.cancel}
              />
              <ComposerDictationStatus
                audioLevels={voice.audioLevels}
                elapsedSeconds={voice.elapsedSeconds}
                phase={voice.state.phase}
                presentation={voicePresentation}
              />
              <ComposerDictationPrimaryAction
                size={controlSize}
                state={voice.state}
                presentation={voicePresentation}
                isAvailable={voice.isAvailable}
                onStart={voice.start}
                onConfirm={voice.stop}
                onCancel={voice.cancel}
              />
            </View>
          </ComposerDictationToolbar>
        ) : (
          <View className="flex-row items-end">
            {canAttach ? (
              <ComposerAttachmentButton
                size={controlSize}
                disabled={sending}
                supportsFiles
                onPickMedia={attach.onPickDraftMedia}
                onPickFiles={attach.onPickDraftFiles}
              />
            ) : null}
            <View className={`min-h-11 flex-1 justify-center py-1 ${canAttach ? "" : "pl-4"}`}>
              <ComposerEditor
                ref={editorRef}
                draftKey={draftKey}
                pasteContext={false}
                inlineTokens={false}
                multiline
                value={draft.text}
                placeholder={
                  pending !== null
                    ? kinDocAskPlaceholder(pending)
                    : props.recipient === null
                      ? "Message"
                      : `Message ${props.recipient}`
                }
                readOnly={voice.freezesEditor || sending}
                selection={selection}
                onSelectionChange={setSelection}
                onSubmit={() => void send()}
                onPasteImages={
                  canAttach ? (uris) => void attach.onNativePasteImages(uris) : undefined
                }
                onChangeText={(text) => setComposerDraftText(draftKey, text)}
                onFocus={() => props.onFocusChange?.(true)}
                onBlur={() => props.onFocusChange?.(false)}
                contentInsetVertical={EDITOR_INSET}
                singleLineCentered={
                  contentHeight <= Math.max(EDITOR_MIN_HEIGHT - 2 * EDITOR_INSET, lineHeight)
                }
                scrollEnabled={Platform.OS === "android" || contentHeight >= maxContentHeight}
                onContentSizeChange={(size) => setContentHeight(size.height)}
                style={{ height: editorHeight }}
              />
            </View>
            <ComposerDictationStartAction
              size={controlSize}
              state={voice.state}
              isAvailable={voice.isAvailable}
              onStart={voice.start}
              onCancel={voice.cancel}
            />
            {action.kind === "stop" && props.stop !== null ? (
              <KinComposerStop size={controlSize} action={action} stop={props.stop} />
            ) : (
              <SendActionButton
                size={controlSize}
                accessibilityLabel={hint ?? "Send"}
                presentation={
                  props.waiting !== null && (length > 0 || hasAttachments)
                    ? KIN_SEND_CHOICE
                    : KIN_SEND
                }
                choiceLabels={KIN_CHOICE_LABELS}
                disabled={!canSend}
                onSend={(followUp) =>
                  void send(
                    followUp === undefined
                      ? KIN_WAITING_DEFAULT
                      : followUp === CHOICE_ACTION.wait
                        ? "wait"
                        : "now",
                  )
                }
              />
            )}
          </View>
        )}
      </ComposerSurface>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
      <VideoPreviewModal source={previewVideo} onRequestClose={() => setPreviewVideo(null)} />
    </View>
  );
}

const NO_PRESS = () => {};

/**
 * The composer's Stop, the thread composer's red button: one agent stops at once, several open a
 * menu of each still running (and Stop all), so a second tap never stops another agent unasked.
 * While every run is stopping it greys out, so a second tap does nothing.
 */
function KinComposerStop(props: {
  readonly size: "regular" | "large";
  readonly action: Extract<ReturnType<typeof kinComposerAction>, { readonly kind: "stop" }>;
  readonly stop: NonNullable<Parameters<typeof KinComposer>[0]["stop"]>;
}) {
  const { targets } = props.action;
  const { stop } = props;
  const name = (agentId: string) => stop.agentNames.get(agentId) ?? "the agent";
  const [only] = targets;
  if (props.action.stopping || only === undefined)
    return (
      <ComposerActionButton
        size={props.size}
        accessibilityLabel={KIN_WORKING_COPY.stopping}
        icon="stop.fill"
        disabled
        onPress={NO_PRESS}
      />
    );
  if (!props.action.several)
    return (
      <ComposerActionButton
        size={props.size}
        accessibilityLabel={
          stop.stops.get(only.wakeupId) === "failed"
            ? KIN_CHAT_COPY.stopAgain
            : KIN_CHAT_COPY.stopAgent(name(only.agentId))
        }
        icon="stop.fill"
        variant="danger"
        onPress={() => stop.onStop(only.wakeupId)}
      />
    );
  return (
    <Menu
      accessible
      accessibilityLabel={KIN_WORKING_COPY.stop}
      accessibilityRole="button"
      actions={[
        ...targets.map((target) => ({
          id: target.wakeupId,
          title: KIN_CHAT_COPY.stopAgent(name(target.agentId)),
          attributes: { destructive: true },
        })),
        ...(targets.length > 1
          ? [{ id: STOP_ALL, title: KIN_CHAT_COPY.stopAll, attributes: { destructive: true } }]
          : []),
      ]}
      onPressAction={({ nativeEvent }) => {
        for (const target of targets)
          if (nativeEvent.event === STOP_ALL || nativeEvent.event === target.wakeupId)
            stop.onStop(target.wakeupId);
      }}
    >
      <ComposerActionButton
        size={props.size}
        accessibilityLabel={KIN_WORKING_COPY.stop}
        icon="stop.fill"
        variant="danger"
        onPress={NO_PRESS}
      />
    </Menu>
  );
}

const STOP_ALL = "stop-all";
