import { useAtomValue } from "@effect/atom-react";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import type { ChatAttachment, ScopedThreadRef } from "@t3tools/contracts";
import {
  type ComposerTrigger,
  detectComposerTrigger,
  replaceTextRange,
} from "@t3tools/shared/composerTrigger";
import * as Cause from "effect/Cause";
import { useLayoutEffect, useRef, useState } from "react";
import { LiquidGlassView } from "react-nitro-glass";
import { Text, TextInput, type TextInputRef, View } from "react-nitro-renderer";

import { openModelPicker, useModelSummary } from "../modelPicker/ModelPicker.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import {
  attachmentSendBlockReason,
  clearDraftAttachments,
  type DraftAttachment,
  discardAttachmentFiles,
  pickDraftAttachments,
  removeDraftAttachment,
  restoreDraftAttachments,
  takeDraftAttachments,
  uploadAttachmentsForSend,
  useAttachmentUploadStatuses,
  useDraftAttachments,
} from "../../state/composerAttachments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { serverEnvironment } from "../../state/server.ts";
import { declineForSend } from "../../state/threadRequests.ts";
import {
  endQueuedRunEdit,
  removeQueuedRunEditAttachment,
  saveQueuedRunEdit,
  type ThreadRunControls,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
} from "../../state/threadRun.ts";
import { pendingReviewCommentsAtom, takeReviewComments } from "../../state/reviewComments.ts";
import { sendMessage } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { setFocusedTextSelection } from "../../ui/uikit.ts";
import { AttachButton, AttachmentStrip } from "./AttachmentStrip.tsx";
import { ComposerCommandMenu, type ComposerMenuEdit } from "./ComposerCommandMenu.tsx";
import { useDictation } from "./dictation.ts";
import {
  type ComposerSendPresentation,
  FOLLOW_UP_ACTION_LABEL,
  FOLLOW_UP_ACTION_SUBTITLE,
} from "./sendPresentation.ts";
import { resolveComposerSendPresentation } from "./sendPresentation.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

// apps/mobile's composer: a 44 pt row in a pill, plain icons, and only send in a circle.
const MIN_HEIGHT = 48;
const BUTTON = 40;
const SEND = 32;
// About six lines before the draft scrolls inside the composer.
const MAX_INPUT_HEIGHT = 140;
const ROW_PADDING = 4;
// The draft's text starts after the leading attach button.
const TEXT_LEFT = ROW_PADDING + BUTTON + 2;

type Selection = { readonly start: number; readonly end: number };

function triggerAt(text: string, selection: Selection | null): ComposerTrigger | null {
  if (selection === null || selection.start !== selection.end) return null;
  return detectComposerTrigger(text, selection.end);
}

function sameTrigger(a: ComposerTrigger | null, b: ComposerTrigger | null): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.kind === b.kind &&
      a.query === b.query &&
      a.rangeStart === b.rangeStart &&
      a.rangeEnd === b.rangeEnd)
  );
}

function formatElapsed(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function RoundButton(props: {
  readonly icon: string;
  readonly onPress: () => void;
  readonly filled: boolean;
  readonly enabled?: boolean;
  readonly tone?: "danger";
  /** A native menu over the button, opened by a long press. */
  readonly menu?: React.ReactNode;
}) {
  const theme = useTheme();
  const enabled = props.enabled ?? true;
  const danger = props.tone === "danger";
  return (
    <Pressable
      onPress={() => {
        if (enabled) props.onPress();
      }}
      layout={{ width: BUTTON, height: BUTTON, justifyContent: "center", alignItems: "center" }}
    >
      {props.filled ? (
        <View
          layout={{ width: SEND, height: SEND, justifyContent: "center", alignItems: "center" }}
          style={{
            background: !enabled
              ? theme.composerSendDisabled
              : danger
                ? theme.dangerBackground
                : theme.primary,
            cornerRadius: SEND / 2,
          }}
        >
          <Icon
            name={props.icon}
            size={15}
            color={!enabled ? theme.tertiary : danger ? theme.danger : theme.primaryForeground}
          />
        </View>
      ) : (
        <Icon name={props.icon} size={18} color={enabled ? theme.foreground : theme.tertiary} />
      )}
      {props.menu}
    </Pressable>
  );
}

/** Send, with apps/mobile's long-press menu of follow-up modes while a turn runs. */
function SendButton(props: {
  readonly presentation: ComposerSendPresentation;
  readonly enabled: boolean;
  readonly onSend: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const { presentation } = props;
  const actions = [presentation.action, presentation.alternate].filter(
    (action): action is ActiveTurnComposerAction => action !== null,
  );
  return (
    <RoundButton
      icon={presentation.icon}
      onPress={() => props.onSend()}
      filled
      enabled={props.enabled}
      menu={
        props.enabled && presentation.alternate !== null ? (
          <MenuOverlay
            accessibilityTitle="Choose how to send this message"
            items={actions.map((action) => ({
              id: action,
              title: FOLLOW_UP_ACTION_LABEL[action],
              subtitle: FOLLOW_UP_ACTION_SUBTITLE[action],
              group: "",
              on: action === presentation.action,
            }))}
            onSelect={(id) => props.onSend(id as ActiveTurnComposerAction)}
            onPress={() => props.onSend()}
          />
        ) : null
      }
    />
  );
}

function Waveform(props: { readonly levels: ReadonlyArray<number> }) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 2, height: 24 }}>
      {props.levels.map((value, index) => (
        <View
          // Bars are positional: index is the slot, its height the level shifting through it.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          layout={{ width: 3, height: 3 + value * 21 }}
          style={{ background: theme.secondary, cornerRadius: 1.5 }}
        />
      ))}
    </View>
  );
}

