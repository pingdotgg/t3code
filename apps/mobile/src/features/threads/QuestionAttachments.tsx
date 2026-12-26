import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { AttachmentAddition } from "@t3tools/client-runtime/state/attachments";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Dialog from "../../components/ui/Dialog";
import { TextInputWrapper } from "expo-paste-input";
import { AppTextInput as TextInput } from "../../components/ui/AppText";
import { useNativePaste } from "../../lib/useNativePaste";
import {
  convertPastedImagesToAttachments,
  type ComposerMediaSource,
} from "../../lib/composerImages";
import { loadResizeImageAttachments } from "../../state/preferences";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import { useAtomValue } from "@effect/atom-react";
import { View } from "react-native";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useNavigation } from "@react-navigation/native";
import { useMessages, useGT } from "gt-react-native";

import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { voiceInputAvailableAtom } from "../voice-input/VoiceInputProvider";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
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

export function QuestionAttachments(props: {
  requestId: string;
  question: UserInputQuestion;
  questions: ReadonlyArray<UserInputQuestion>;
  disabled: boolean;
  /** The card is collapsed over this field. */
  hidden: boolean;
  voiceOwnerKey: string;
  value: string;
  readValue: () => string;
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
  // iOS's pending autocorrection. The input owns its text; a transcript, or an option selection
  // clearing the draft, controls it only until the next keystroke.
  const [seed, setSeed] = useState({ text: props.value, controlled: false });
  const [selection, setSelection] = useState<ComposerEditorSelection>({
    start: props.value.length,
    end: props.value.length,
  });
  const nativeText = useRef(props.value);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes a transcript or an option selection's cleared draft into the uncontrolled native input
  useLayoutEffect(() => {
    const text = props.value;
    if (text === nativeText.current) return;
    nativeText.current = text;
    setSeed({ text, controlled: true });
    setSelection(({ start, end }) => ({
      start: Math.min(start, text.length),
      end: Math.min(end, text.length),
    }));
  }, [props.value]);
  const voice = useVoiceInputController({
    ownerKey: props.voiceOwnerKey,
    label: selectedThread?.title || gt`Untitled thread`,
    readDraftMessage: props.readValue,
    selection,
    disabled: props.disabled,
    hidden: props.hidden,
    onChangeDraftMessage: props.onChangeText,
    onChangeSelection: setSelection,
  });
  const voiceAvailable = useAtomValue(voiceInputAvailableAtom);
  const showsDictationLevel =
    voice.state.phase === "recording" ||
    voice.state.phase === "transcribing" ||
    voice.state.phase === "post-processing";
  const append = (
    key: string,
    attachments: Parameters<typeof appendComposerDraftAttachments>[1],
    addition: AttachmentAddition,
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
      addition,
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
          append: (attachments, addition) => append(key, attachments, addition),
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
  if (!selectedThread || props.question.allowCustomAnswer === false) return null;
  const { environmentId, id: threadId } = selectedThread;
  const capabilities = configs.get(environmentId)?.environment.capabilities;
  const canAttach = capabilities !== undefined;
  const key = questionAttachmentDraftKey(
    environmentId,
    threadId,
    props.requestId,
    props.question.id,
  );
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
        append: (attachments, addition) => append(key, attachments, addition),
      });
      if (result.error || result.rejected > 0)
        Dialog.alert(gt`Could not attach file`, result.error ?? gt`Too many attachments.`);
    });
    if (AsyncResult.isFailure(picked)) {
      const error = squashAtomCommandFailure(picked);
      Dialog.alert(gt`Could not attach file`, errorDisplayMessage(error, m) ?? gt`Try again.`);
    }
  };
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
      <View className="flex-row items-center">
        {showsDictationLevel ? (
          <View pointerEvents="none" className="absolute inset-x-0 bottom-full z-10 pb-1">
            <ComposerDictationLevelPill audioLevels={voice.audioLevels} />
          </View>
        ) : null}
        <View className="min-w-0 flex-1">
          <TextInputWrapper onPaste={paste}>
            <TextInput
              defaultValue={seed.text}
              value={seed.controlled ? seed.text : undefined}
              selection={seed.controlled ? selection : undefined}
              onSelectionChange={({ nativeEvent }) => setSelection(nativeEvent.selection)}
              multiline={props.question.initialAnswer !== undefined}
              submitBehavior={props.question.initialAnswer !== undefined ? "newline" : undefined}
              editable={!props.disabled && !voice.freezesEditor}
              onChangeText={(text) => {
                nativeText.current = text;
                setSeed((current) =>
                  current.controlled ? { ...current, controlled: false } : current,
                );
                props.onChangeText(text);
              }}
              onFocus={() => {
                focusedRef.current = true;
                onInputFocusChange?.(true);
              }}
              onBlur={() => {
                focusedRef.current = false;
                onInputFocusChange?.(false);
              }}
              placeholder={
                props.question.options.length === 0
                  ? gt`Type your answer`
                  : gt`Or type a custom answer`
              }
              className="min-h-[54px] rounded-2xl border border-input-border bg-input px-3.5 py-3 font-sans text-base text-foreground"
            />
          </TextInputWrapper>
        </View>
        {/* The mic hides while another draft is dictated; its room stays so the field keeps its width. */}
        <View className={voiceAvailable ? "ml-1 min-w-[44px]" : undefined}>
          <ComposerDictationButton
            state={voice.state}
            statusLabel={resolveVoiceComposerPresentation(voice.state, m).statusLabel}
            isAvailable={voice.isAvailable}
            disabled={props.disabled}
            onStart={voice.start}
            onStop={voice.stop}
            onCancel={voice.cancel}
          />
        </View>
      </View>
      <ComposerDictationError
        error={voice.state.phase === "error" ? voice.state.error : null}
        code={voice.state.errorCode}
        onDismiss={voice.cancel}
      />
    </View>
  );
}
