import { SymbolView } from "./AppSymbol";
import { NativeThemeHost } from "./NativeThemeHost.android";
import {
  Box,
  Button as ComposeButton,
  LoadingIndicator,
  FilledTonalButton,
  Row,
  RNHostView,
  Text,
  TextButton,
} from "@expo/ui/jetpack-compose";
import { fillMaxWidth, semantics, size } from "@expo/ui/jetpack-compose/modifiers";
import { View } from "react-native";

import { useControlTheme } from "./useControlTheme";
import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import type { ButtonProps } from "./Button";
import { PressableButton } from "./PressableButton";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

export function Button(props: ButtonProps) {
  const { colors } = useControlTheme();
  const typography = useScaledTextRole("footnote");
  const { scale, mediumIconSize } = useAndroidControlSizing();
  const buttonSize = props.size ?? "default";
  // Material 3 Compose buttons enforce a 40dp visual floor; compact/inline capsules use
  // PressableButton so the pill stays slim while the outer Pressable keeps a 48dp touch target.
  if (props.stretch || buttonSize !== "default") {
    return <PressableButton {...props} />;
  }
  const tone = props.tone ?? "secondary";
  const Component =
    tone === "text" ? TextButton : tone === "secondary" ? FilledTonalButton : ComposeButton;
  const containerColor =
    tone === "contrast"
      ? colors["--color-foreground"]
      : tone === "primary"
        ? colors["--color-primary"]
        : tone === "danger"
          ? colors["--color-danger"]
          : tone === "text"
            ? "#00000000"
            : colors["--color-secondary"];
  const contentColor =
    tone === "contrast"
      ? colors["--color-screen"]
      : tone === "primary"
        ? colors["--color-primary-foreground"]
        : tone === "danger"
          ? colors["--color-danger-foreground"]
          : tone === "text"
            ? colors["--color-primary-text"]
            : colors["--color-secondary-foreground"];
  const contentDescription =
    props.accessibilityLabel && props.accessibilityLabel !== props.label
      ? props.accessibilityLabel
      : undefined;
  return (
    <View
      accessible={false}
      style={[
        props.fullWidth ? { width: "100%" } : { alignSelf: "flex-start" },
        props.disabled && { opacity: 0.5 },
      ]}
    >
      <NativeThemeHost
        matchContents={props.fullWidth ? { vertical: true } : true}
        ignoreSafeAreaKeyboardInsets
        style={props.fullWidth ? { width: "100%" } : { alignSelf: "flex-start" }}
      >
        <Component
          enabled={!props.disabled && !props.loading}
          onClick={props.onPress}
          contentPadding={{ start: 20, end: 20, top: 8, bottom: 8 }}
          modifiers={[
            ...(props.fullWidth ? [fillMaxWidth()] : []),
            ...(contentDescription ? [semantics({ contentDescription })] : []),
          ]}
          colors={{
            containerColor,
            contentColor,
            disabledContainerColor: colors["--color-subtle-strong"],
            disabledContentColor: colors["--color-foreground-muted"],
          }}
        >
          <Row verticalAlignment="center">
            {props.loading ? (
              <>
                <LoadingIndicator
                  modifiers={[size(mediumIconSize, mediumIconSize)]}
                  color={colors["--color-foreground-muted"]}
                />
                <Box modifiers={[size(8 * scale, 1)]} />
              </>
            ) : props.icon ? (
              <>
                <RNHostView matchContents modifiers={[size(mediumIconSize, mediumIconSize)]}>
                  <View
                    accessible={false}
                    importantForAccessibility="no-hide-descendants"
                    style={{ width: mediumIconSize, height: mediumIconSize }}
                  >
                    <SymbolView
                      name={props.icon}
                      size={mediumIconSize}
                      tintColor={props.disabled ? colors["--color-foreground-muted"] : contentColor}
                    />
                  </View>
                </RNHostView>
                <Box modifiers={[size(8 * scale, 1)]} />
              </>
            ) : null}
            <Text style={{ ...typography, fontWeight: "500" }}>{props.label}</Text>
          </Row>
        </Component>
      </NativeThemeHost>
    </View>
  );
}
