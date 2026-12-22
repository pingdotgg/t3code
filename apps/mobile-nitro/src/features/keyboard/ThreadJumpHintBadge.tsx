import { Text, View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";

/** Covers the row's top trailing corner, where the time sits, without moving the row's contents. */
export function ThreadJumpHintBadge(props: { readonly label: string }) {
  const theme = useTheme();
  return (
    <View isUserInteractionEnabled={false} layout={{ position: "absolute", top: 8, right: 12 }}>
      <View
        layout={{
          minWidth: 36,
          alignItems: "center",
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderWidth: 1,
        }}
        style={{
          background: theme.secondaryFill,
          borderColor: theme.borderSubtle,
          cornerRadius: 6,
        }}
      >
        <Text fontSize={12} color={theme.muted}>
          {props.label}
        </Text>
      </View>
    </View>
  );
}
