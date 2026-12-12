import { requireNativeView, requireOptionalNativeModule } from "expo";
import { Platform, type NativeSyntheticEvent, type ViewProps } from "react-native";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { flattenThemeColor } from "../../lib/mobileTheme";

interface NativePasteButtonProps extends ViewProps {
  readonly iconColor: string;
  readonly fillColor: string;
  readonly enabled: boolean;
  readonly appearance: "light" | "dark";
  readonly onPaste: (event: NativeSyntheticEvent<{ readonly text: string }>) => void;
}

function resolvePasteButton() {
  try {
    const module = requireOptionalNativeModule<{
      readonly ViewPrototypes?: { readonly T3NativeControls_PasteButton?: unknown };
    }>("T3NativeControls");
    if (!module?.ViewPrototypes?.T3NativeControls_PasteButton) return null;
    return requireNativeView<NativePasteButtonProps>("T3NativeControls", "PasteButton");
  } catch {
    return null;
  }
}

const NativePasteButton = Platform.OS === "ios" ? resolvePasteButton() : null;

export const hasNativeSecretPasteButton = NativePasteButton !== null;

/** iOS UIPasteControl that pastes plain text into a secret field without a permission prompt. */
export function SecretPasteButton(props: {
  readonly enabled: boolean;
  readonly onPaste: (text: string) => void;
}) {
  const { themeAppearance, themeVariables } = useAppearancePreferences();
  if (NativePasteButton === null) return null;
  // UIPasteControl requires opaque, high-contrast foreground and background colors.
  const fillColor = flattenThemeColor(
    themeVariables["--color-secondary"],
    themeVariables["--color-input"],
  );
  const iconColor = flattenThemeColor(themeVariables["--color-secondary-foreground"], fillColor);
  return (
    <NativePasteButton
      style={{ width: 36, height: 36 }}
      iconColor={iconColor}
      fillColor={fillColor}
      enabled={props.enabled}
      appearance={themeAppearance}
      onPaste={(event) => props.onPaste(event.nativeEvent.text)}
    />
  );
}