/** The model the next message runs on; opens the picker. Collapses to its icon while typing. */
function ModelChip(props: { readonly threadRef: ScopedThreadRef; readonly compact: boolean }) {
  const theme = useTheme();
  const summary = useModelSummary(props.threadRef);
  return (
    <Pressable
      onPress={() => openModelPicker(props.threadRef)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: BUTTON,
        paddingLeft: 6,
        paddingRight: 6,
        maxWidth: props.compact ? undefined : 150,
      }}
    >
      {summary.driver === null ? null : <ProviderIcon driver={summary.driver} size={16} />}
      {props.compact ? null : (
        <Text
          fontSize={13}
          color={theme.foreground}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ flexShrink: 1 }}
        >
          {summary.effortLabel ? `${summary.label} · ${summary.effortLabel}` : summary.label}
        </Text>
      )}
      <Icon name="chevron.down" size={10} color={theme.secondary} />
    </Pressable>
  );
}

// Each mounted thread composer, so the queue sheet's Edit can load a message into its draft.
const draftLoaders = new Map<string, (text: string) => void>();

/** Puts `text` in the thread's composer, if it is on screen. */
export function loadComposerDraft(ref: ScopedThreadRef, text: string): void {
  draftLoaders.get(`${ref.environmentId}:${ref.threadId}`)?.(text);
}

// Text a composer starts with when it next mounts, as a PR helper opens a thread with its prompt.
const queuedDrafts = new Map<string, string>();

/** Puts `text` in the thread's composer now if it is on screen, else when it next opens. */
export function queueComposerDraft(ref: ScopedThreadRef, text: string): void {
  const key = `${ref.environmentId}:${ref.threadId}`;
  const loader = draftLoaders.get(key);
  if (loader) loader(text);
  else queuedDrafts.set(key, text);
}

function queuedDraft(ref: ScopedThreadRef): string {
  return queuedDrafts.get(`${ref.environmentId}:${ref.threadId}`) ?? "";
}

