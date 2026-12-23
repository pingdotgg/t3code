import type { MobileSurfaceStyleTokens } from "@t3tools/shared/mobileSurfaceStyle";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../components/ui/AppSymbol";
import { SurfaceFrame } from "../components/ui/SurfaceFrame";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { themeColorWithAlpha, type MobileThemeVariables } from "../lib/mobileTheme";
import type { NativeMarkdownTextStyle } from "./SelectableMarkdownText.types";

export function isUserBubbleMarkdownStyle(
  textStyle: NativeMarkdownTextStyle,
  themeVariables: MobileThemeVariables,
  surfaceTokens: MobileSurfaceStyleTokens,
): boolean {
  return (
    textStyle.codeBlockBackgroundColor === themeVariables["--color-md-user-fence-bg"] ||
    textStyle.codeBackgroundColor === themeVariables["--color-md-user-code-bg"] ||
    (textStyle.codeBlockBackgroundColor === surfaceTokens.bubbleWellSurface.backgroundColor &&
      textStyle.codeBlockBackgroundColor !== surfaceTokens.codeBlockSurface.backgroundColor &&
      textStyle.codeBlockBackgroundColor !== themeVariables["--color-md-code-bg"])
  );
}

/**
 * The native code block's border and header, for a fence drawn in React once it closes.
 * The block slot already applies the code block's outer margins.
 */
export function CodeBlockFrame(props: {
  readonly label: string;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly actions: ReactNode;
  readonly children: ReactNode;
}) {
  const { textStyle } = props;
  const { surfaceTokens, themeVariables } = useAppearancePreferences();
  const surface = isUserBubbleMarkdownStyle(textStyle, themeVariables, surfaceTokens)
    ? surfaceTokens.bubbleWellSurface
    : surfaceTokens.codeBlockSurface;
  return (
    <SurfaceFrame tokens={surface} borderRadius={10}>
      <View
        style={[
          styles.header,
          {
            backgroundColor: surfaceTokens.codeBlockHeaderOverlay,
            borderBottomColor: surfaceTokens.codeBlockHeaderDivider,
          },
        ]}
      >
        <Text
          style={[
            styles.label,
            {
              color: themeColorWithAlpha(textStyle.codeColor, 0.6),
              fontSize: textStyle.fontSize * 0.9 * 0.85,
            },
          ]}
        >
          {props.label}
        </Text>
        <View style={styles.actions}>{props.actions}</View>
      </View>
      {props.children}
    </SurfaceFrame>
  );
}

/** A header icon; `active` draws it at full strength, as the native wrap toggle when on. */
export function CodeBlockHeaderButton(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly active?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      hitSlop={10}
      onPress={props.onPress}
    >
      <SymbolView
        name={props.icon}
        size={14}
        tintColor={
          props.active
            ? props.textStyle.codeColor
            : themeColorWithAlpha(props.textStyle.codeColor, 0.6)
        }
        type="monochrome"
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: {
    minHeight: 32,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  label: { fontWeight: "500" },
  actions: { flexDirection: "row", alignItems: "center", gap: 14 },
});
