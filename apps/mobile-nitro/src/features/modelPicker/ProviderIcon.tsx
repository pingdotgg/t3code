import {
  normalizeProviderAccentColor,
  providerAccentForegroundColor,
  providerInstanceInitials,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts";
import { memo } from "react";
import { Image, MaskedView, Text, View } from "react-nitro-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { providerIcons } from "./icons/index.ts";

const boxLayoutBySize = new Map<number, { readonly width: number; readonly height: number }>();
function boxLayout(size: number) {
  let layout = boxLayoutBySize.get(size);
  if (layout === undefined) {
    layout = { width: size, height: size };
    boxLayoutBySize.set(size, layout);
  }
  return layout;
}

const BADGE_ANCHOR_LAYOUT = {
  position: "absolute" as const,
  right: -3,
  bottom: -3,
  width: 32,
  alignItems: "flex-end" as const,
};
const BADGE_PILL_LAYOUT = {
  height: 12,
  minWidth: 12,
  paddingLeft: 2,
  paddingRight: 2,
  borderWidth: 1,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const OPACITY_STYLE_06 = { opacity: 0.6 } as const;
const OPACITY_STYLE_03 = { opacity: 0.3 } as const;

/**
 * The provider's mark from scripts/provider-icons.ts; drivers without one get a neutral glyph. An
 * ACP registry agent shows its official icon in the text color, as apps/mobile tints it.
 */
export const ProviderIcon = memo(function ProviderIcon(props: {
  readonly driver: string;
  readonly size: number;
  readonly iconUrl?: string | null | undefined;
  readonly opacity?: number;
}) {
  const theme = useTheme();
  const sizeLayout = boxLayout(props.size);
  const opacityStyle =
    props.opacity === undefined
      ? undefined
      : props.opacity === 0.6
        ? OPACITY_STYLE_06
        : props.opacity === 0.3
          ? OPACITY_STYLE_03
          : { opacity: props.opacity };
  const acpIconUrl =
    props.driver === "acpRegistry" ? resolveOfficialAcpRegistryIconUrl(props.iconUrl) : null;
  if (acpIconUrl !== null) {
    return (
      <MaskedView
        layout={sizeLayout}
        {...(opacityStyle === undefined ? {} : { style: opacityStyle })}
        maskElement={
          <Image image={imageLoaderFor(acpIconUrl)} resizeMode="contain" layout={sizeLayout} />
        }
      >
        <View layout={sizeLayout} style={{ background: theme.foreground }} />
      </MaskedView>
    );
  }
  const icon = providerIcons[props.driver];
  if (icon === undefined) return <Icon name="cpu" size={props.size} color={theme.secondary} />;
  return (
    <Image
      image={icon[theme.appearance]}
      resizeMode="contain"
      layout={sizeLayout}
      {...(opacityStyle === undefined ? {} : { style: opacityStyle })}
    />
  );
});

/**
 * apps/mobile's ProviderInstanceIcon: the provider's mark, with the instance's initials in its
 * accent color when several instances of a driver could be confused.
 */
export const ProviderInstanceIcon = memo(function ProviderInstanceIcon(props: {
  readonly driver: string;
  readonly size: number;
  readonly iconUrl?: string | null | undefined;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly showBadge: boolean;
}) {
  const theme = useTheme();
  if (!props.showBadge) {
    return (
      <ProviderIcon driver={props.driver} size={props.size} iconUrl={props.iconUrl} opacity={0.6} />
    );
  }
  const accentColor = normalizeProviderAccentColor(props.accentColor);
  return (
    <View layout={boxLayout(props.size)}>
      <ProviderIcon driver={props.driver} size={props.size} iconUrl={props.iconUrl} opacity={0.6} />
      <View layout={BADGE_ANCHOR_LAYOUT}>
        <View
          layout={BADGE_PILL_LAYOUT}
          style={{
            background: accentColor ?? theme.card,
            borderColor: theme.screen,
            cornerRadius: 6,
          }}
        >
          <Text
            fontSize={7}
            lineHeight={9}
            fontWeight="semibold"
            color={accentColor ? providerAccentForegroundColor(accentColor) : theme.muted}
            numberOfLines={1}
          >
            {providerInstanceInitials(props.displayName)}
          </Text>
        </View>
      </View>
    </View>
  );
});
