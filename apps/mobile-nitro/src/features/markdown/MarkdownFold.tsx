import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const HEADER_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  minHeight: 40,
  paddingTop: 8,
  paddingBottom: 8,
} as const;

// Rows unmount and are recycled as the list scrolls. Holds only folds that differ from their reply.
const toggledFolds = new Map<string, boolean>();

/** A `<details>` block, drawn as apps/mobile's. Its body mounts only while it is open. */
export function MarkdownFold(props: {
  /** Names the fold for as long as the app runs; without it a fold forgets its state with its row. */
  readonly stateKey: string | undefined;
  readonly summary: string;
  readonly initiallyOpen: boolean;
  readonly children: ReactNode;
}) {
  const { stateKey, initiallyOpen } = props;
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(
    () => (stateKey === undefined ? undefined : toggledFolds.get(stateKey)) ?? initiallyOpen,
  );
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (stateKey === undefined) return;
    if (next === initiallyOpen) toggledFolds.delete(stateKey);
    else toggledFolds.set(stateKey, next);
  };
  return (
    <View>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
      <Pressable onPress={toggle} layout={HEADER_LAYOUT}>
        <Icon
          name={expanded ? "chevron.down" : "chevron.right"}
          size={12}
          color={theme.iconSubtle}
        />
        <Text
          fontSize={14}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={0}
          layout={{ flexShrink: 1 }}
        >
          {props.summary || m(msg({ context: "fallback summary of a collapsed section" })`Details`)}
        </Text>
      </Pressable>
      {/* Not indented: images inside are sized to the full timeline width. */}
      {expanded ? <View layout={{ paddingBottom: 12 }}>{props.children}</View> : null}
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
    </View>
  );
}
