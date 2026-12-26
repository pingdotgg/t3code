import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

const flat = (text: string) => text.replace(/\s+/g, " ");

/**
 * A quoted or replied-to response inside a sent message, matching desktop's inset card. Tapping it
 * goes to the source response; a quote's comment follows as text.
 */
export function MessageQuoteCard(props: {
  readonly citation: AssistantCitation;
  readonly accessibilityLabel: string;
  /** A reply names the subagents its response was about. */
  readonly title?: string;
  /** Shows how the response starts, as a reply does, instead of the passage in its context. */
  readonly opening?: boolean;
}) {
  const openLinkedThread = useOpenLinkedThread();
  const { comment, prefix, suffix, text } = props.citation;
  const plain = props.opening === true || (prefix === "" && suffix === "");
  return (
    <View className="gap-1.5">
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={props.accessibilityLabel}
        className="rounded-[10px] bg-user-bubble-foreground/10 px-2.5 py-1.5 active:bg-user-bubble-foreground/15"
        onPress={() => {
          requestThreadMessageJump(
            scopedThreadKey(props.citation),
            props.citation.messageId,
            props.opening ? undefined : props.citation,
          );
          openLinkedThread(props.citation);
        }}
      >
        {props.title ? (
          <Text numberOfLines={1} className="font-t3-medium text-xs text-user-bubble-foreground">
            {props.title}
          </Text>
        ) : null}
        <Text numberOfLines={2} className="text-sm text-user-bubble-foreground-muted">
          {plain ? (
            flat(text)
          ) : (
            <>
              {prefix ? `…${flat(prefix)}` : null}
              <Text className="bg-user-bubble-foreground/15 text-user-bubble-foreground">
                {flat(text)}
              </Text>
              {suffix ? `${flat(suffix)}…` : null}
            </>
          )}
        </Text>
      </Pressable>
      {comment && !props.opening ? (
        <Text selectable textRole="body" className="text-user-bubble-foreground">
          {comment}
        </Text>
      ) : null}
    </View>
  );
}
