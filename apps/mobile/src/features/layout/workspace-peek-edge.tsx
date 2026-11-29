import { Pressable, View } from "react-native";

import { WORKSPACE_PEEK_WIDTH } from "../../lib/layout";

/** The tappable edge of a pane the workspace carousel tucked aside; pressing slides it back. */
export function WorkspacePeekEdge(props: {
  readonly accessibilityLabel: string;
  readonly edge: "leading" | "trailing";
  /** Distance from the edge, such as the navigation rail's width. */
  readonly offset: number;
  readonly onPress: () => void;
}) {
  const leading = props.edge === "leading";
  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      className="absolute inset-y-0 items-center justify-center"
      onPress={props.onPress}
      style={({ pressed }) => [
        { width: WORKSPACE_PEEK_WIDTH, opacity: pressed ? 0.6 : 1 },
        leading ? { left: props.offset } : { right: props.offset },
      ]}
    >
      <View className="h-10 w-1 rounded-full bg-border" />
    </Pressable>
  );
}
