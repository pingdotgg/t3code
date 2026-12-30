import { PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES } from "@t3tools/client-runtime/text-paste";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { fileDisplayName } from "@t3tools/shared/path";
import { composerContextEditorTokens, composerSkillLabels } from "../lib/composerContext";
import { useComposerModelTokens } from "./useComposerModelTokens";
import { requireNativeView } from "expo";
import { useGT, useMessages } from "gt-react-native";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import type { NativeSyntheticEvent, StyleProp, ViewProps, ViewStyle } from "react-native";
import { StyleSheet } from "react-native";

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
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { createNativeComposerTheme } from "../lib/nativeComposerTheme";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useComposerTextRole } from "../features/settings/appearance/useScaledTextRole";
import {
  acknowledgeComposerNativeEvent,
  assumeComposerControlledState,
  isComposerNativeEcho,
  pruneAcknowledgedComposerNativeEvents,
  resolveComposerControlledEventCount,
  type ComposerNativeEventSnapshot,
} from "./composerEditorRevision";
import {
  isPendingListContinuationActive,
  resolveNativeListContinuationStep,
  type PendingListContinuation,
} from "./composerListContinuation";
import { DEFAULT_COMPOSER_ENTER_BEHAVIOR } from "../lib/composerEnterBehavior";
import type { ComposerEditorProps, ComposerEditorSelection } from "./T3ComposerEditor.types";

const NATIVE_MODULE_NAME = "T3ComposerEditor";
const EMPTY_SKILLS: NonNullable<ComposerEditorProps["skills"]> = [];
const EMPTY_MODELS: NonNullable<ComposerEditorProps["models"]> = [];
const NO_RESET = () => 0;

type NativeEditorEvent = NativeSyntheticEvent<{
  readonly dictationId?: number;
  readonly value: string;
  readonly selection: ComposerEditorSelection;
  readonly eventCount: number;
  readonly resetGeneration: number;
}>;

type NativePasteImagesEvent = NativeSyntheticEvent<{
  readonly uris: ReadonlyArray<string>;
  readonly resetGeneration?: number;
}>;

type NativePasteImagesPendingEvent = NativeSyntheticEvent<{
  readonly delta: number;
  readonly resetGeneration?: number;
}>;

type NativePasteTextEvent = NativeSyntheticEvent<
  NativeEditorEvent["nativeEvent"] & { readonly text: string }
>;

