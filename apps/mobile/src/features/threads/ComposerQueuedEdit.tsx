import { Button } from "../../components/ui/Button";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { ThreadInlineFilePreview } from "./ThreadInlineFilePreview";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useAssetUrl } from "../../state/assets";
import { isQueuedRunHeldElsewhere, queuedEditHoldsIdleAgent } from "../../state/queued-run-edit";
import { environmentThreadDetails } from "../../state/threads";
import { assetImageSource } from "../../lib/assetImageSource";

const NO_WORKFLOW = Atom.make(null);

/** `runId` is the message open in the composer, or null when it holds the thread's own draft. */
export function useQueuedEditStatus(
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  runId: RunId | null,
) {
  const { environmentId, threadId } = thread;
  const workflow = useAtomValue(
    runId === null
      ? NO_WORKFLOW
      : environmentThreadDetails.queueWorkflowAtom({ environmentId, threadId }),
  );
  const run = workflow?.queuedRuns.find((queued) => queued.run.id === runId)?.run;
  return {
    agentReady: queuedEditHoldsIdleAgent(workflow, runId),
    heldElsewhere: run !== undefined && isQueuedRunHeldElsewhere(run),
  };
}

export function ComposerQueuedEditBanner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly saving: boolean;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const { agentReady, heldElsewhere } = useQueuedEditStatus(props, props.runId);
  return (
    <View className="flex-row items-center gap-2 px-4 pb-2">
      <SymbolView name="pencil" size={12} tintColorClassName="accent-foreground-muted" />
      <Text
        accessibilityLiveRegion="polite"
        className="min-w-0 flex-1 text-xs text-foreground-muted"
        numberOfLines={1}
      >
        {agentReady ? (
          <T>Agent is ready, waiting for your edit</T>
        ) : heldElsewhere ? (
          <T>Being edited elsewhere</T>
        ) : (
          <T>Editing queued message</T>
        )}
      </Text>
      <Button
        label={gt`Cancel`}
        tone="text"
        accessibilityLabel={gt`Cancel editing queued message`}
        disabled={props.saving}
        onPress={props.onCancel}
      />
    </View>
  );
}

export function ComposerQueuedEditAttachments(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly disabled: boolean;
  readonly onRemove: (attachmentId: string) => void;
}) {
  if (props.attachments.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      className="grow-0"
      contentContainerClassName="flex-row items-center gap-2"
    >
      {props.attachments.map((attachment) => (
        <QueuedEditAttachmentChip
          key={attachment.id}
          environmentId={props.environmentId}
          attachment={attachment}
          disabled={props.disabled}
          onRemove={props.onRemove}
        />
      ))}
    </ScrollView>
  );
}

function QueuedEditAttachmentChip(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
  readonly disabled: boolean;
  readonly onRemove: (attachmentId: string) => void;
}) {
  const gt = useGT();
  const { attachment } = props;
  const isImage = attachment.mimeType.startsWith("image/");
  const duration = voiceMessageDuration(attachment);
  const name = duration === null ? attachment.name : gt`Audio`;
  const resource = {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  } as const;
  const url = useAssetUrl(props.environmentId, isImage ? resource : null);

  return (
    <View
      className={
        duration !== null
          ? "flex-row items-center gap-2 pr-2"
          : "max-w-[180px] flex-row items-center gap-2 rounded-xl border border-border bg-card py-1 pl-1 pr-2"
      }
    >
      {duration !== null ? (
        <ThreadInlineFilePreview
          draft
          source={{ kind: "document", environmentId: props.environmentId, resource }}
          voiceDuration={duration}
        />
      ) : isImage && url !== null ? (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          contentFit="cover"
          style={{ width: 24, height: 24, borderRadius: 6 }}
          accessibilityIgnoresInvertColors
        />
      ) : (
        <View className="h-6 w-6 items-center justify-center rounded-md bg-subtle">
          <SymbolView
            name={isImage ? "photo" : "doc"}
            size={12}
            tintColorClassName="accent-icon-subtle"
          />
        </View>
      )}
      {duration === null ? (
        <Text className="min-w-0 shrink text-xs text-foreground" numberOfLines={1}>
          {attachment.name}
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Remove ${{ name }}`}
        disabled={props.disabled}
        hitSlop={8}
        onPress={() => props.onRemove(attachment.id)}
        className="active:opacity-70 disabled:opacity-40"
      >
        <SymbolView name="xmark.circle.fill" size={14} tintColorClassName="accent-icon-subtle" />
      </Pressable>
    </View>
  );
}
