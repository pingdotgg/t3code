import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { AsyncResult } from "effect/reactivity";
import * as Dialog from "../../components/ui/Dialog";
import { TextInputWrapper } from "expo-paste-input";
import { AppTextInput as TextInput } from "../../components/ui/AppText";
import { useNativePaste } from "../../lib/useNativePaste";
import { convertPastedImagesToAttachments } from "../../lib/composerImages";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS, type UserInputQuestion } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Linking, View, type TextInputInstance } from "react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { m } from "../../i18n/messages";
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

export function QuestionAttachments(props: {
  requestId: string;
  question: UserInputQuestion;
  questions: ReadonlyArray<UserInputQuestion>;
  disabled: boolean;
  value: string;
  onChangeText: (value: string) => void;
  onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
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
  // iOS's pending autocorrection. The input owns its text; the only outside write is an option
  // selection clearing the draft.
  const inputRef = useRef<TextInputInstance>(null);
  const [initialText] = useState(props.value);
  const nativeText = useRef(props.value);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes an option selection's cleared draft into the uncontrolled native input
  useEffect(() => {
    if (props.value !== "" || nativeText.current === "") return;
    nativeText.current = "";
    inputRef.current?.clear();
  }, [props.value]);
  const countRequestAttachments = (excludeKey?: string) => {
    if (!selectedThread) return 0;
    const current = appAtomRegistry.get(composerDraftsAtom);
    return props.questions.reduce((count, question) => {
      const target = questionAttachmentDraftKey(
        selectedThread.environmentId,
        selectedThread.id,
        props.requestId,
        question.id,
      );
      return target === excludeKey ? count : count + (current[target]?.attachments.length ?? 0);
    }, 0);
  };
  const append = (
    key: string,
    attachments: Parameters<typeof appendComposerDraftAttachments>[1],
  ) => {
    if (!selectedThread) return 0;
    const otherCount = countRequestAttachments(key);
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
    void convertPastedImagesToAttachments({ uris })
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
  const pick = async (kind: "media" | "camera" | "files") => {
    const scope = pickerScope.current;
    const alertTitle = kind === "camera" ? gt`Could not take photo` : gt`Could not attach file`;
    const picked = await settlePromise(async () => {
      const result = await pickQuestionAttachments({
        key,
        kind,
        existingCount: countRequestAttachments(),
        maxUploadBytes: capabilities?.fileAttachments?.maxUploadBytes,
        isActive: () => scope.active,
        append: (attachments) => append(key, attachments),
      });
      if (!scope.active) return;
      if (result.permissionDenied) {
        Dialog.alert(
          gt`Camera access needed`,
          gt`Camera access was denied for this app. Open Settings to enable it.`,
          [
            { text: gt`Cancel`, style: "cancel" },
            { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
          ],
        );
        return;
      }
      if (result.error || result.rejected > 0)
        Dialog.alert(alertTitle, result.error ?? gt`Too many attachments.`);
    });
    if (AsyncResult.isFailure(picked) && scope.active) {
      const error = squashAtomCommandFailure(picked);
      Dialog.alert(alertTitle, errorDisplayMessage(error, m) ?? gt`Try again.`);
    }
  };
  return (
    <View className="gap-2">
      {canAttach ? (
        <ComposerAttachmentButton
          disabled={props.disabled}
          supportsFiles
          onPickMedia={() => pick("media")}
          onTakePhoto={() => pick("camera")}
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
      <TextInputWrapper onPaste={paste}>
        <TextInput
          ref={inputRef}
          defaultValue={initialText}
          multiline={props.question.initialAnswer !== undefined}
          submitBehavior={props.question.initialAnswer !== undefined ? "newline" : undefined}
          editable={!props.disabled}
          onChangeText={(text) => {
            nativeText.current = text;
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
          placeholder={gt`Or type a custom answer`}
          className="min-h-[54px] rounded-2xl border border-input-border bg-input px-3.5 py-3 font-sans text-base text-foreground"
        />
      </TextInputWrapper>
    </View>
  );
}
