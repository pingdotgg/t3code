import { LegendList } from "@legendapp/list/react-native";
import { useGT } from "gt-react-native";
import type { MessageId } from "@t3tools/contracts";
import {
  replaceComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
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
  const messages = props.feed.flatMap((entry) =>
    entry.type === "message" && entry.message.role === "user" ? [entry.message] : [],
  );
  const jump = (id: MessageId) => {
    requestThreadMessageJump(props.threadKey, id);
    props.onClose();
  };
  const latest = messages.at(-1);

  return (
    <Sheet title={gt("Message outline")} onClose={props.onClose}>
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1 bg-sheet android:bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: Math.max(16, insets.bottom) }}
        data={messages}
        keyExtractor={(message) => message.id}
        ListHeaderComponent={
          <View>
            {latest ? (
              <ListActionRow
                label={gt("Jump to my last message")}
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
                <ListActionRow
                  label={gt("Load earlier")}
                  loading={props.history.loading}
                  disabled={!props.history.hasMoreHistory}
                  onPress={props.history.onLoadEarlier}
                />
              </>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          <AppText className="px-4 py-3 text-foreground-muted">{gt("No user messages")}</AppText>
        }
        renderItem={({ item }) => (
          <ListActionRow
            label={
              (isAttachmentOnlyBootstrapPrompt(item.text)
                ? ""
                : replaceComposerContextReferences(item.text, (reference) => reference.label)
              )
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 160) || gt("User message")
            }
            onPress={() => jump(item.id)}
          />
        )}
      />
    </Sheet>
  );
}
