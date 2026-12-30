import { resolveBrowserAddressEdit } from "@t3tools/client-runtime/browser-address-edit";
import { isDarkThemeColor, themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { AccessibilityTitle, Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";

const ROW_HEIGHT = 56;
const FIELD_HEIGHT = 44;
const ROUND_BUTTON = 40;

export type BrowserBarProps = {
  readonly url: string;
  readonly editable: boolean;
  readonly canGoBack: boolean;
  readonly onClose: () => void;
  readonly onBack: () => void;
  readonly onReload: () => void;
  readonly onSubmit: (value: string) => void;
  readonly trailing?: ReactNode;
  /** The page's theme or background color; the app's sheet color until the page reports one. */
  readonly pageColor?: string | null;
};

/**
 * apps/mobile's BrowserChrome for a full-screen browser: Safari's bar above the page, tinted by
 * `pageColor`, with round glass controls and the address in a glass capsule. The RN app's bar
 * also shrinks to a host pill while the page scrolls down; here it stays expanded.
 */
export function BrowserChrome(props: {
  readonly bar: BrowserBarProps;
  readonly children: ReactNode;
}) {
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  const theme = useTheme();
  const surface = props.bar.pageColor || theme.sheet;
  return (
    <View
      layout={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}
      style={{ background: surface }}
    >
      <BrowserBar {...props.bar} surface={surface} topInset={insets.top} />
      <View layout={{ flex: 1, paddingBottom: bottomInset }}>{props.children}</View>
    </View>
  );
}

function BrowserBar(
  props: BrowserBarProps & { readonly surface: string; readonly topInset: number },
) {
  const m = useMessages();
  const dark = isDarkThemeColor(props.surface);
  const ink = dark ? "#ffffff" : "#000000";
  const scheme = dark ? "dark" : "light";
  return (
    <View
      layout={{
        paddingTop: props.topInset,
        height: props.topInset + ROW_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 12,
        paddingRight: 12,
      }}
      style={{ background: props.surface }}
    >
      <RoundButton
        icon="xmark"
        ink={ink}
        scheme={scheme}
        accessibilityTitle={m(msg("Close browser"))}
        onPress={props.onClose}
      />
      {props.canGoBack ? (
        <RoundButton
          icon="chevron.left"
          ink={ink}
          scheme={scheme}
          accessibilityTitle={m(msg({ context: "browser history" })`Back`)}
          onPress={props.onBack}
        />
      ) : null}
      <LiquidGlassView
        interactive
        colorScheme={scheme}
        style={{
          cornerRadius: FIELD_HEIGHT / 2,
          ...(Platform.OS === "android"
            ? {
                background: themeColorWithAlpha(ink, scheme === "dark" ? 0.1 : 0.06),
                borderWidth: 1,
                borderColor: themeColorWithAlpha(ink, scheme === "dark" ? 0.14 : 0.1),
              }
            : {}),
        }}
        layout={{
          flex: 1,
          minWidth: 0,
          height: FIELD_HEIGHT,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 14,
        }}
      >
        {props.editable ? (
          <TextInput
            // A new page resets what the field shows; typing keeps its draft until then.
            key={props.url}
            multiline
            defaultValue={props.url}
            placeholder={m(msg("Enter a URL"))}
            // Return submits instead of adding a line; pasted line breaks are stripped.
            onBeforeTextChange={(edit) => {
              const result = resolveBrowserAddressEdit(edit);
              if (result.submit !== null) props.onSubmit(result.submit);
              return result.nextText;
            }}
            layout={{ flex: 1, height: FIELD_HEIGHT, paddingTop: 12, paddingBottom: 10 }}
          />
        ) : (
          <Text
            fontSize={15}
            color={themeColorWithAlpha(ink, props.url ? 0.85 : 0.45)}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1 }}
          >
            {hostOf(props.url) || m(msg("Enter a URL"))}
          </Text>
        )}
        {props.editable ? (
          <Pressable
            onPress={props.onReload}
            accessibilityTitle={m(msg("Reload page"))}
            layout={{
              width: 36,
              height: FIELD_HEIGHT,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="arrow.clockwise" size={16} color={themeColorWithAlpha(ink, 0.85)} />
          </Pressable>
        ) : (
          // Only as tall as the icon: VoiceOver would read a taller view before the address.
          <View isUserInteractionEnabled={false} layout={{ width: 36, alignItems: "center" }}>
            <Icon name="arrow.clockwise" size={16} color={themeColorWithAlpha(ink, 0.35)} />
            <AccessibilityTitle title={m(msg("Reload page, unavailable"))} />
          </View>
        )}
      </LiquidGlassView>
      {props.trailing}
    </View>
  );
}

type RoundButtonBaseProps = {
  readonly icon: string;
  readonly ink: string;
  readonly scheme: "light" | "dark";
  readonly children?: ReactNode;
};

type RoundButtonProps =
  | (RoundButtonBaseProps & {
      /** Left out while the control is unavailable: the title then has to say so. */
      readonly onPress?: () => void;
      readonly accessibilityTitle: string;
    })
  | (RoundButtonBaseProps & {
      readonly onPress?: undefined;
      readonly accessibilityTitle?: undefined;
    });

/** A round glass control in the bar, such as close, back, tabs or the tab's menu. */
export function RoundButton(props: RoundButtonProps) {
  const content = (
    <LiquidGlassView
      interactive
      colorScheme={props.scheme}
      style={{
        cornerRadius: ROUND_BUTTON / 2,
        ...(Platform.OS === "android"
          ? {
              background: themeColorWithAlpha(props.ink, props.scheme === "dark" ? 0.1 : 0.06),
              borderWidth: 1,
              borderColor: themeColorWithAlpha(props.ink, props.scheme === "dark" ? 0.14 : 0.1),
            }
          : {}),
      }}
      layout={{
        width: ROUND_BUTTON,
        height: ROUND_BUTTON,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Icon name={props.icon} size={17} color={props.ink} />
      {props.children}
      {props.onPress === undefined && props.accessibilityTitle !== undefined ? (
        <AccessibilityTitle title={props.accessibilityTitle} />
      ) : null}
    </LiquidGlassView>
  );
  return props.onPress ? (
    <Pressable onPress={props.onPress} accessibilityTitle={props.accessibilityTitle}>
      {content}
    </Pressable>
  ) : (
    content
  );
}

/** The ink a control on `surface` draws with. */
export function browserInk(surface: string) {
  const dark = isDarkThemeColor(surface);
  return {
    ink: dark ? "#ffffff" : "#000000",
    scheme: dark ? ("dark" as const) : ("light" as const),
  };
}

function hostOf(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}
