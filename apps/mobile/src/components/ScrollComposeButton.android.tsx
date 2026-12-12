import { useUiTranslation } from "../lib/useUiTranslation";
import { NativeThemeHost } from "./ui/NativeThemeHost.android";
import { Box, ExtendedFloatingActionButton, Icon, Text } from "@expo/ui/jetpack-compose";
import {
  defaultMinSize,
  fillMaxWidth,
  height,
  onSizeChanged,
  semantics,
  size,
} from "@expo/ui/jetpack-compose/modifiers";

import { useState } from "react";
import { I18nManager, View, type StyleProp, type ViewStyle } from "react-native";
import { useAndroidControlSizing } from "./ui/useAndroidControlSizing";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { resolveScaledTextRole } from "../lib/appearancePreferences";

/** Keep the animated width and icon positioning entirely inside Compose, not Yoga. */
export function ScrollComposeButton(props: {
  readonly expanded: boolean;
  readonly onPress: () => void;
  readonly size?: number;
  readonly className?: string;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const t = useUiTranslation();

  const { appearance, themeVariables: colors } = useAppearancePreferences();
  const typography = resolveScaledTextRole("footnote", appearance.baseFontSize);
  const { iconSize, fabSize: scaledFabSize } = useAndroidControlSizing();
  const fabSize = props.size ?? scaledFabSize;
  const nativeSize = Math.max(56, fabSize);
  const scale = fabSize / nativeSize;
  const nativeIconSize = Math.round(iconSize / scale);
  const [hostWidth, setHostWidth] = useState<number | null>(null);
  const rememberWidth = ({ width }: { width: number }) => {
    setHostWidth((previous) => (previous === null ? width : Math.max(previous, width)));
  };
  const constrainedWidth =
    !props.expanded || (hostWidth !== null && hostWidth > nativeSize) ? hostWidth : null;
  const label = t("New thread");
  return (
    <View
      accessible={false}
      pointerEvents="box-none"
      className={props.className}
      style={[{ left: 20 }, props.style, { height: fabSize }]}
    >
      <View
        accessible={false}
        pointerEvents="box-none"
        style={{
          alignSelf: "flex-end",
          width: constrainedWidth ?? "100%",
          transform: [{ scale }],
          transformOrigin: I18nManager.isRTL ? "top left" : "top right",
        }}
      >
        <NativeThemeHost
          matchContents={{ vertical: true }}
          ignoreSafeAreaKeyboardInsets
          pointerEvents="box-none"
          style={{ width: "100%" }}
        >
          <Box modifiers={[fillMaxWidth()]} contentAlignment="centerEnd">
            <ExtendedFloatingActionButton
              expanded={props.expanded}
              onClick={props.onPress}
              containerColor={colors["--color-primary"]}
              modifiers={[
                defaultMinSize({ minWidth: nativeSize }),
                height(nativeSize),
                semantics({ contentDescription: label }),
                onSizeChanged(rememberWidth),
              ]}
            >
              <ExtendedFloatingActionButton.Icon>
                <Box modifiers={[size(nativeIconSize, nativeIconSize)]}>
                  <Icon
                    source={require("../../assets/icons/compose.xml")}
                    size={nativeIconSize}
                    tint={colors["--color-primary-foreground"]}
                  />
                </Box>
              </ExtendedFloatingActionButton.Icon>
              <ExtendedFloatingActionButton.Text>
                <Text
                  color={colors["--color-primary-foreground"]}
                  style={{
                    fontSize: typography.fontSize / scale,
                    lineHeight: typography.lineHeight / scale,
                    fontWeight: "500",
                  }}
                >
                  {label}
                </Text>
              </ExtendedFloatingActionButton.Text>
            </ExtendedFloatingActionButton>
          </Box>
        </NativeThemeHost>
      </View>
    </View>
  );
}
