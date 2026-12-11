import { spaceBookmarkDisplay } from "@t2code/client-runtime/spaces";
import type { SpaceBookmarkBlock } from "@t2code/contracts/spaces";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

/** A bookmark as a card; it opens its link only when the link is safe, and never fetches anything. */
export function SpacesBookmarkBlock(props: {
  readonly block: SpaceBookmarkBlock;
  readonly depth: number;
}) {
  const { href, title, description, host } = spaceBookmarkDisplay(props.block);
  return (
    <View className="px-4 py-2" style={{ marginLeft: props.depth * 16 }}>
      <Pressable
        accessibilityRole={href === null ? undefined : "link"}
        disabled={href === null}
        className="gap-1 rounded-lg border border-border p-3"
        onPress={href === null ? undefined : () => void tryOpenExternalUrl(href)}
      >
        <Text numberOfLines={2} className="text-base font-semibold text-foreground">
          {title}
        </Text>
        {description === null ? null : (
          <Text numberOfLines={3} className="text-sm text-foreground-muted">
            {description}
          </Text>
        )}
        {host === "" ? null : (
          <Text numberOfLines={1} className="text-xs text-foreground-muted">
            {host}
          </Text>
        )}
      </Pressable>
    </View>
  );
}
