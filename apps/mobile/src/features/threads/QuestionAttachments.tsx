import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { AsyncResult } from "effect/reactivity";
import * as Dialog from "../../components/ui/Dialog";
import { ComposerEditor, type ComposerEditorHandle } from "../../native/T3ComposerEditor";
import { useComposerImageUndo } from "../../state/useComposerImageUndo";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import {
  convertPastedImagesToAttachments,
  isPastedFileUri,
  type ComposerMediaSource,
} from "../../lib/composerImages";
import { loadResizeImageAttachments } from "../../state/preferences";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS, type UserInputQuestion } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Pressable, View } from "react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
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
  const inputRef = useRef<ComposerEditorHandle>(null);
  const bodyText = useScaledTextRole("body");
  const [contentHeight, setContentHeight] = useState(0);
  const countOtherAttachments = (key: string) => {
    if (!selectedThread) return 0;
    const current = appAtomRegistry.get(composerDraftsAtom);
    return props.questions.reduce((count, question) => {
      const target = questionAttachmentDraftKey(
        selectedThread.environmentId,
        selectedThread.id,
        props.requestId,
        question.id,
      );
      return target === key ? count : count + (current[target]?.attachments.length ?? 0);
    }, 0);
  };
  const append = (key: string, attachments: Parameters<typeof appendComposerDraftAttachments>[1]) =>
    selectedThread
      ? appendComposerDraftAttachments(key, attachments, {
          undoable: true,
          maxAttachments: Math.max(
            0,
            PROVIDER_SEND_TURN_MAX_ATTACHMENTS - countOtherAttachments(key),
          ),
        })
      : 0;
  const undoKey = selectedThread
    ? questionAttachmentDraftKey(
        selectedThread.environmentId,
        selectedThread.id,
        props.requestId,
        props.question.id,
      )
    : "";
  const imageUndo = useComposerImageUndo(undoKey, () => countOtherAttachments(undoKey));
  const paste = (pasted: ReadonlyArray<string>) => {
    const uris = pasted.filter((uri) => !isPastedFileUri(uri));
    if (uris.length === 0) return;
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
  };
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
      <Pressable
        accessible={false}
        disabled={props.disabled}
        onPress={() => inputRef.current?.focus()}
        className="min-h-[54px] rounded-2xl border border-input-border bg-input px-3.5 py-3"
      >
        <ComposerEditor
          ref={inputRef}
          {...imageUndo}
          literalText
          value={props.value}
          editable={!props.disabled}
          scrollEnabled={false}
          onChangeText={(text) => {
            // A one-line answer has no line breaks: Return closes the keyboard.
            if (props.question.initialAnswer === undefined && text.includes("\n")) {
              if (text.length === props.value.length + 1) inputRef.current?.blur();
              props.onChangeText(
                text.length === props.value.length + 1
                  ? text.replace("\n", "")
                  : text.replaceAll("\n", " "),
              );
              return;
            }
            props.onChangeText(text);
          }}
          onPasteImages={paste}
          onPasteContext={({ value, text, selection }) =>
            props.onChangeText(value.slice(0, selection.start) + text + value.slice(selection.end))
          }
          onContentSizeChange={({ height }) => setContentHeight(height)}
          onFocus={() => {
            focusedRef.current = true;
            onInputFocusChange?.(true);
          }}
          onBlur={() => {
            focusedRef.current = false;
            onInputFocusChange?.(false);
          }}
          placeholder={gt`Or type a custom answer`}
          textStyle={bodyText}
          style={{ height: Math.ceil(Math.max(bodyText.lineHeight, contentHeight)) }}
        />
      </Pressable>
    </View>
  );
}