/** The thread's glass composer: a growing multi-line draft, dictation and send. */
export function Composer(props: {
  readonly threadRef: ScopedThreadRef;
  readonly bottomInset: number;
  /**
   * Sends somewhere other than the thread (a new-thread draft); resolves an error or null. The
   * attachments are not uploaded yet, and on null their files belong to the receiver.
   */
  readonly onSend?: (
    text: string,
    attachments: ReadonlyArray<DraftAttachment>,
  ) => Promise<string | null>;
  readonly placeholder?: string;
  /** Shown above the draft, like apps/mobile's new-task context controls. */
  readonly accessory?: React.ReactNode;
  /** An existing thread's run: Stop, Resume, the send-mode menu and approvals a send declines. */
  readonly run?: {
    readonly controls: ThreadRunControls;
    /** Approvals a send declines first (none while a question is open). */
    readonly approvals: ReadonlyArray<ThreadPendingApproval>;
    readonly onStop: () => void;
    readonly onResume: () => Promise<void>;
  };
}) {
  const theme = useTheme();
  const sides = useSafeArea("left", "right");
  const input = useRef<TextInputRef>(null);
  const [draft, setDraft] = useState(() => queuedDraft(props.threadRef));
  const draftRef = useRef(draft);
  const selection = useRef<Selection | null>(null);
  // Changes only when the `/`, `$` or `@` word under the caret does, not on every keystroke.
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const [uploading, setUploading] = useState(false);
  const followUpBehavior = useAtomValue(preferencesAtom).followUpBehavior;
  const queuedEdit = useQueuedRunEdit(props.run ? props.threadRef : null);
  const savingEdit = useQueuedRunEditSaving(props.threadRef);

  const track = (text: string, range: Selection | null) => {
    selection.current = range;
    const next = triggerAt(text, range);
    setTrigger((current) => (sameTrigger(current, next) ? current : next));
  };

  const replaceDraft = (text: string, caret = text.length) => {
    draftRef.current = text;
    track(text, { start: caret, end: caret });
    setDraft(text);
    input.current?.setText(text);
  };

  const latestMenuEdit = useRef<ComposerMenuEdit>(() => {});
  useLayoutEffect(() => {
    latestMenuEdit.current = (menuTrigger, replacement) => {
      const result = replaceTextRange(
        draftRef.current,
        menuTrigger.rangeStart,
        menuTrigger.rangeEnd,
        replacement,
      );
      replaceDraft(result.text, result.cursor);
      // setText keeps the old caret; put it after the insertion like apps/mobile.
      setFocusedTextSelection(result.cursor);
    };
  });
  const [menuEdit] = useState(() => {
    const edit: ComposerMenuEdit = (menuTrigger, replacement) =>
      latestMenuEdit.current(menuTrigger, replacement);
    return edit;
  });

  const latestReplaceDraft = useRef(replaceDraft);
  useLayoutEffect(() => {
    latestReplaceDraft.current = replaceDraft;
  });
  const composerKey = `${props.threadRef.environmentId}:${props.threadRef.threadId}`;
  const environmentId = props.threadRef.environmentId;
  const attachments = useDraftAttachments(composerKey);
  const uploadStatuses = useAttachmentUploadStatuses();
  const hasServerConfig = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config !== null,
  );

  const dictation = useDictation({
    read: () => {
      const text = draftRef.current;
      return {
        ownerKey: `${props.threadRef.environmentId}:${props.threadRef.threadId}`,
        text,
        selection: selection.current ?? { start: text.length, end: text.length },
      };
    },
    commit: replaceDraft,
  });
  const phase = dictation.state.phase;
  const capturing = phase === "preparing" || phase === "recording";
  const transcribing = phase === "transcribing" || phase === "post-processing";
  const keptAttachments = queuedEdit?.existingAttachments ?? [];
  const attachmentBlock = attachmentSendBlockReason(
    environmentId,
    [...keptAttachments.map(({ id }) => ({ id })), ...attachments],
    uploadStatuses,
  );
  const reviewCommentCount = useAtomValue(pendingReviewCommentsAtom(props.threadRef), (comments) =>
    props.run === undefined ? 0 : comments.length,
  );
  const hasContent =
    draft.trim() !== "" ||
    attachments.length > 0 ||
    keptAttachments.length > 0 ||
    (queuedEdit === null && reviewCommentCount > 0);
  const canSend =
    hasContent &&
    attachmentBlock === null &&
    !capturing &&
    !transcribing &&
    !savingEdit &&
    !uploading;
  const controls = props.run?.controls;
  const redirectsApproval = (props.run?.approvals.length ?? 0) > 0;
  const presentation = resolveComposerSendPresentation({
    editingQueuedMessage: queuedEdit !== null,
    running: controls?.busy === true,
    canSteer: controls?.canSteer === true,
    followUpBehavior: redirectsApproval ? "steer" : followUpBehavior,
  });
  const empty = !hasContent;
  const showStop = empty && controls?.interruptibleRunId != null && queuedEdit === null;
  const showResume = empty && !showStop && queuedEdit === null && controls?.canResume === true;
  const failureText = (cause: Cause.Cause<unknown>) => Cause.pretty(cause).split("\n")[0] ?? null;

  // Attachments upload with their progress in the strip, then leave the draft with the text.
  const send = async (followUp?: ActiveTurnComposerAction) => {
    if (!canSend) return;
    setError(null);
    const sending = attachments;
    let references: ReadonlyArray<ChatAttachment> = [];
    if (sending.length > 0 && props.onSend === undefined) {
      setUploading(true);
      const uploaded = await uploadAttachmentsForSend(environmentId, sending);
      setUploading(false);
      if (uploaded._tag === "Failed") {
        setError(uploaded.message);
        return;
      }
      references = uploaded.references;
    }
    const text = draftRef.current.trim();
    const release = takeDraftAttachments(composerKey, environmentId, sending);
    const settle = (failure: string | null, restoreText = true) => {
      release();
      if (failure === null) {
        discardAttachmentFiles(sending);
        return;
      }
      setError(failure);
      if (restoreText) replaceDraft(text);
      restoreDraftAttachments(composerKey, environmentId, sending);
    };
    if (queuedEdit !== null) {
      const failure = await saveQueuedRunEdit(props.threadRef, text, references);
      if (failure === null) replaceDraft("");
      settle(failure, false);
      return;
    }
    replaceDraft("");
    input.current?.blur();
    if (props.onSend) {
      // Held until it answers, so an upload already running finishes for its send.
      const failure = await props.onSend(text, sending);
      if (failure === null) release();
      else settle(failure);
      return;
    }
    const approvals = props.run?.approvals ?? [];
    if (approvals.length > 0) {
      const declined = await declineForSend(props.threadRef, approvals, text);
      // Feedback answered the request with the text alone, so the attachments stay for later.
      if (declined === "responded") {
        release();
        restoreDraftAttachments(composerKey, environmentId, sending);
        return;
      }
      if (!declined) {
        release();
        replaceDraft(text);
        restoreDraftAttachments(composerKey, environmentId, sending);
        return;
      }
    }
    // Review comments ride on a send to the thread, after its text, like apps/mobile's draft chips.
    const reviewComments = takeReviewComments(props.threadRef, text);
    const result = await sendMessage({
      ...props.threadRef,
      text: reviewComments.text,
      attachments: references,
      ...(reviewComments.context === undefined ? {} : { context: reviewComments.context }),
      ...(approvals.length > 0 ? { followUp: "steer" as const } : followUp ? { followUp } : {}),
      ...(controls ? { canSteer: controls.canSteer } : {}),
    });
    const failure =
      result === null
        ? "This thread is still loading."
        : result._tag === "Failure"
          ? failureText(result.cause)
          : null;
    if (failure !== null) reviewComments.restore();
    settle(failure);
  };

  const resume = async () => {
    if (resuming || props.run === undefined) return;
    setResuming(true);
    await props.run.onResume();
    setResuming(false);
  };

  const placeholder = redirectsApproval
    ? props.run?.approvals[0]?.supportsFeedback
      ? "Send feedback to decline this request"
      : "Send a message to decline and redirect the agent"
    : (props.placeholder ?? "Ask anything");
  const message = dictation.state.error ?? error ?? attachmentBlock;
  const editable = !uploading && !savingEdit;
  return (
    <View
      ref={(view) => {
        if (view !== null) queuedDrafts.delete(composerKey);
        if (view === null || props.run === undefined) return;
        draftLoaders.set(composerKey, (text) => latestReplaceDraft.current(text));
        return () => {
          draftLoaders.delete(composerKey);
        };
      }}
      layout={{
        position: "absolute",
        left: sides.left + 12,
        right: sides.right + 12,
        bottom: props.bottomInset + 8,
        gap: 6,
      }}
    >
      <ComposerCommandMenu
        threadRef={props.threadRef}
        trigger={capturing || transcribing || !editable ? null : trigger}
        hasThread={props.run !== undefined}
        onEdit={menuEdit}
      />
      {props.accessory}
      {queuedEdit === null ? null : (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 16,
            paddingRight: 8,
          }}
        >
          <Icon name="pencil" size={12} color={theme.muted} />
          <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
            Editing queued message
          </Text>
          <Pressable
            onPress={() => {
              if (savingEdit) return;
              endQueuedRunEdit(props.threadRef);
              replaceDraft("");
              clearDraftAttachments(composerKey, environmentId);
            }}
            layout={{ height: 36, justifyContent: "center", paddingLeft: 8, paddingRight: 8 }}
          >
            <Text
              fontSize={15}
              fontWeight="medium"
              color={savingEdit ? theme.muted : theme.primaryText}
            >
              Cancel
            </Text>
          </Pressable>
        </View>
      )}
      {message === null ? null : (
        <Text fontSize={13} color={theme.danger} layout={{ paddingLeft: 16, paddingRight: 16 }}>
          {message}
        </Text>
      )}
      {/* apps/mobile's surface: untinted glass under a soft drop shadow. */}
      <View
        style={{
          cornerRadius: MIN_HEIGHT / 2,
          boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 28, color: theme.composerShadow }],
        }}
      >
        <View style={{ cornerRadius: MIN_HEIGHT / 2 }} layout={{ overflow: "hidden" }}>
          {/* Glass behind the row, 1 pt past the clip, which trims UIKit's edge highlight the
              way apps/mobile's clipped GlassSurface does. */}
          <LiquidGlassView
            interactive={false}
            isUserInteractionEnabled={false}
            layout={{ position: "absolute", top: -1, left: -1, right: -1, bottom: -1 }}
          />
          {attachments.length > 0 || keptAttachments.length > 0 ? (
            <View layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 2 }}>
              <AttachmentStrip
                environmentId={environmentId}
                attachments={attachments}
                queued={keptAttachments}
                enabled={editable}
                onRemove={(id) => removeDraftAttachment(composerKey, environmentId, id)}
                onRemoveQueued={(id) => removeQueuedRunEditAttachment(props.threadRef, id)}
              />
            </View>
          ) : null}
          <View
            layout={{
              flexDirection: "row",
              alignItems: "flex-end",
              minHeight: MIN_HEIGHT,
              paddingLeft: capturing ? 16 : ROW_PADDING,
              paddingRight: ROW_PADDING,
              paddingTop: ROW_PADDING,
              paddingBottom: ROW_PADDING,
              gap: 2,
            }}
          >
            {capturing ? (
              <View
                layout={{
                  flex: 1,
                  height: BUTTON,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                }}
              >
                <View
                  layout={{ width: 8, height: 8 }}
                  style={{ background: theme.danger, cornerRadius: 4 }}
                />
                <Text fontSize={15} color={theme.foreground} layout={{ minWidth: 34 }}>
                  {formatElapsed(dictation.elapsedSeconds)}
                </Text>
                <Waveform levels={dictation.levels} />
              </View>
            ) : (
              <>
                <AttachButton
                  size={BUTTON}
                  enabled={editable && !transcribing}
                  supportsFiles={hasServerConfig}
                  onPick={(source) =>
                    void pickDraftAttachments({ key: composerKey, environmentId, source })
                  }
                />
                <TextInput
                  ref={input}
                  multiline
                  defaultValue={draft}
                  onTextChanged={(change) => {
                    draftRef.current = change.text;
                    setDraft(change.text);
                    track(change.text, change.selectedTextRange ?? null);
                  }}
                  onSelectionChanged={(change) => {
                    track(change.text, change.selectedTextRange ?? null);
                  }}
                  // Unset height sizes the input to its text; the cap scrolls longer drafts.
                  // Padding is the text inset: it centres one line on the 40 pt buttons.
                  layout={{
                    flex: 1,
                    height: undefined,
                    minHeight: BUTTON,
                    maxHeight: MAX_INPUT_HEIGHT,
                    paddingTop: 10,
                    paddingBottom: 9,
                  }}
                />
                {draft === "" ? (
                  // Nitro's TextInput placeholder takes no color; this is apps/mobile's muted one,
                  // set on the text inset of the input.
                  <Text
                    fontSize={17}
                    color={theme.secondary}
                    numberOfLines={1}
                    isUserInteractionEnabled={false}
                    layout={{ position: "absolute", left: TEXT_LEFT, right: BUTTON * 3, top: 13 }}
                  >
                    {transcribing ? "Transcribing…" : placeholder}
                  </Text>
                ) : null}
              </>
            )}
            {capturing || transcribing ? (
              <>
                <RoundButton icon="xmark" onPress={dictation.cancel} filled={false} />
                <RoundButton
                  icon="checkmark"
                  onPress={dictation.stop}
                  filled
                  enabled={phase === "recording"}
                />
              </>
            ) : (
              <>
                <ModelChip threadRef={props.threadRef} compact />
                <RoundButton icon="mic" onPress={dictation.start} filled={false} />
                {showStop ? (
                  <RoundButton
                    icon="stop.fill"
                    onPress={() => props.run?.onStop()}
                    filled
                    tone="danger"
                  />
                ) : showResume ? (
                  <RoundButton
                    icon="play"
                    onPress={() => void resume()}
                    filled
                    enabled={!resuming}
                  />
                ) : (
                  <SendButton
                    presentation={presentation}
                    enabled={canSend}
                    onSend={(followUp) => void send(followUp)}
                  />
                )}
              </>
            )}
          </View>
        </View>
      </View>
    </View>
  );
}
