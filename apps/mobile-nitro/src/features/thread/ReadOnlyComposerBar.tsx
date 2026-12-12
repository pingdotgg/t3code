import type { ReactNode } from "react";
import { View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";

/**
 * apps/mobile's ReadOnlyComposerBar: stands where the composer would for a thread that takes no
 * messages. `children` say what the thread is and how it is doing, then any actions.
 */
export function ReadOnlyComposerBar(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingTop: 8,
        paddingBottom: 8,
        paddingLeft: 16,
        paddingRight: 8,
        borderWidth: 1,
      }}
      style={{
        background: theme.cardAlt,
        borderColor: theme.borderSubtle,
        cornerRadius: 31,
      }}
    >
      {props.children}
    </View>
  );
}
