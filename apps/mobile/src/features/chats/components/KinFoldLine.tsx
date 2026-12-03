import * as Haptics from "expo-haptics";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import {
  kinFoldDecision,
  kinFoldTalk,
  type KinFeedRow,
} from "@t3tools/client-runtime/kin/kinChatFeed";

type FoldRow = Extract<KinFeedRow, { readonly type: "fold" }>;

/** Folded agent talk (DESIGN 8.3): one line naming who talked and what they settled. */
export function KinFoldLine(props: { readonly row: FoldRow; readonly onToggle: () => void }) {
  const { row } = props;
  const who = `${kinFoldTalk(row)}.`;
  const decision = kinFoldDecision(row);
  const count = `${row.count} messages`;
  return (
    <View className="px-4 py-1.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[who, decision, count].filter(Boolean).join(" ")}
        accessibilityHint={`Double tap to ${row.expanded ? "hide" : "show"} the messages.`}
        accessibilityState={{ expanded: row.expanded }}
        className="min-h-11 flex-row items-center gap-2 px-1 active:opacity-60"
        onPress={() => {
          void Haptics.selectionAsync();
          props.onToggle();
        }}
      >
        <Text textRole="footnote" className="min-w-0 shrink text-foreground-muted">
          {who}
          {decision ? <Text className="text-foreground"> {decision}</Text> : null} {count}
        </Text>
        <SymbolView
          name={row.expanded ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-icon-subtle"
        />
      </Pressable>
    </View>
  );
}