interface NativeComposerEditorRef {
  focus: () => Promise<void>;
  blur: () => Promise<void>;
  setSelection: (start: number, end: number) => Promise<void>;
  readState: () => Promise<
    NativeEditorEvent["nativeEvent"] & {
      readonly pasteEventCount: number;
    }
  >;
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
  readonly editable: boolean;
  readonly readOnly: boolean;
  readonly enterBehavior: string;
  readonly submitTitle: string;
  readonly alternateSubmitTitle: string;
  readonly scrollEnabled: boolean;
  readonly autoFocus: boolean;
  readonly autoCorrect: boolean;
  readonly spellCheck: boolean;
  readonly onComposerChange: (event: NativeEditorEvent) => void;
  readonly onComposerSelectionChange?: (event: NativeEditorEvent) => void;
  readonly onComposerPasteImages?: (event: NativePasteImagesEvent) => void;
  readonly onComposerPasteImagesPending?: (event: NativePasteImagesPendingEvent) => void;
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
  readonly onComposerSubmit?: (event: NativeSyntheticEvent<{ alternate: boolean }>) => void;
  readonly onComposerContentSizeChange?: (
    event: NativeSyntheticEvent<{ readonly width: number; readonly height: number }>,
  ) => void;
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
  onPasteImagesPending,
  onPasteText,
  onFocus,
  onBlur,
  onSubmit,
  onContentSizeChange,
  contentInsetVertical = 0,
  readResetGeneration = NO_RESET,
  ...props
}: ComposerEditorProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const nativeRef = useRef<NativeComposerEditorRef>(null);
  const mostRecentEventCountRef = useRef(0);
  const [mostRecentEventCount, setMostRecentEventCount] = useState(0);
  const [, forceNativeEventRender] = useState(0);
  // Native stamps every event with the reset generation it had applied.
  const nativeResetGenerationRef = useRef(0);
  // Start history empty so restored drafts or recycled views receive a non-echo controlled payload.
  const nativeEventSnapshotsRef = useRef<ComposerNativeEventSnapshot[]>([]);
  const pendingContinuationRef = useRef<PendingListContinuation | null>(null);
  const [pendingContinuation, setPendingContinuation] = useState<PendingListContinuation | null>(
    null,
  );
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
  const bodyText = useComposerTextRole();
  const theme = useUniwindTheme();
  const fontFamily = useAppearancePreferences().fontFamilies.regular;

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
          type: token.type === "citation" || token.type === "secret" ? "context" : token.type,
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
  const resetGeneration = readResetGeneration();
  const pendingProviders = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a replaced native view cannot send its final image provider count
  useLayoutEffect(
    () => () => {
      if (pendingProviders.current > 0) onPasteImagesPending?.(-pendingProviders.current);
      pendingProviders.current = 0;
    },
    [onPasteImagesPending],
  );
  // Native restarts its revision at a reset's stamp, so stamp it at the latest acknowledged event.
  // A rebase can produce the same text as a previously rejected update, at a newer caret revision.
  const dictationId = props.dictationEdit?.idFor(props.value);
  const listContinuationEnabled =
    props.listContinuation === true && !props.readOnly && props.editable !== false;
  const activePendingContinuation = isPendingListContinuationActive(
    pendingContinuation,
    listContinuationEnabled,
    props.value,
    mostRecentEventCount,
    resetGeneration,
  )
    ? pendingContinuation
    : null;
  const controlledEventCount =
    dictationId !== undefined ||
    activePendingContinuation !== null ||
    resetGeneration > nativeResetGenerationRef.current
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
    dictationId === undefined &&
    activePendingContinuation === null &&
    controlledEventCount === mostRecentEventCount &&
    acknowledgesLatestNativeEvent;
  const controlledSelection =
    activePendingContinuation !== null ? activePendingContinuation.selection : (selection ?? null);
  const controlledDocumentJson = JSON.stringify({
    value: props.value,
    selection: isNativeEcho ? null : controlledSelection,
    tokensJson,
    mostRecentEventCount: controlledEventCount,
    dictationId,
    isNativeEcho,
    resetGeneration,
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
    event: T,
    selectionOnly = false,
    bypassListContinuation = false,
  ) => {
    const acknowledgedEventCount = acknowledgeComposerNativeEvent(
      mostRecentEventCountRef.current,
      event.eventCount,
      readResetGeneration(),
      event.resetGeneration,
    );
    if (acknowledgedEventCount === null) return;
    const prevNativeValue = nativeEventSnapshotsRef.current.at(-1)?.value ?? props.value;
    mostRecentEventCountRef.current = acknowledgedEventCount;
    nativeResetGenerationRef.current = event.resetGeneration;
    // The revision describes what native actually showed, before adding any pending transcript.
    nativeEventSnapshotsRef.current.push({
      eventCount: acknowledgedEventCount,
      value: event.value,
      selection: event.selection,
    });
    const rebased = props.dictationEdit?.rebase(event);
    const continuation = resolveNativeListContinuationStep(
      pendingContinuationRef.current,
      prevNativeValue,
      event.value,
      event.selection,
      acknowledgedEventCount,
      event.resetGeneration,
      selectionOnly,
      listContinuationEnabled,
      bypassListContinuation || rebased !== undefined || dictationId !== undefined,
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
    );
    pendingContinuationRef.current = continuation.nextPending;
    setPendingContinuation(continuation.nextPending);
    const edit = rebased
      ? { ...event, ...rebased }
      : continuation.rewritten
        ? { ...event, value: continuation.value, selection: continuation.selection }
        : event;
    // Selection and paste events can carry a keystroke JS has not received yet.
    if (!selectionOnly || edit.value !== props.value) onChangeText(edit.value);
    onSelectionChange?.(edit.selection);
    setMostRecentEventCount(acknowledgedEventCount);
    forceNativeEventRender((sequence) => sequence + 1);
    return edit;
  };
  useImperativeHandle(ref, () => ({
    focus: () => settleViewCommand(nativeRef.current?.focus()),
    blur: () => settleViewCommand(nativeRef.current?.blur()),
    setSelection: (nextSelection) =>
      settleViewCommand(nativeRef.current?.setSelection(nextSelection.start, nextSelection.end)),
    // Tapping outside the editor makes iOS accept a pending autocorrection, and that edit's
    // event can reach JS after the tap's handler has already read the draft.
    flushPendingInput: async () => {
      const view = nativeRef.current;
      if (!view) return false;
      const state = await Promise.resolve()
        .then(() => view.readState())
        .catch(() => undefined);
      // Acknowledging past a paste JS has not received yet would get the paste rejected.
      if (
        !state ||
        view !== nativeRef.current ||
        state.pasteEventCount > mostRecentEventCountRef.current
      )
        return false;
      applyNativeChange(state, false, true);
      return true;
    },
  }));
  const themeJson = JSON.stringify(createNativeComposerTheme(theme));
  const resolvedTextStyle = StyleSheet.flatten(textStyle) ?? {};
  return (
    <NativeView
      ref={nativeRef}
      controlledDocumentJson={controlledDocumentJson}
      clipboardFragment={props.clipboardFragment ?? ""}
      themeJson={themeJson}
      placeholder={props.placeholder ?? ""}
      placeholderHint={props.placeholderHint ?? ""}
      fontFamily={
        typeof resolvedTextStyle.fontFamily === "string" ? resolvedTextStyle.fontFamily : fontFamily
      }
      fontSize={
        typeof resolvedTextStyle.fontSize === "number"
          ? resolvedTextStyle.fontSize
          : bodyText.fontSize
      }
      lineHeight={
        typeof resolvedTextStyle.lineHeight === "number"
          ? resolvedTextStyle.lineHeight
          : bodyText.lineHeight
      }
      contentInsetVertical={contentInsetVertical}
      editable={props.editable ?? true}
      readOnly={props.readOnly ?? false}
      enterBehavior={props.enterBehavior ?? DEFAULT_COMPOSER_ENTER_BEHAVIOR}
      submitTitle={props.submitTitle ?? gt`Send Message`}
      alternateSubmitTitle={props.alternateSubmitTitle ?? props.submitTitle ?? gt`Send Message`}
      scrollEnabled={props.scrollEnabled ?? true}
      autoFocus={props.autoFocus ?? false}
      autoCorrect={props.autoCorrect ?? true}
      spellCheck={props.spellCheck ?? true}
      textPasteThresholdBytes={onPasteText ? PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES : 0}
      maxInputChars={PROVIDER_SEND_TURN_MAX_INPUT_CHARS}
      style={style as StyleProp<ViewStyle>}
      onComposerChange={(event) => {
        applyNativeChange(event.nativeEvent);
      }}
      onComposerSelectionChange={(event) => {
        applyNativeChange(event.nativeEvent, true);
      }}
      onComposerPasteImages={({ nativeEvent }) => {
        if (
          nativeEvent.resetGeneration !== undefined &&
          nativeEvent.resetGeneration !== readResetGeneration()
        )
          return;
        onPasteImages?.(nativeEvent.uris);
      }}
      onComposerPasteImagesPending={({ nativeEvent }) => {
        if (
          nativeEvent.resetGeneration !== undefined &&
          nativeEvent.resetGeneration !== readResetGeneration()
        )
          return;
        const delta = Math.max(-pendingProviders.current, nativeEvent.delta);
        pendingProviders.current += delta;
        if (delta) onPasteImagesPending?.(delta);
      }}
      onComposerContextPress={(event) => props.onContextPress?.(event.nativeEvent)}
      onComposerPasteContext={(event) => {
        const paste = applyNativeChange(event.nativeEvent, false, true);
        if (paste) props.onPasteContext?.(paste);
      }}
      onComposerPasteText={(event) => {
        const paste = applyNativeChange(event.nativeEvent, false, true);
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
  );
}

export type {
  ComposerEditorHandle,
  ComposerEditorProps,
  ComposerEditorSelection,
  ComposerTextPaste,
} from "./T3ComposerEditor.types";
