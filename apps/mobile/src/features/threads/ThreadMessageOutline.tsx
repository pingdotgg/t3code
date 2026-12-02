import { LegendList } from "@legendapp/list/react-native";
import { useGT } from "gt-react-native";
import {
  isCompactionCommandMessage,
  isThreadMoveMessage,
  type MessageId,
} from "@t3tools/contracts";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { truncate } from "@t3tools/shared/String";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { AppText } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import type { ThreadFeedEntry } from "../../lib/threadActivity";
import type { ThreadFeedHistoryControls } from "./ThreadFeed";
import { requestThreadMessageJump } from "./threadMessageJump";

export interface ThreadMessageOutlineProps {
  readonly threadKey: string;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly history?: ThreadFeedHistoryControls;
}

export function ThreadMessageOutline(
  props: ThreadMessageOutlineProps & { readonly onClose: () => void },
) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const messages = props.feed.flatMap((entry) => {
    if (entry.type !== "message" || entry.message.role !== "user") return [];
    const message = entry.message;
    if (
      message.createdBy === "system" ||
      isCompactionCommandMessage(message) ||
      isThreadMoveMessage(message)
    ) {
      return [];
    }
    const presentation = resolveUserMessagePresentation(message);
    return presentation.attribution === null ? [{ id: message.id, text: presentation.text }] : [];
  });
  const jump = (id: MessageId) => {
    requestThreadMessageJump(props.threadKey, id);
    props.onClose();
  };
  const latest = messages.at(-1);

  return (
    <Sheet title={gt`Message outline`} onClose={props.onClose}>
      <LegendList
        renderScrollComponent={NativeScrollView}
        nestedScrollEnabled
        estimatedItemSize={72}
        className="flex-1 bg-sheet android:bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: Math.max(16, insets.bottom) }}
        data={messages}
        keyExtractor={(message) => message.id}
        ListHeaderComponent={
          <View>
            {latest ? (
              <ListActionRow
                label={gt`Jump to my last message`}
                icon="arrow.down"
                onPress={() => jump(latest.id)}
              />
            ) : null}
            {props.history ? (
              <>
                {props.history.error ? (
                  <AppText className="px-4 py-3 text-danger-foreground">
                    {props.history.error}
                  </AppText>
                ) : null}
                {props.history.hasMoreHistory ? (
                  <ListActionRow
                    label={gt`Load earlier`}
                    loading={props.history.loading}
                    onPress={props.history.onLoadEarlier}
                  />
                ) : null}
                {props.history.gaps.map((gap) => (
                  <ListActionRow
                    key={gap.seamItemId}
                    label={gt`Load skipped activity`}
                    loading={props.history?.loading}
                    onPress={() => {
                      void props.history?.onLoadGap(gap.seamItemId);
                    }}
                  />
                ))}
              </>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          <AppText className="px-4 py-3 text-foreground-muted">{gt`No user messages`}</AppText>
        }
        renderItem={({ item }) => (
          <ListActionRow
            label={
              truncate(
                assistantCitationsToPlainText(
                  composerFileLinksToPlainText(
                    replaceComposerContextReferences(item.text, (reference) => reference.label),
                  ),
                ).replace(/\s+/g, " "),
                160,
              ) || gt`User message`
            }
            onPress={() => jump(item.id)}
          />
        )}
      />
    </Sheet>
  );
}
