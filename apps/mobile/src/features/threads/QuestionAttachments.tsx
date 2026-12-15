import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { AsyncResult } from "effect/reactivity";
import * as Dialog from "../../components/ui/Dialog";
import { TextInputWrapper } from "expo-paste-input";
import { AppTextInput as TextInput } from "../../components/ui/AppText";
import { useNativePaste } from "../../lib/useNativePaste";
import {
  convertPastedImagesToAttachments,
  type ComposerMediaSource,
} from "../../lib/composerImages";
import { loadResizeImageAttachments } from "../../state/preferences";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS, type UserInputQuestion } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { View, type TextInputInstance } from "react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useNavigation } from "@react-navigation/native";
import { useMessages, useGT } from "gt-react-native";

import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { useServerConfigs } from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  appendComposerDraftAttachments,
  composerDraftsAtom,
  removeComposerDraftAttachment,
} from "../../state/use-composer-drafts";
import { questionAttachmentDraftKey } from "../../state/question-attachments";
import {
  pickQuestionAttachments,
  startQuestionImagePreparation,
} from "../../state/question-attachment-preparation";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
  VoiceWaveform,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";

export function QuestionAttachments(props: {
  requestId: string;
  question: UserInputQuestion;
  questions: ReadonlyArray<UserInputQuestion>;
  disabled: boolean;
  value: string;
  onChangeText: (value: string) => void;
  onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
  const m = useMessages();
  const gt = useGT();
  const { selectedThread } = useThreadSelection();
  const navigation = useNavigation();
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [previewVideo, setPreviewVideo] = useState<VideoPreviewSource | null>(null);
  const configs = useServerConfigs();
  const drafts = useAtomValue(composerDraftsAtom);
  const allowCustomAnswer = props.question.allowCustomAnswer !== false;
  const key =
    selectedThread && allowCustomAnswer
      ? questionAttachmentDraftKey(
          selectedThread.environmentId,
          selectedThread.id,
          props.requestId,
          props.question.id,
        )
      : null;
  const focusedRef = useRef(false);
  const onInputFocusChange = props.onInputFocusChange;
  // The caller keys this component by request and question, so unmounting ends any open
  // picker's scope.
  const pickerScope = useRef<{ active: boolean }>({ active: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens a scope that native picker and paste callbacks check, and closes it on unmount
  useEffect(() => {
    const scope = { active: true };
    pickerScope.current = scope;
    return () => {
      scope.active = false;
    };
  }, []);
  // Unmounted inputs never emit onBlur; explicitly release keyboard ownership.
  const releaseFocus = useEffectEvent(() => {
    if (focusedRef.current) onInputFocusChange?.(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases keyboard ownership on unmount, since an unmounted native input never emits blur
  useEffect(() => () => releaseFocus(), []);
  // A controlled value makes Fabric rebuild the native text on every keystroke, which discards
  // iOS's pending autocorrection. The input owns its text; dictation and an option selection
  // push their outside writes through the native ref instead.
  const inputRef = useRef<TextInputInstance>(null);
  const [initialText] = useState(props.value);
  const nativeText = useRef(props.value);
  const selectionStart = props.value.length;
  const selectionRef = useRef<ComposerEditorSelection>({
    start: selectionStart,
    end: selectionStart,
  });
  const applyNativeText = (text: string, selection: ComposerEditorSelection) => {
    const end = Math.min(Math.max(0, selection.end), text.length);
    const start = Math.min(Math.max(0, selection.start), end);
    selectionRef.current = { start, end };
    inputRef.current?.setNativeProps({ text });
    inputRef.current?.setSelection(start, end);
  };
  const voiceInput = useVoiceInputController({
    ownerKey: key,
    label: selectedThread?.title || gt`Untitled thread`,
    readDraftMessage: () => (key === null ? null : nativeText.current),
    selection: { start: selectionStart, end: selectionStart },
    readSelection: () => selectionRef.current,
    disabled: props.disabled,
    onChangeDraftMessage: (text, selection) => {
      nativeText.current = text;
      applyNativeText(text, selection);
      props.onChangeText(text);
    },
    onChangeSelection: (selection) => {
      selectionRef.current = selection;
    },
  });
  const discardDictation = voiceInput.discard;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases this answer's shared recorder when the question unmounts
  useEffect(() => discardDictation, [discardDictation]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes an option selection's cleared draft into the uncontrolled native input
  useEffect(() => {
    if (props.value !== "" || nativeText.current === "") return;
    nativeText.current = "";
    selectionRef.current = { start: 0, end: 0 };
    inputRef.current?.clear();
  }, [props.value]);
  const append = (
    key: string,
    attachments: Parameters<typeof appendComposerDraftAttachments>[1],
  ) => {
    if (!selectedThread) return 0;
    const current = appAtomRegistry.get(composerDraftsAtom);
    const otherCount = props.questions.reduce((count, question) => {
      const target = questionAttachmentDraftKey(
        selectedThread.environmentId,
        selectedThread.id,
        props.requestId,
        question.id,
      );
      return target === key ? count : count + (current[target]?.attachments.length ?? 0);
    }, 0);
    return appendComposerDraftAttachments(key, attachments, {
      maxAttachments: Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - otherCount),
    });
  };
  const paste = useNativePaste((uris) => {
    const scope = pickerScope.current;
    if (!selectedThread || props.disabled || !configs.get(selectedThread.environmentId)) return;
    const key = questionAttachmentDraftKey(
      selectedThread.environmentId,
      selectedThread.id,
      props.requestId,
      props.question.id,
    );
    const preparation = startQuestionImagePreparation(key);
    void loadResizeImageAttachments()
      .then((resizeImages) => convertPastedImagesToAttachments({ uris, resizeImages }))
      .then((result) =>
        preparation.complete(result, {
          isActive: () => scope.active,
          append: (attachments) => append(key, attachments),
        }),
      )
      .then(({ error, rejected }) => {
        const problems = [
          ...(error ? [error] : []),
          ...(rejected > 0 ? [gt`Too many attachments.`] : []),
        ];
        if (problems.length) Dialog.alert(gt`Could not paste image`, problems.join("\n\n"));
      })
      .catch((error) =>
        Dialog.alert(gt`Could not paste image`, errorDisplayMessage(error, m) ?? gt`Try again.`),
      )
      .finally(preparation.finish);
  });
  if (!selectedThread || !allowCustomAnswer || key === null) return null;
  const { environmentId, id: threadId } = selectedThread;
  const capabilities = configs.get(environmentId)?.environment.capabilities;
  const canAttach = capabilities !== undefined;
  const attachments = drafts[key]?.attachments ?? [];
  const pick = async (kind: ComposerMediaSource | "files") => {
    const scope = pickerScope.current;
    const picked = await settlePromise(async () => {
      const result = await pickQuestionAttachments({
        key,
        kind,
        maxUploadBytes: capabilities?.fileAttachments?.maxUploadBytes,
        resizeImages: await loadResizeImageAttachments(),
        isActive: () => scope.active,
        append: (attachments) => append(key, attachments),
      });
      if (result.error || result.rejected > 0)
        Dialog.alert(gt`Could not attach file`, result.error ?? gt`Too many attachments.`);
    });
    if (AsyncResult.isFailure(picked)) {
      const error = squashAtomCommandFailure(picked);
      Dialog.alert(gt`Could not attach file`, errorDisplayMessage(error, m) ?? gt`Try again.`);
    }
  };
  const voicePresentation = resolveVoiceComposerPresentation(voiceInput.state, m);
  const phase = voiceInput.state.phase;
  const dictationCoversDraft =
    !voiceInput.draftHadText &&
    (phase === "recording" || phase === "transcribing" || phase === "post-processing");
  const dictationLevelFloats =
    voiceInput.draftHadText && (phase === "recording" || phase === "transcribing");
  return (
    <View className="gap-2">
      {canAttach ? (
        <ComposerAttachmentButton
          disabled={props.disabled}
          supportsFiles={capabilities.fileAttachments !== undefined}
          onPickMedia={pick}
          onPickFiles={() => pick("files")}
        />
      ) : null}
      <ComposerAttachmentStrip
        environmentId={environmentId}
        attachments={attachments}
        onRemove={(id) => {
          if (!props.disabled) removeComposerDraftAttachment(key, id);
        }}
        onPressPreview={setPreviewFile}
        onPressVideo={(attachment, sourceIdentifier) =>
          setPreviewVideo({ type: "local", attachment, sourceIdentifier })
        }
        onPressDocument={(attachment) =>
          navigation.navigate("ThreadAttachment", {
            environmentId: String(environmentId),
            threadId: String(threadId),
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: String(attachment.sizeBytes),
            draftKey: key,
          })
        }
      />
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
      <VideoPreviewModal source={previewVideo} onRequestClose={() => setPreviewVideo(null)} />
      <View className="relative">
        {dictationLevelFloats ? (
          <View
            pointerEvents="none"
            className="absolute inset-x-0 bottom-full z-10 items-center pb-2"
          >
            <ComposerDictationLevelPill audioLevels={voiceInput.audioLevels} />
          </View>
        ) : null}
        <View className="flex-row items-end gap-1">
          <View className="relative min-w-0 flex-1">
            <View
              collapsable={false}
              accessibilityElementsHidden={dictationCoversDraft}
              importantForAccessibility={dictationCoversDraft ? "no-hide-descendants" : "auto"}
              pointerEvents={dictationCoversDraft ? "none" : "auto"}
              style={{ opacity: dictationCoversDraft ? 0 : 1 }}
            >
              <TextInputWrapper onPaste={paste}>
                <TextInput
                  ref={inputRef}
                  defaultValue={initialText}
                  multiline={props.question.initialAnswer !== undefined}
                  submitBehavior={
                    props.question.initialAnswer !== undefined ? "newline" : undefined
                  }
                  editable={!props.disabled && !voiceInput.freezesEditor}
                  onChangeText={(text) => {
                    nativeText.current = text;
                    props.onChangeText(text);
                  }}
                  onSelectionChange={({ nativeEvent }) => {
                    selectionRef.current = nativeEvent.selection;
                  }}
                  onFocus={() => {
                    focusedRef.current = true;
                    onInputFocusChange?.(true);
                  }}
                  onBlur={() => {
                    focusedRef.current = false;
                    onInputFocusChange?.(false);
                  }}
                  placeholder={gt`Or type a custom answer`}
                  className="min-h-[54px] rounded-2xl border border-input-border bg-input px-3.5 py-3 font-sans text-base text-foreground"
                />
              </TextInputWrapper>
            </View>
            {dictationCoversDraft ? (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                pointerEvents="none"
                className="absolute inset-x-0 top-0 flex-row items-center px-3.5"
                style={{ height: 54 }}
              >
                <VoiceWaveform audioLevels={voiceInput.audioLevels} height={24} />
              </View>
            ) : null}
          </View>
          <ComposerDictationButton
            state={voiceInput.state}
            statusLabel={voicePresentation.statusLabel}
            isAvailable={voiceInput.isAvailable}
            disabled={props.disabled}
            onStart={voiceInput.start}
            onStop={voiceInput.stop}
            onCancel={voiceInput.cancel}
          />
        </View>
        <ComposerDictationError
          error={voiceInput.state.phase === "error" ? voiceInput.state.error : null}
          code={voiceInput.state.errorCode}
          onDismiss={voiceInput.cancel}
        />
      </View>
    </View>
  );
}
