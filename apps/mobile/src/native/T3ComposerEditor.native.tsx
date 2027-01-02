import { PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES } from "@t3tools/client-runtime/text-paste";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { fileDisplayName } from "@t3tools/shared/path";
import { composerContextEditorTokens, composerSkillLabels } from "../lib/composerContext";
import { DEFAULT_COMPOSER_ENTER_BEHAVIOR } from "../lib/composerEnterBehavior";
import { useComposerModelTokens } from "./useComposerModelTokens";
import { requireNativeView } from "expo";
import { useMessages } from "gt-react-native";
import { TextInputWrapper } from "expo-paste-input";
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";
import { Platform, StyleSheet } from "react-native";

import {
  composerChipSizeSuffix,
  contextChipIcon,
  contextChipAccent,
  contextChipLabel,
  contextChipPresentation,
  contextRecordFileName,
} from "../lib/composerChipPresentation";
import { useFormattingLocale } from "../i18n/formattingLocale";
import { contextChipIconUri, modelChipIcon, modelChipIconUri } from "../lib/contextChipIconSource";
import { MOBILE_TYPOGRAPHY } from "../lib/typography";
import { useNativePaste } from "../lib/useNativePaste";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { createNativeComposerTheme } from "../lib/nativeComposerTheme";
import {
  acknowledgeComposerNativeEvent,
  assumeComposerControlledState,
  composerEditStamp,
  isComposerNativeEcho,
  pruneAcknowledgedComposerNativeEvents,
  readComposerEditStamp,
  RESET_EVENT_COUNT,
  resolveComposerControlledEventCount,
  type ComposerNativeEventSnapshot,
} from "./composerEditorRevision";
import type { ComposerEditorProps, ComposerEditorSelection } from "./T3ComposerEditor.types";

const NO_RESET = () => 0;
const NATIVE_MODULE_NAME = "T3ComposerEditor";
const EMPTY_SKILLS: NonNullable<ComposerEditorProps["skills"]> = [];
const EMPTY_MODELS: NonNullable<ComposerEditorProps["models"]> = [];

type NativeEditorEvent = NativeSyntheticEvent<{
  readonly dictationId?: number;
  readonly value: string;
  readonly selection: ComposerEditorSelection;
  readonly eventCount: number;
}>;

type NativePasteImagesEvent = NativeSyntheticEvent<{
  readonly uris: ReadonlyArray<string>;
}>;

type NativePasteTextEvent = NativeSyntheticEvent<
  NativeEditorEvent["nativeEvent"] & { readonly text: string }
>;

interface NativeComposerEditorRef {
  readState?: () => Promise<
    NativeEditorEvent["nativeEvent"] & { readonly pasteEventCount: number }
  >;
  focus: () => Promise<void>;
  blur: () => Promise<void>;
  setSelection: (start: number, end: number) => Promise<void>;
}

interface NativeComposerEditorProps extends ViewProps {
  readonly ref?: Ref<NativeComposerEditorRef>;
  readonly controlledDocumentJson: string;
  readonly clipboardFragment: string;
  readonly themeJson: string;
  readonly placeholder: string;
  readonly placeholderHint: string;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly contentInsetVertical: number;
  readonly singleLineCentered: boolean;
  readonly editable: boolean;
  readonly readOnly: boolean;
  readonly scrollEnabled: boolean;
  readonly autoFocus: boolean;
  readonly autoCorrect: boolean;
  readonly spellCheck: boolean;
  readonly enterBehavior: string;
  readonly submitEnabled: boolean;
  readonly onComposerChange: (event: NativeEditorEvent) => void;
  readonly onComposerSelectionChange?: (event: NativeEditorEvent) => void;
  readonly onComposerPasteImages?: (event: NativePasteImagesEvent) => void;
  readonly onComposerContextPress?: (
    event: NativeSyntheticEvent<{ source: string; start: number; end: number }>,
  ) => void;
  readonly onComposerPasteContext?: (
    event: NativePasteTextEvent & NativeSyntheticEvent<{ fragment: string; html: string }>,
  ) => void;
  readonly textPasteThresholdBytes: number;
  readonly maxInputChars: number;
  readonly onComposerPasteText?: (event: NativePasteTextEvent) => void;
  readonly onComposerFocus?: () => void;
  readonly onComposerBlur?: () => void;
  readonly onComposerContentSizeChange?: (
    event: NativeSyntheticEvent<{ readonly width: number; readonly height: number }>,
  ) => void;
  readonly onComposerSubmit?: (event: NativeSyntheticEvent<{ alternate: boolean }>) => void;
}

