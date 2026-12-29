import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { assistantCitationDirection } from "@t3tools/shared/assistantCitations";
import { withTextDirectionMark } from "@t3tools/shared/textDirection";
import { useState } from "react";
import { T, useGT } from "gt-react-native";
import { Platform, ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOpenLinkedThread } from "../features/threads/useOpenLinkedThread";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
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
  // A space only at the quote's edge marks no partial word to drop.
  const start = cut.indexOf(" ") + 1;
  return `…${cut.slice(start < cut.length ? start : 0)}`;
}

function contextAfter(suffix: string) {
  const flat = suffix.replace(/\s+/g, " ");
  if (flat.length <= CONTEXT_CHARS) return flat.trimEnd();
  const cut = flat.slice(0, CONTEXT_CHARS);
  const end = cut.lastIndexOf(" ");
  return `${cut.slice(0, end > 0 ? end : -1)}…`;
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
  const direction = assistantCitationDirection(citation);
  const [comment, setComment] = useState(citation.comment ?? "");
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
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 24,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <View className="flex-row gap-3 rounded-2xl bg-grouped-card p-4">
          <View className="w-1 rounded-full bg-primary" />
          <Text
            selectable
            textRole="body"
            className="min-w-0 flex-1 text-foreground-muted"
            style={{ writingDirection: direction }}
          >
            {withTextDirectionMark(contextBefore(citation.prefix), direction)}
            <Text className="font-t3-medium text-foreground">
              {withTextDirectionMark(citation.text, direction)}
            </Text>
            {withTextDirectionMark(contextAfter(citation.suffix), direction)}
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
            {commentTooLong ? (
              <Text textRole="body" className="px-4 pb-3 text-foreground-muted">
                <T>
                  This comment makes the message too long to send. Shorten it to save and close.
                </T>
              </Text>
            ) : null}
          </ListSection>
        ) : citation.comment ? (
          <ListSection title={gt({ context: "noun" })`Comment`}>
            <Text selectable textRole="body" className="px-4 py-3 text-foreground">
              {citation.comment}
            </Text>
          </ListSection>
        ) : null}
        <ListSection>
          <ListActionRow
            icon="arrow.up.right"
            label={gt`Go to message`}
            onPress={() => {
              if (commentTooLong) return;
              close();
              requestThreadMessageJump(scopedThreadKey(citation), citation.messageId);
              openLinkedThread(citation);
            }}
          />
          <ListActionRow
            icon="doc.on.doc"
            label={gt`Copy quote`}
            onPress={() => copyTextWithHaptic(citation.text)}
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
