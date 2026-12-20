import {
  normalizeProviderAccentColor,
  providerAccentForegroundColor,
  providerInstanceInitials,
  providerInstanceTabMetrics,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { useAtomValue } from "@effect/atom-react";
import { normalizeProviderIconUrl, resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { memo } from "react";
import { Image, type ImageStyleProps, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { Icon } from "../../ui/Icon.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { rasterizeSvg } from "../../ui/uikit.ts";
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

class InstanceIconLoadError extends Schema.TaggedError<InstanceIconLoadError>()(
  "InstanceIconLoadError",
  { cause: Schema.Defect() },
) {}

/** UIImage cannot decode SVG, so an SVG icon is rasterized first. */
async function loadInstanceIcon(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Icon request failed with ${response.status}`);
  if (!(response.headers.get("content-type") ?? "").includes("svg")) {
    return response.arrayBuffer();
  }
  return rasterizeSvg(await response.text(), 144);
}

// Loaded before it is shown so a broken URL keeps the provider's mark instead of a blank box.
const instanceIconLoader = Atom.family((url: string) =>
  Atom.make(
    Effect.tryPromise({
      try: (signal) => loadInstanceIcon(url, signal),
      catch: (cause) => new InstanceIconLoadError({ cause }),
    }).pipe(Effect.map((bytes) => new ImageLoader(async () => bytes, { allowCaching: true }))),
  ).pipe(Atom.setIdleTTL(60 * 60_000), Atom.withLabel("provider-instance-icon")),
);

type ProviderIconProps = {
  readonly driver: string;
  readonly size: number;
  readonly iconUrl?: string | null | undefined;
  readonly opacity?: number;
};

/**
 * The instance's own icon when it has one, else the provider's mark from
 * scripts/provider-icons.ts; drivers without one get a neutral glyph. An ACP registry agent shows
 * its official icon in the text color, as apps/mobile tints it.
 */
export const ProviderIcon = memo(function ProviderIcon(props: ProviderIconProps) {
  const customIconUrl =
    props.driver === "acpRegistry" && resolveOfficialAcpRegistryIconUrl(props.iconUrl)
      ? null
      : normalizeProviderIconUrl(props.iconUrl);
  return customIconUrl === null ? (
    <DriverProviderIcon {...props} />
  ) : (
    <InstanceProviderIcon {...props} url={customIconUrl} />
  );
});

function InstanceProviderIcon(props: ProviderIconProps & { readonly url: string }) {
  const result = useAtomValue(instanceIconLoader(props.url));
  if (!AsyncResult.isSuccess(result)) return <DriverProviderIcon {...props} />;
  return (
    <Image
      image={result.value}
      resizeMode="contain"
      layout={boxLayout(props.size)}
      {...(props.opacity === undefined || props.opacity === 1
        ? {}
        : { style: { opacity: props.opacity } })}
    />
  );
}

function DriverProviderIcon(props: ProviderIconProps) {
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
  const acpIconUrl =
    props.driver === "acpRegistry" ? resolveOfficialAcpRegistryIconUrl(props.iconUrl) : null;
  if (acpIconUrl !== null) {
    return (
      <Image
        image={imageLoaderFor(acpIconUrl)}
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
}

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
          borderColor: theme.screen,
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
          {providerInstanceInitials(props.displayName)}
        </Text>
      </View>
    </View>
  );
});