const NativeView = requireNativeView<NativeComposerEditorProps>(NATIVE_MODULE_NAME);

// A view command rejects with "Unable to find the view" when the composer's native view is
// unmounted, which can happen while an open question hides the composer slot. There is nothing
// to act on then.
function settleViewCommand(command: Promise<void> | undefined): void {
  command?.catch(() => undefined);
}

export function ComposerEditor({
  ref,
  skills = EMPTY_SKILLS,
  models = EMPTY_MODELS,
  selection,
  style,
  textStyle,
  onChangeText,
  onSelectionChange,
  onPasteImages,
  onPasteText,
  onFocus,
  onBlur,
  onContentSizeChange,
  onSubmit,
  readResetGeneration = NO_RESET,
  contentInsetVertical = 0,
  ...props
}: ComposerEditorProps) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const nativeRef = useRef<NativeComposerEditorRef>(null);
  const nativeResetGenerationRef = useRef(0);
  const mostRecentEventCountRef = useRef(0);
  const [mostRecentEventCount, setMostRecentEventCount] = useState(0);
  const [, forceNativeEventRender] = useState(0);
  // Start history empty so restored drafts or recycled views receive a non-echo controlled payload.
  const nativeEventSnapshotsRef = useRef<ComposerNativeEventSnapshot[]>([]);
  // Tokens advance from the previous committed value; render-phase state keeps
  // an abandoned render from leaking a trailing token into the next one.
  const [confirmedTokens, setConfirmedTokens] = useState(() => ({
    value: props.value,
    tokens: collectComposerInlineTokens(props.value, { findMath: markdownMathRanges }),
  }));
  let tokens = confirmedTokens.tokens;
  if (confirmedTokens.value !== props.value) {
    tokens = collectComposerInlineTokens(props.value, {
      findMath: markdownMathRanges,
      preserveTrailingFrom: confirmedTokens.tokens,
    });
    setConfirmedTokens({ value: props.value, tokens });
  }
  const theme = useUniwindTheme();
  const handlePaste = useNativePaste((uris) => onPasteImages?.(uris));

  const skillLabels = useMemo(() => composerSkillLabels(skills), [skills]);
  const { modelsBySource, modelTokens } = useComposerModelTokens(props.value, models);
  const chipTextColor = createNativeComposerTheme(theme).text;
  const tokensJson = useMemo(() => {
    return JSON.stringify(
      composerContextEditorTokens(props.value, tokens, skillLabels, modelTokens).map((token) => {
        const model = token.type === "model" ? modelsBySource.get(token.source) : undefined;
        const record =
          token.type === "context"
            ? props.context?.records.find((record) => record.contextId === token.contextId)
            : undefined;
        const presentation = contextChipPresentation(
          token.type === "context" ? token.kind : token.type,
          record,
        );
        const icon = contextChipIcon(
          presentation,
          token.type === "mention" ? token.value : contextRecordFileName(record),
        );
        return {
          // Android taps only known token types; a model chip opens like a skill chip.
          type:
            token.type === "model"
              ? "skill"
              : token.type === "citation" || token.type === "secret"
                ? "context"
                : token.type,
          source: token.source,
          start: token.start,
          end: token.end,
          accent: contextChipAccent(
            model ? modelChipIcon(model).accent : presentation.accent,
            theme,
            chipTextColor,
          ),
          label:
            token.type === "skill"
              ? (skillLabels.get(token.value) ?? token.value)
              : model
                ? model.label
                : token.type === "context"
                  ? contextChipLabel(token.label, record !== undefined, messages)
                  : token.type === "citation" || token.type === "secret"
                    ? token.value
                    : fileDisplayName(token.value),
          detail: token.type === "context" ? composerChipSizeSuffix(record, messages, locale) : "",
          iconUri: model ? modelChipIconUri(model) : contextChipIconUri(icon),
          tintsIcon: model ? modelChipIcon(model).tintsIcon : icon.kind === "chip",
        };
      }),
    );
  }, [
    props.value,
    tokens,
    props.context,
    skillLabels,
    modelsBySource,
    modelTokens,
    theme,
    chipTextColor,
    messages,
    locale,
  ]);
  // Every render resolves against the snapshot history, so a render whose
  // (value, selection) lags the acknowledged native state is stamped behind
  // the native revision and rejected by the editor instead of re-applying a
  // stale caret or stale text mid-typing.
  /* oxlint-disable react/refs -- Native controlled edits must reconcile against the last acknowledged native event before sending the next payload. */
  // A rebase can produce the same text as a previously rejected update, at a newer caret revision.
  const dictationId = props.dictationEdit?.idFor(props.value);
  const resetGeneration = readResetGeneration();
  const resetPending = resetGeneration > nativeResetGenerationRef.current;
  const controlledEventCount =
    dictationId !== undefined || resetPending
      ? mostRecentEventCount
      : resolveComposerControlledEventCount(
          props.value,
          selection ?? null,
          mostRecentEventCount,
          nativeEventSnapshotsRef.current,
        );
  const acknowledgesLatestNativeEvent = isComposerNativeEcho(
    props.value,
    selection ?? null,
    mostRecentEventCount,
    nativeEventSnapshotsRef.current,
  );
  /* oxlint-enable react/refs */
  const isNativeEcho =
    !resetPending &&
    dictationId === undefined &&
    controlledEventCount === mostRecentEventCount &&
    acknowledgesLatestNativeEvent;
  const controlledDocumentJson = JSON.stringify({
    value: props.value,
    selection: isNativeEcho ? null : (selection ?? null),
    tokensJson,
    mostRecentEventCount: resetPending ? RESET_EVENT_COUNT : controlledEventCount,
    dictationId: composerEditStamp(resetGeneration, dictationId),
    isNativeEcho,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes native editor event snapshots once a committed payload acknowledges them
  useEffect(() => {
    if (!acknowledgesLatestNativeEvent) return;
    nativeEventSnapshotsRef.current = pruneAcknowledgedComposerNativeEvents(
      nativeEventSnapshotsRef.current,
      mostRecentEventCount,
    );
  }, [acknowledgesLatestNativeEvent, mostRecentEventCount, nativeEventSnapshotsRef]);
  const assumedValue = props.value;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the committed controlled payload as the native editor's assumed state
  useEffect(() => {
    // Newer native events make this payload stale; do not record it as applied.
    if (isNativeEcho || controlledEventCount !== mostRecentEventCountRef.current) return;
    nativeEventSnapshotsRef.current = assumeComposerControlledState(
      nativeEventSnapshotsRef.current,
      controlledEventCount,
      assumedValue,
    );
  }, [
    assumedValue,
    controlledEventCount,
    isNativeEcho,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Every changed native payload, including selection-only changes, must update the assumed native snapshot.
    controlledDocumentJson,
    nativeEventSnapshotsRef,
  ]);
  const applyNativeChange = <T extends NativeEditorEvent["nativeEvent"]>(
    nativeEvent: T,
    selectionOnly = false,
  ) => {
    const currentGeneration = readResetGeneration();
    const stamp = readComposerEditStamp(nativeEvent.dictationId, currentGeneration);
    if (stamp.resetGeneration < currentGeneration) return;
    nativeResetGenerationRef.current = stamp.resetGeneration;
    const event = { ...nativeEvent, dictationId: stamp.dictationId };
    const acknowledgedEventCount = acknowledgeComposerNativeEvent(
      mostRecentEventCountRef.current,
      event.eventCount,
    );
    if (acknowledgedEventCount === null) return;
    mostRecentEventCountRef.current = acknowledgedEventCount;
    // The revision describes what native actually showed, before adding any pending transcript.
    nativeEventSnapshotsRef.current.push({
      eventCount: acknowledgedEventCount,
      value: event.value,
      selection: event.selection,
    });
    const rebased = props.dictationEdit?.rebase(event);
    const edit = rebased ? { ...event, ...rebased } : event;
    // Selection and paste events can carry a keystroke JS has not received yet.
    if (!selectionOnly || edit.value !== props.value) onChangeText(edit.value);
    onSelectionChange?.(edit.selection);
    setMostRecentEventCount(acknowledgedEventCount);
    forceNativeEventRender((sequence) => sequence + 1);
    return edit;
  };
  const confirmReset = useEffectEvent((state: NativeEditorEvent["nativeEvent"]) =>
    applyNativeChange(state, true),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a reset overrides native revisions until the native editor reports that it applied it
  useEffect(() => {
    const view = nativeRef.current;
    if (!resetPending || !view?.readState) return;
    let frame: number | undefined;
    let cancelled = false;
    const check = async () => {
      const state = await Promise.resolve()
        .then(() => view.readState?.())
        .catch(() => undefined);
      if (cancelled || !state) return;
      const stamp = readComposerEditStamp(state.dictationId, resetGeneration);
      // The view command can run before Android mounts the props from this commit.
      if (stamp.resetGeneration < resetGeneration) {
        frame = requestAnimationFrame(() => void check());
        return;
      }
      confirmReset(state);
    };
    void check();
    return () => {
      cancelled = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [
    resetPending,
    resetGeneration,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A changed payload makes the state being read stale.
    controlledDocumentJson,
  ]);
  useImperativeHandle(ref, () => ({
    focus: () => settleViewCommand(nativeRef.current?.focus()),
    blur: () => settleViewCommand(nativeRef.current?.blur()),
    setSelection: (nextSelection) =>
      settleViewCommand(nativeRef.current?.setSelection(nextSelection.start, nextSelection.end)),
    flushPendingInput: async () => {
      const view = nativeRef.current;
      if (!view) return false;
      // Android clients built before readState rely on the normal change events.
      if (!view.readState) return true;
      const state = await Promise.resolve()
        .then(() => view.readState?.())
        .catch(() => undefined);
      if (
        !state ||
        view !== nativeRef.current ||
        state.pasteEventCount > mostRecentEventCountRef.current
      )
        return false;
      applyNativeChange(state);
      return true;
    },
  }));
  const { systemColorsActive, fontFamilies } = useAppearancePreferences();
  const themeJson = JSON.stringify({
    ...createNativeComposerTheme(theme),
    selection: Platform.OS === "android" || systemColorsActive ? theme["--color-focus"] : null,
  });
  const resolvedTextStyle = StyleSheet.flatten(textStyle) ?? {};
  const regularFontFamily = fontFamilies.regular;
  return (
    <TextInputWrapper onPaste={handlePaste} style={[{ minHeight: 0 }, style]}>
      <NativeView
        ref={nativeRef}
        controlledDocumentJson={controlledDocumentJson}
        clipboardFragment={props.clipboardFragment ?? ""}
        themeJson={themeJson}
        placeholder={props.placeholder ?? ""}
        placeholderHint={props.placeholderHint ?? ""}
        fontFamily={
          typeof resolvedTextStyle.fontFamily === "string"
            ? resolvedTextStyle.fontFamily
            : regularFontFamily
        }
        fontSize={
          typeof resolvedTextStyle.fontSize === "number"
            ? resolvedTextStyle.fontSize
            : MOBILE_TYPOGRAPHY.body.fontSize
        }
        lineHeight={
          typeof resolvedTextStyle.lineHeight === "number"
            ? resolvedTextStyle.lineHeight
            : MOBILE_TYPOGRAPHY.body.lineHeight
        }
        contentInsetVertical={contentInsetVertical}
        singleLineCentered={props.singleLineCentered ?? false}
        editable={props.editable ?? true}
        readOnly={props.readOnly ?? false}
        scrollEnabled={props.scrollEnabled ?? true}
        autoFocus={props.autoFocus ?? false}
        autoCorrect={props.autoCorrect ?? true}
        spellCheck={props.spellCheck ?? true}
        enterBehavior={props.enterBehavior ?? DEFAULT_COMPOSER_ENTER_BEHAVIOR}
        submitEnabled={onSubmit !== undefined}
        textPasteThresholdBytes={onPasteText ? PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES : 0}
        maxInputChars={PROVIDER_SEND_TURN_MAX_INPUT_CHARS}
        style={{ flex: 1, minHeight: 0 }}
        onComposerChange={(event) => {
          applyNativeChange(event.nativeEvent);
        }}
        onComposerSelectionChange={(event) => {
          applyNativeChange(event.nativeEvent, true);
        }}
        onComposerPasteImages={(event) => onPasteImages?.(event.nativeEvent.uris)}
        onComposerContextPress={(event) => props.onContextPress?.(event.nativeEvent)}
        onComposerPasteContext={(event) => {
          const paste = applyNativeChange(event.nativeEvent);
          if (paste) props.onPasteContext?.(paste);
        }}
        onComposerPasteText={(event) => {
          const paste = applyNativeChange(event.nativeEvent);
          if (paste) onPasteText?.(paste);
        }}
        onComposerFocus={onFocus}
        onComposerBlur={onBlur}
        onComposerContentSizeChange={
          onContentSizeChange === undefined
            ? undefined
            : (event) => onContentSizeChange(event.nativeEvent)
        }
        onComposerSubmit={
          onSubmit === undefined
            ? undefined
            : (event) => onSubmit(event.nativeEvent.alternate === true)
        }
      />
    </TextInputWrapper>
  );
}

export type {
  ComposerEditorHandle,
  ComposerEditorProps,
  ComposerEditorSelection,
  ComposerTextPaste,
} from "./T3ComposerEditor.types";
