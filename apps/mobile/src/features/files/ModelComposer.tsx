import type { EnvironmentId, PreviewAnnotationContextRecord } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ComposerEditor } from "../../components/ComposerEditor";
import { ComposerSurface, useComposerChrome } from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import type { DraftComposerImageAttachment } from "../../lib/composerImages";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useComposerAttachmentActions } from "../../state/use-composer-attachment-actions";
import { setComposerDraftText, useComposerDraft } from "../../state/use-composer-drafts";
import { ComposerAttachmentButton } from "../threads/ComposerAttachmentButton";
import { ModelNotesCard } from "./ModelNotesCard";
import { sendComposerDraft, useComposerSendable } from "./modelNotes";

/**
 * The thread's composer under a model: the same draft, editor and attachments, with the model's
 * notes on top. Its thread composer sends it, so the arrow follows that composer's send state.
 */
export function ModelComposer(props: {
  readonly draftKey: string;
  readonly environmentId: EnvironmentId | null;
  readonly annotation: {
    readonly record: PreviewAnnotationContextRecord;
    readonly screenshot: DraftComposerImageAttachment | null;
  } | null;
  readonly focusNoteId: string | null;
  readonly onRemoveNote: (noteId: string) => void;
  readonly onSent: () => void;
  /** Opens the thread, for a draft no mounted composer can send. */
  readonly onOpenThread?: (() => void) | undefined;
}) {
  const gt = useGT();
  const draft = useComposerDraft(props.draftKey);
  const sendable = useComposerSendable(props.draftKey);
  const serverConfig = useEnvironmentServerConfig(props.environmentId);
  const attach = useComposerAttachmentActions({ draftKey: props.draftKey, serverConfig });
  const { controlSize, paddingVertical } = useComposerChrome();
  const hasContent = draft.text.trim().length > 0 || draft.attachments.length > 0;
  // Without a mounted thread composer the arrow opens the thread, which sends from there.
  const canSend = sendable ?? (hasContent && props.onOpenThread !== undefined);
  const send = () => {
    if (sendComposerDraft(props.draftKey)) props.onSent();
    else props.onOpenThread?.();
  };
  return (
    <View className="px-3 pb-2 pt-2">
      <ComposerSurface animateLayout={false} style={{ borderRadius: 20, paddingVertical }}>
        {props.annotation ? (
          <View className="px-3 pt-2.5">
            <ModelNotesCard
              draftKey={props.draftKey}
              record={props.annotation.record}
              screenshot={props.annotation.screenshot}
              focusNoteId={props.focusNoteId}
              onRemoveNote={props.onRemoveNote}
            />
          </View>
        ) : null}
        <View className="flex-row items-end">
          <ComposerAttachmentButton
            size={controlSize}
            supportsFiles={serverConfig !== null}
            onPickMedia={attach.onPickDraftMedia}
            onPickFiles={attach.onPickDraftFiles}
          />
          <View className="min-h-[44px] min-w-0 flex-1 justify-center">
            <ComposerEditor
              draftKey={props.draftKey}
              {...(props.environmentId ? { environmentId: props.environmentId } : {})}
              value={draft.text}
              placeholder={gt`Ask anything`}
              multiline
              style={{ maxHeight: 120 }}
              contentInsetVertical={10}
              onChangeText={(text) => setComposerDraftText(props.draftKey, text)}
              onPasteImages={(uris) => void attach.onNativePasteImages(uris)}
            />
          </View>
          <ComposerActionButton
            size={controlSize}
            variant="primary"
            icon="arrow.up"
            accessibilityLabel={gt`Send`}
            disabled={!canSend}
            onPress={send}
          />
        </View>
      </ComposerSurface>
    </View>
  );
}
