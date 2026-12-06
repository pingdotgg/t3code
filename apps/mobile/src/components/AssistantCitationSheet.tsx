import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH, type AssistantCitation } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useState } from "react";
import { T, useGT } from "gt-react-native";
import { Platform, ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOpenLinkedThread } from "../features/threads/useOpenLinkedThread";
import { requestThreadMessageJump } from "../features/threads/threadMessageJump";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { AppText as Text } from "./ui/AppText";
import { ListActionRow } from "./ui/ListActionRow";
import { ListSection } from "./ui/ListSection";
import { Sheet } from "./ui/Sheet";

const CONTEXT_CHARS = 80;

function contextBefore(prefix: string) {
  const flat = prefix.replace(/\s+/g, " ");
  if (flat.length <= CONTEXT_CHARS) return flat.trimStart();
  const cut = flat.slice(-CONTEXT_CHARS);
  return `…${cut.slice(cut.indexOf(" ") + 1)}`;
}

function contextAfter(suffix: string) {
  const flat = suffix.replace(/\s+/g, " ");
  if (flat.length <= CONTEXT_CHARS) return flat.trimEnd();
  const cut = flat.slice(0, CONTEXT_CHARS);
  return `${cut.slice(0, cut.lastIndexOf(" "))}…`;
}

export function AssistantCitationSheet(props: {
  readonly citation: AssistantCitation;
  readonly onClose: () => void;
  readonly onRemove?: () => void;
  readonly onCommentChange?: (comment: string) => void;
  readonly canChangeComment?: (comment: string) => boolean;
}) {
  const gt = useGT();
  const openLinkedThread = useOpenLinkedThread();
  const insets = useSafeAreaInsets();
  const citation = props.citation;
  const [comment, setComment] = useState(citation.comment ?? "");
  const [copied, setCopied] = useState(false);
  const commentChanged = comment.trim() !== (citation.comment ?? "");
  const commentTooLong = commentChanged && props.canChangeComment?.(comment) === false;
  const close = () => {
    if (commentTooLong) return;
    if (props.onCommentChange && commentChanged) {
      props.onCommentChange(comment);
    }
    props.onClose();
  };
  return (
    <Sheet
      title={gt({ context: "noun, a quoted passage" })`Quote`}
      onClose={close}
      dismissDisabled={commentTooLong}
    >
      <ScrollView
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 24,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <View className="flex-row gap-3 rounded-2xl bg-grouped-card p-4">
          <View className="w-1 rounded-full bg-primary" />
          <Text selectable textRole="body" className="min-w-0 flex-1 text-foreground-muted">
            {contextBefore(citation.prefix)}
            <Text className="font-t3-medium text-foreground">{citation.text}</Text>
            {contextAfter(citation.suffix)}
          </Text>
        </View>
        {props.onCommentChange ? (
          <ListSection title={gt({ context: "noun" })`Comment`}>
            <TextInput
              accessibilityLabel={gt`Comment on quote`}
              placeholder={gt`Add an optional comment…`}
              placeholderTextColorClassName="accent-foreground-muted"
              multiline
              maxLength={ASSISTANT_CITATION_MAX_COMMENT_LENGTH}
              value={comment}
              onChangeText={setComment}
              className="min-h-24 px-4 py-3 text-base text-foreground"
              style={{ textAlignVertical: "top" }}
            />
            <View className="flex-row items-center justify-between gap-2 px-4 pb-3">
              {commentTooLong ? (
                <Text
                  accessibilityRole="alert"
                  accessibilityLiveRegion="assertive"
                  textRole="footnote"
                  className="min-w-0 flex-1 text-danger-foreground"
                >
                  <T>
                    This comment makes the message too long to send. Shorten it or discard your
                    changes.
                  </T>
                </Text>
              ) : (
                <View className="flex-1" />
              )}
              <Text
                textRole="caption"
                className={
                  commentTooLong
                    ? "tabular-nums text-danger-foreground"
                    : "tabular-nums text-foreground-muted"
                }
              >
                {`${comment.length}/${ASSISTANT_CITATION_MAX_COMMENT_LENGTH}`}
              </Text>
            </View>
          </ListSection>
        ) : citation.comment ? (
          <ListSection title={gt({ context: "noun" })`Comment`}>
            <Text selectable textRole="body" className="px-4 py-3 text-foreground">
              {citation.comment}
            </Text>
          </ListSection>
        ) : null}
        <ListSection>
          {commentTooLong ? (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Discard changes`}
              tone="danger"
              onPress={props.onClose}
            />
          ) : null}
          <ListActionRow
            icon="arrow.up.right"
            label={gt`Go to message`}
            disabled={commentTooLong}
            onPress={() => {
              if (commentTooLong) return;
              close();
              requestThreadMessageJump(scopedThreadKey(citation), citation.messageId);
              openLinkedThread(citation);
            }}
          />
          <ListActionRow
            icon={copied ? "checkmark" : "doc.on.doc"}
            label={copied ? gt`Copied quote` : gt`Copy quote`}
            onPress={() => {
              copyTextWithHaptic(citation.text);
              setCopied(true);
            }}
          />
          {props.onRemove ? (
            <ListActionRow
              icon="trash"
              label={gt`Remove from draft`}
              tone="danger"
              onPress={props.onRemove}
            />
          ) : null}
        </ListSection>
      </ScrollView>
    </Sheet>
  );
}
