import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import type { TocTarget } from "./blockVisibility";

/** The loaded headings of the page; tapping one scrolls the reader to it. */
export function SpacesTocBlock(props: {
  readonly headings: readonly TocTarget[];
  readonly depth: number;
  readonly onJump: (index: number) => void;
}) {
  const gt = useGT();
  return (
    <View className="gap-1 px-4 py-3" style={{ marginLeft: props.depth * 16 }}>
      {props.headings.length === 0 ? (
        <Text className="text-sm text-foreground-muted">{gt`Headings you add appear here.`}</Text>
      ) : (
        props.headings.map((heading) => (
          <Pressable
            key={heading.id}
            accessibilityRole="link"
            className="py-1"
            style={{ paddingLeft: (heading.level - 1) * 16 }}
            onPress={() => props.onJump(heading.index)}
          >
            <Text numberOfLines={2} className="text-base text-foreground-muted underline">
              {heading.text}
            </Text>
          </Pressable>
        ))
      )}
    </View>
  );
}
