import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { appendIssueEditorTranscript } from "@t3tools/client-runtime/issue-editor";
import {
  beginIssueCommentPost,
  editIssueCommentDraft,
  finishIssueCommentPost,
  issueCommentDraftAtom,
} from "@t3tools/client-runtime/state/issues";
import type { EnvironmentId, IssueCommentAudience } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useContext, useRef, useState, type ReactNode } from "react";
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
import {
  ComposerActionButton,
  ComposerInlineControl,
  ComposerToolbarRow,
} from "../../components/ComposerToolbar";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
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
import { IssueRichTextEditor, type IssueRichTextEditorHandle } from "./IssueRichTextEditor";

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
  readonly richText: boolean;
  readonly bottomInset: number;
  readonly contentMaxWidth?: number;
  /** Resolves true once the comment is posted, which clears the draft. */
  readonly onSubmit: (body: string, audience?: IssueCommentAudience) => Promise<boolean>;
  readonly onHeightChange: (height: number) => void;
  readonly onFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const draftAtom = issueCommentDraftAtom(
    props.environmentId,
    props.issueUrl,
    props.richText ? "html" : undefined,
  );
  const { audience, body: draft, posting } = useAtomValue(draftAtom);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const richEditor = useRef<IssueRichTextEditorHandle>(null);
  const [richEmpty, setRichEmpty] = useState(draft === "");
  const changeDraft = (body: string) => editIssueCommentDraft(registry, draftAtom, { body });
  const [selection, setSelection] = useState<ComposerEditorSelection>({ start: 0, end: 0 });
  const bodyText = useComposerTextRole();
  const textStyle = useComposerTextStyle(bodyText);
  const chrome = useComposerChrome();
  const [focused, setFocused] = useState(false);
  // Animate only while typing, as the thread composer does; a restored draft lands in place.
  const compactEditor = useCompactComposerEditor(bodyText, draft, Platform.OS === "ios" && focused);
  const [contentHeight, setContentHeight] = useState(0);
  const twoLineEditorHeight = Math.max(
    bodyText.lineHeight * 2,
    Math.min(bodyText.lineHeight * 4, draft.length === 0 ? 0 : contentHeight),
  );
  const voiceInput = useVoiceInputController({
    ownerKey: props.ownerKey,
    label: props.label,
    readDraftMessage: () => (props.richText ? "" : registry.get(draftAtom).body),
    selection,
    disabled: props.blocked !== null,
    hidden: props.blocked !== null,
    onChangeDraftMessage: props.richText
      ? (text) => {
          if (richEditor.current) {
            richEditor.current.insert(text);
          } else {
            changeDraft(appendIssueEditorTranscript(registry.get(draftAtom).body, text));
          }
        }
      : changeDraft,
    onChangeSelection: setSelection,
  });
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    voiceInput.elapsedSeconds,
  );
  const dictating = voicePresentation.statusKind === "active";
  const {
    startRef: dictationStartRef,
    finishRef: dictationFinishRef,
    focusStart,
    focusFinish,
  } = useDictationAccessibilityFocus();
  const locked = props.blocked !== null || posting || voiceInput.blocksSubmission;
  const canSend =
    props.blocked === null && !locked && (props.richText ? !richEmpty : draft.trim().length > 0);

  const sending = useRef(false);
  const flushAndSubmit = async (
    html: string | undefined,
    submittedAudience: IssueCommentAudience | undefined,
  ) => {
    if (html === undefined) await editorRef.current?.flushPendingInput();
    const pending = beginIssueCommentPost(registry, draftAtom, html, submittedAudience);
    if (pending === null) return;
    const sent = await props.onSubmit(pending.body, props.audiences ? pending.audience : undefined);
    finishIssueCommentPost(registry, draftAtom, pending, sent);
    if (sent && props.richText) richEditor.current?.clearIfUnchanged(pending.body);
  };
  const send = (html?: string, submittedAudience?: IssueCommentAudience) => {
    if (props.blocked !== null || locked || sending.current) return Promise.resolve();
    sending.current = true;
    // `finally` on the promise: the React Compiler does not compile a `try` without a `catch`.
    return flushAndSubmit(html, submittedAudience).finally(() => {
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
      onPress={() => {
        if (props.richText) richEditor.current?.submit(props.audiences ? audience : undefined);
        else void send();
      }}
    />
  );
  const editor = props.richText ? (
    <IssueRichTextEditor
      initialHtml={draft}
      label={gt`Add a comment`}
      placeholder={gt`Leave a comment`}
      disabled={posting || props.blocked !== null}
      readOnly={voiceInput.freezesEditor}
      audience={props.audiences ? audience : undefined}
      editorRef={richEditor}
      onChange={(change) => {
        if (change) changeDraft(change.html);
        setRichEmpty(change?.empty ?? true);
      }}
      onFocusChange={props.onFocusChange}
      onSubmit={({ html, empty }, _revision, submission) => {
        if (empty) return;
        if (props.audiences) {
          // A keyboard shortcut on an editor with stale settings must never post to the old audience.
          if (
            !submission.audience ||
            (!submission.fromButton && submission.audience !== audience)
          ) {
            return;
          }
        }
        void send(html, submission.audience);
      }}
    />
  ) : (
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
  const dictationStart = (
    <ComposerDictationStartAction
      ref={dictationStartRef}
      size={chrome.controlSize}
      state={voiceInput.state}
      isAvailable={voiceInput.isAvailable}
      disabled={locked}
      onStart={voiceInput.start}
      onCancel={voiceInput.cancel}
    />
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
          {props.blocked !== null && !props.richText ? (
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
                onDismiss={voiceInput.cancel}
              />
              {props.audiences || props.richText ? (
                <IssueCommentDraftContent richText={props.richText} hidden={dictating}>
                  {props.blocked !== null ? (
                    <Text className="px-3.5 pt-3 text-sm text-foreground-muted">
                      {props.blocked}
                    </Text>
                  ) : null}
                  <View className="px-3.5 pt-3 pb-1">{editor}</View>
                  <View
                    className="flex-row items-center"
                    style={{ paddingLeft: EDITOR_LEADING_INSET - 8 }}
                  >
                    <View className="min-w-0 flex-1 items-start">{audienceMenu}</View>
                    {dictationStart}
                    {sendButton}
                  </View>
                </IssueCommentDraftContent>
              ) : (
                <View onLayout={compactEditor.onRowLayout}>
                  <ComposerDictationDraftContent
                    className="flex-row items-end"
                    compact
                    hidden={dictating}
                  >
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
                      style={[
                        compactEditor.editorStyle,
                        // iOS destroys a view under display: none; the editor would lose its focus and caret.
                        Platform.OS === "android" && dictating ? { display: "none" } : undefined,
                      ]}
                    >
                      {editor}
                    </Animated.View>
                    <View
                      className="min-w-0 shrink flex-row items-center"
                      style={
                        compactEditor.isExpanded
                          ? { flex: 1, justifyContent: "flex-end" }
                          : undefined
                      }
                    >
                      {dictationStart}
                      {sendButton}
                    </View>
                  </ComposerDictationDraftContent>
                </View>
              )}
              <Animated.View
                accessibilityElementsHidden={!dictating}
                collapsable={false}
                importantForAccessibility={dictating ? "auto" : "no-hide-descendants"}
                pointerEvents={dictating ? "auto" : "none"}
                style={{ position: "absolute", bottom: chrome.paddingVertical, left: 0, right: 0 }}
              >
                <ComposerDictationToolbar
                  showsDictation={dictating}
                  onShown={focusFinish}
                  onHidden={focusStart}
                  visible={dictating}
                >
                  <ComposerToolbarRow
                    paddingBottom={0}
                    paddingHorizontal={0}
                    paddingTop={0}
                    style={{ gap: 0 }}
                  >
                    <ComposerDictationCancelAction
                      size={chrome.controlSize}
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
                        size={chrome.controlSize}
                        state={voiceInput.state}
                        presentation={voicePresentation}
                        isAvailable={voiceInput.isAvailable}
                        disabled={locked}
                        onStart={voiceInput.start}
                        onConfirm={voiceInput.stop}
                        onCancel={voiceInput.cancel}
                      />
                      {voicePresentation.showsSend ? sendButton : null}
                    </View>
                  </ComposerToolbarRow>
                </ComposerDictationToolbar>
              </Animated.View>
            </>
          )}
        </ComposerSurface>
      </View>
    </Animated.View>
  );
}

function IssueCommentDraftContent({
  richText,
  hidden,
  children,
}: {
  readonly richText: boolean;
  readonly hidden: boolean;
  readonly children: ReactNode;
}) {
  if (!richText)
    return (
      <ComposerDictationDraftContent compact hidden={hidden}>
        {children}
      </ComposerDictationDraftContent>
    );
  // WKWebView can go blank when a parent applies the dictation card's 3D flip.
  return (
    <View
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
      pointerEvents={hidden ? "none" : "auto"}
      className={hidden ? "opacity-0" : undefined}
    >
      {children}
    </View>
  );
}
