import {
  normalizeProviderAccentColor,
  providerAccentForegroundColor,
  providerInstanceInitials,
  providerInstanceTabMetrics,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { localAcpIconUrl } from "@t3tools/shared/localAcpIcon";
import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts/acpRegistry";
import { memo } from "react";
import { Image, type ImageStyleProps, Text, View } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { imageLoaderFor, svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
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

const OPACITY_STYLE_06 = { opacity: 0.6 } as const;
const OPACITY_STYLE_03 = { opacity: 0.3 } as const;
const acpStyleCache = new Map<string, ImageStyleProps>();

function isSvgIconUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".svg");
  } catch {
    return false;
  }
}

function acpImageStyle(tintColor: string, opacity?: number): ImageStyleProps {
  const key = opacity === undefined || opacity === 1 ? tintColor : `${tintColor}@${opacity}`;
  let style = acpStyleCache.get(key);
  if (style === undefined) {
    if (acpStyleCache.size > 32) acpStyleCache.clear();
    style = opacity === undefined || opacity === 1 ? { tintColor } : { tintColor, opacity };
    acpStyleCache.set(key, style);
  }
  return style;
}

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
    props.opacity === undefined || props.opacity === 1
      ? undefined
      : props.opacity === 0.6
        ? OPACITY_STYLE_06
        : props.opacity === 0.3
          ? OPACITY_STYLE_03
          : { opacity: props.opacity };
  const local = props.driver === "acpRegistry" ? localAcpIconUrl(props.iconUrl) : undefined;
  if (local) {
    return (
      <Image
        image={imageLoaderFor(local)}
        resizeMode="contain"
        layout={sizeLayout}
        {...(opacityStyle === undefined ? {} : { style: opacityStyle })}
      />
    );
  }
  const acpIconUrl =
    props.driver === "acpRegistry" ? resolveOfficialAcpRegistryIconUrl(props.iconUrl) : null;
  if (acpIconUrl !== null) {
    // Official ACP registry icons are SVGs; Android BitmapFactory and UIImage cannot decode raw SVG.
    const loader = isSvgIconUrl(acpIconUrl)
      ? svgImageLoaderFor(acpIconUrl, Math.max(48, Math.round(props.size * 3)))
      : imageLoaderFor(acpIconUrl);
    return (
      <Image
        image={loader}
        resizeMode="contain"
        layout={sizeLayout}
        style={acpImageStyle(theme.foreground, props.opacity)}
      />
    );
  }
  const icon = providerIcons[props.driver];
  if (icon === undefined) {
    return <Icon name="cpu" size={props.size} color={theme.secondary} opacity={props.opacity} />;
  }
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
  readonly badgeText?: string | undefined;
  /** What the icon sits on; the ring around the badge matches it. */
  readonly surfaceColor?: string | undefined;
  readonly showBadge: boolean;
  readonly opacity?: number;
}) {
  const theme = useTheme();
  const isDarkMode = theme.appearance === "dark";
  if (!props.showBadge) {
    return (
      <ProviderIcon
        driver={props.driver}
        size={props.size}
        iconUrl={props.iconUrl}
        opacity={props.opacity}
      />
    );
  }
  const accentColor = normalizeProviderAccentColor(props.accentColor);
  const tab = providerInstanceTabMetrics(props.size);
  const badgeDim = props.opacity !== undefined && props.opacity !== 1;
  return (
    <View layout={{ flexDirection: "row", alignItems: "flex-end" }}>
      <ProviderIcon
        driver={props.driver}
        size={props.size}
        iconUrl={props.iconUrl}
        opacity={props.opacity}
      />
      <View
        layout={{
          height: tab.height + tab.ring * 2,
          paddingLeft: tab.paddingHorizontal,
          paddingRight: tab.paddingHorizontal,
          borderWidth: tab.ring,
          marginLeft: -tab.overlap,
          marginBottom: -tab.drop,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{
          background: accentColor ?? (isDarkMode ? "#454545" : "#e4e4e7"),
          borderColor: props.surfaceColor ?? theme.screen,
          cornerRadius: tab.borderRadius + tab.ring,
          ...(badgeDim ? { opacity: props.opacity } : {}),
        }}
      >
        <Text
          fontSize={tab.fontSize}
          lineHeight={tab.height}
          fontWeight="bold"
          color={
            accentColor
              ? providerAccentForegroundColor(accentColor)
              : isDarkMode
                ? "#ffffff"
                : "#171717"
          }
          numberOfLines={1}
          iosRenderer="label"
        >
          {props.badgeText ?? providerInstanceInitials(props.displayName)}
        </Text>
      </View>
    </View>
  );
});
