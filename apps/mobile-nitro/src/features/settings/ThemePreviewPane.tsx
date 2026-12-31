import { View } from "nitro-ui-renderer";

import type { Theme } from "../../ui/theme.ts";

/** A bar `fraction` of its row wide, from the leading or trailing edge. */
function Bar(props: {
  readonly fraction: number;
  readonly height: number;
  readonly color: string;
  readonly trailing?: boolean;
}) {
  return (
    <View
      layout={{
        width: `${props.fraction * 100}%`,
        height: props.height,
        alignSelf: props.trailing ? "flex-end" : "flex-start",
      }}
      style={{ background: props.color, cornerRadius: props.height / 2 }}
    />
  );
}

/** A tiny screen drawn in a theme's own tokens: header, two lines, a user bubble. */
export function ThemePreviewPane(props: { readonly tokens: Theme }) {
  const t = props.tokens;
  return (
    <View layout={{ flex: 1 }} style={{ background: t.screen }}>
      <View
        layout={{ height: 18, flexDirection: "row", alignItems: "center", gap: 3, padding: 4 }}
        style={{ background: t.card }}
      >
        <View layout={{ width: 5, height: 5 }} style={{ background: t.primary, cornerRadius: 3 }} />
        <View layout={{ flex: 1, height: 3 }} style={{ background: t.muted, cornerRadius: 2 }} />
      </View>
      <View layout={{ flex: 1, justifyContent: "space-between", padding: 4 }}>
        <View layout={{ gap: 3 }}>
          <Bar fraction={0.72} height={5} color={t.subtleStrong} />
          <Bar fraction={0.46} height={5} color={t.subtleStrong} />
        </View>
        <View layout={{ gap: 3, paddingBottom: 6 }}>
          <Bar fraction={0.78} height={10} color={t.userBubble} trailing />
          <Bar fraction={0.38} height={3} color={t.muted} trailing />
        </View>
      </View>
    </View>
  );
}
