import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  beginIssueCommentPost,
  editIssueCommentDraft,
  finishIssueCommentPost,
  issueCommentDraftAtom,
} from "@t3tools/client-runtime/state/issues";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueCommentAudience } from "@t3tools/contracts/issue";
import { useMessages, useGT } from "gt-react-native";
import { useContext, useRef, useState } from "react";
import { Platform, View } from "react-native";
import Animated from "react-native-reanimated";

import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerEditorSelection,
} from "../../components/ComposerEditor";
import {
  COMPOSER_BOTTOM_GUTTER,
  ComposerSurface,
  INLINE_EDITOR_MIN_WIDTH,
  useCompactComposerEditor,
  useComposerChrome,
  useComposerTextStyle,
} from "../../components/ComposerSurface";
import { ComposerActionButton, ComposerInlineControl } from "../../components/ComposerToolbar";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
  VoiceWaveform,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";

// The thread composer's editor starts after its attachment button; this keeps the same text inset.
const EDITOR_LEADING_INSET = 14;

/**
 * The comment box at the foot of an issue, in the thread composer's chrome: one row that grows
 * with the draft, dictation, and a round send button. With audiences, the editor gets its own two
 * lines above the audience menu and send. `blocked` replaces the editor with the reason.
 */
export function IssueCommentComposer(props: {
  /** Names this draft to dictation, so a recording started here lands here. */
  readonly ownerKey: string;
  readonly environmentId: EnvironmentId;
  readonly issueUrl: string;
  readonly label: string;
  readonly blocked: string | null;
  /** Each comment is an internal note unless the viewer picks a reply to the customer. */
  readonly audiences: boolean;
  readonly bottomInset: number;
  readonly contentMaxWidth?: number;
  /** Resolves true once the comment is posted, which clears the draft. */
  readonly onSubmit: (body: string, audience?: IssueCommentAudience) => Promise<boolean>;
  readonly onHeightChange: (height: number) => void;
  readonly onFocusChange: (focused: boolean) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const draftAtom = issueCommentDraftAtom(props.environmentId, props.issueUrl);
  const { audience, body: draft, posting } = useAtomValue(draftAtom);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const changeDraft = (body: string) => editIssueCommentDraft(registry, draftAtom, { body });
  const [selection, setSelection] = useState<ComposerEditorSelection>({ start: 0, end: 0 });
  const bodyText = useComposerTextRole();
  const textStyle = useComposerTextStyle(bodyText);
  const chrome = useComposerChrome();
  const [focused, setFocused] = useState(false);
  // Animate only while typing, as the thread composer does; a restored draft lands in place.
  const compactEditor = useCompactComposerEditor(
    bodyText,
    draft.length > 0,
    Platform.OS === "ios" && focused,
  );
  const [contentHeight, setContentHeight] = useState(0);
  const twoLineEditorHeight = Math.max(
    bodyText.lineHeight * 2,
    Math.min(bodyText.lineHeight * 4, draft.length === 0 ? 0 : contentHeight),
  );
  const voiceInput = useVoiceInputController({
    ownerKey: props.ownerKey,
    label: props.label,
    readDraftMessage: () => {
      const current = registry.get(draftAtom);
      // A posting comment refuses edits, so dictation keeps its recording instead of losing it.
      return current.posting ? null : current.body;
    },
    selection,
    disabled: props.blocked !== null || posting,
    hidden: props.blocked !== null,
    onChangeDraftMessage: changeDraft,
    onChangeSelection: setSelection,
  });
  const voicePresentation = resolveVoiceComposerPresentation(voiceInput.state, m);
  // The bars cover the draft from the start of recording until the transcript lands.
  const dictationCoversDraft =
    !voiceInput.draftHadText &&
    (voiceInput.state.phase === "recording" ||
      voiceInput.state.phase === "transcribing" ||
      voiceInput.state.phase === "post-processing");
  // A comment that already had text stays readable; its level floats above the composer instead.
  const dictationLevelFloats =
    voiceInput.draftHadText &&
    (voiceInput.state.phase === "recording" || voiceInput.state.phase === "transcribing");
  const firstLineHeight = Math.ceil(bodyText.lineHeight);
  const locked = posting || voiceInput.blocksSubmission;
  const canSend = props.blocked === null && !locked && draft.trim().length > 0;

  const sending = useRef(false);
  const flushAndSubmit = async () => {
    await editorRef.current?.flushPendingInput();
    const pending = beginIssueCommentPost(registry, draftAtom);
    if (pending === null) return;
    const sent = await props.onSubmit(pending.body, props.audiences ? pending.audience : undefined);
    finishIssueCommentPost(registry, draftAtom, pending, sent);
  };
  const send = () => {
    if (!canSend || sending.current) return Promise.resolve();
    sending.current = true;
    // `finally` on the promise: the React Compiler does not compile a `try` without a `catch`.
    return flushAndSubmit().finally(() => {
      sending.current = false;
    });
  };
  const sendButton = (
    <ComposerActionButton
      size={chrome.controlSize}
      accessibilityLabel={posting ? gt`Posting comment` : gt`Post comment`}
      icon="arrow.up"
      variant="primary"
      disabled={!canSend}
      onPress={() => void send()}
    />
  );
  const editor = (
    <ComposerEditor
      ref={editorRef}
      multiline
      value={draft}
      readOnly={locked}
      selection={selection}
      onChangeText={(text) => {
        if (!locked) changeDraft(text);
      }}
      onSelectionChange={setSelection}
      placeholder={gt`Leave a comment`}
      onFocus={() => {
        setFocused(true);
        props.onFocusChange(true);
      }}
      onBlur={() => {
        setFocused(false);
        props.onFocusChange(false);
      }}
      onSubmit={() => void send()}
      submitTitle={gt({ context: "verb, posts the comment" })`Comment`}
      {...(props.audiences
        ? {
            singleLineCentered: false,
            contentInsetVertical: 0,
            scrollEnabled: Platform.OS === "android" || contentHeight >= bodyText.lineHeight * 4,
            onContentSizeChange: ({ height }: { height: number }) => setContentHeight(height),
            style: { height: twoLineEditorHeight },
          }
        : compactEditor.editorProps)}
      textStyle={textStyle}
    />
  );
  const audienceMenu = props.audiences ? (
    <Menu
      title={gt`Comment audience`}
      style={{ flexShrink: 1, minWidth: 0 }}
      actions={[
        {
          id: "internal",
          title: gt`Internal note`,
          state: audience === "internal" ? "on" : "off",
          attributes: { disabled: locked },
        },
        {
          id: "public",
          title: gt`Reply to customer`,
          state: audience === "public" ? "on" : "off",
          attributes: { disabled: locked },
        },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "internal" || nativeEvent.event === "public") {
          editIssueCommentDraft(registry, draftAtom, { audience: nativeEvent.event });
        }
      }}
    >
      <View pointerEvents="none">
        <ComposerInlineControl
          size={chrome.controlSize}
          label={audience === "internal" ? gt`Internal note` : gt`Reply to customer`}
        />
      </View>
    </Menu>
  ) : null;
  const dictationButton = (
    <ComposerDictationButton
      size={chrome.controlSize}
      state={voiceInput.state}
      statusLabel={voicePresentation.statusLabel}
      isAvailable={voiceInput.isAvailable}
      disabled={locked}
      onStart={voiceInput.start}
      onStop={voiceInput.stop}
      onCancel={voiceInput.cancel}
    />
  );
  // Keep the editor mounted at opacity 0 under the bars so its draft, height, and focus stay intact.
  const coverableEditor = (
    <>
      <View
        collapsable={false}
        accessibilityElementsHidden={dictationCoversDraft}
        importantForAccessibility={dictationCoversDraft ? "no-hide-descendants" : "auto"}
        pointerEvents={dictationCoversDraft ? "none" : "auto"}
        style={[
          { opacity: dictationCoversDraft ? 0 : 1 },
          props.audiences ? undefined : { flex: 1, minHeight: 0 },
        ]}
      >
        {editor}
      </View>
      {dictationCoversDraft ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          className="absolute inset-x-0 top-0 flex-row items-center"
          style={
            props.audiences || compactEditor.isExpanded
              ? {
                  top: props.audiences ? 0 : compactEditor.editorProps.contentInsetVertical,
                  height: firstLineHeight,
                }
              : { bottom: 0 }
          }
        >
          <VoiceWaveform audioLevels={voiceInput.audioLevels} height={firstLineHeight} />
        </View>
      ) : null}
    </>
  );

  return (
    <Animated.View
      onLayout={(event) => props.onHeightChange(event.nativeEvent.layout.height)}
      className={Platform.OS === "android" ? "bg-screen px-[12px]" : "px-[12px]"}
      style={{ paddingTop: 6, paddingBottom: props.bottomInset + COMPOSER_BOTTOM_GUTTER }}
    >
      <View
        className={
          Platform.OS === "android"
            ? "hidden"
            : "absolute inset-0 bg-linear-to-b from-screen/0 via-screen/60 to-screen/90"
        }
        pointerEvents="none"
      />
      <View className="w-full self-center" style={{ maxWidth: props.contentMaxWidth }}>
        {dictationLevelFloats ? (
          <View pointerEvents="none" className="absolute inset-x-0 bottom-full z-10 pb-2">
            <ComposerDictationLevelPill audioLevels={voiceInput.audioLevels} />
          </View>
        ) : null}
        <ComposerSurface
          animateLayout={false}
          tone={props.audiences && audience === "internal" ? "warning" : undefined}
          style={{
            borderRadius: chrome.borderRadius,
            borderCurve: "circular",
            overflow: "hidden",
            paddingVertical: chrome.paddingVertical,
          }}
        >
          {props.blocked !== null ? (
            <View className="h-[44px] flex-row items-center">
              <Text
                className="min-w-0 flex-1 text-base text-foreground-muted"
                style={{ paddingLeft: EDITOR_LEADING_INSET }}
                numberOfLines={1}
                ellipsizeMode="tail"
              >
                {props.blocked}
              </Text>
              {sendButton}
            </View>
          ) : (
            <>
              <ComposerDictationError
                error={voiceInput.state.phase === "error" ? voiceInput.state.error : null}
                code={voiceInput.state.errorCode}
                onUseBuiltInMic={
                  voiceInput.silentBluetoothMicrophone
                    ? voiceInput.switchToBuiltInMicrophone
                    : undefined
                }
                onRetry={voiceInput.retry}
                onDismiss={voiceInput.cancel}
              />
              {props.audiences ? (
                <View>
                  <View className="px-3.5 pt-3 pb-1">
                    <View>{coverableEditor}</View>
                  </View>
                  {/* Send stays where the one-row composer puts it. */}
                  <View
                    className="flex-row items-center"
                    style={{ paddingLeft: EDITOR_LEADING_INSET - 8 }}
                  >
                    <View className="min-w-0 flex-1 items-start">{audienceMenu}</View>
                    {dictationButton}
                    {sendButton}
                  </View>
                </View>
              ) : (
                <View onLayout={compactEditor.onRowLayout}>
                  <View className="flex-row items-end">
                    <View style={{ width: EDITOR_LEADING_INSET - 8 }} />
                    <Animated.View
                      className="min-w-0 flex-1"
                      onLayout={compactEditor.onEditorLayout}
                      style={[
                        { minWidth: compactEditor.isExpanded ? 0 : INLINE_EDITOR_MIN_WIDTH },
                        compactEditor.containerStyle,
                        compactEditor.isExpanded ? { flex: 0, width: 0 } : undefined,
                      ]}
                    />
                    {/* TalkBack orders siblings by position; outside this row the editor reads after Send. */}
                    <Animated.View
                      accessible={dictationCoversDraft || undefined}
                      accessibilityLabel={dictationCoversDraft ? gt`Leave a comment` : undefined}
                      style={compactEditor.editorStyle}
                    >
                      {coverableEditor}
                    </Animated.View>
                    <View
                      className="min-w-0 shrink flex-row items-center"
                      style={
                        compactEditor.isExpanded
                          ? { flex: 1, justifyContent: "flex-end" }
                          : undefined
                      }
                    >
                      {dictationButton}
                      {sendButton}
                    </View>
                  </View>
                </View>
              )}
            </>
          )}
        </ComposerSurface>
      </View>
    </Animated.View>
  );
}
