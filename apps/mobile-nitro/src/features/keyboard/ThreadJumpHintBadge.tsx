import { Text, View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";

/** Floats over a row's trailing edge, so it fits every row layout without moving its contents. */
export function ThreadJumpHintBadge(props: { readonly label: string }) {
  const theme = useTheme();
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", top: 0, bottom: 0, right: 12, justifyContent: "center" }}
    >
      <View
        layout={{ paddingHorizontal: 6, paddingVertical: 2, borderWidth: 1 }}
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
