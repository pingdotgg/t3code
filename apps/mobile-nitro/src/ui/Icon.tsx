import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import { SymbolIconView } from "app-t3uikit";
import { memo } from "react";
import { Platform } from "nitro-ui-core";
import {
  type ColorValue,
  Image,
  type ImageStyleProps,
  registerView,
  type SharedViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";

import { glyphIcons } from "./icons/index.ts";
import { getPierreSymbolIcon, PIERRE_ICON_PAD } from "./icons/pierreSymbols.ts";
import { lazyComponent } from "./lazyComponent.tsx";
import { preloadSymbols } from "./uikit.ts";

interface NativeSymbolIconProps extends SharedViewProps {
  name?: string;
  size?: number;
  color?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    SymbolIconView: { view: SymbolIconView; props: NativeSymbolIconProps };
  }
}

const NativeSymbolIcon = registerView("SymbolIconView", () => new SymbolIconView(), {
  ...viewPropsSetters,
  name: (view, value) => {
    view.name = value ?? "";
  },
  size: (view, value) => {
    view.size = value ?? 18;
  },
  color: (view, value) => {
    view.color = value ?? "";
  },
});

const AssetIcon = lazyComponent(() => import("./AssetIcon.tsx").then((module) => module.AssetIcon));

const layoutByKey = new Map<
  string,
  { readonly width: number; readonly height: number; readonly marginLeft?: number }
>();
const imageStyleByKey = new Map<string, ImageStyleProps>();
const opacityStyleByValue = new Map<number, { readonly opacity: number }>();

function iconLayout(size: number, marginLeft?: number) {
  const key = marginLeft === undefined || marginLeft === 0 ? `${size}` : `${size}:${marginLeft}`;
  let layout = layoutByKey.get(key);
  if (layout === undefined) {
    layout =
      marginLeft === undefined || marginLeft === 0
        ? { width: size, height: size }
        : { width: size, height: size, marginLeft };
    layoutByKey.set(key, layout);
  }
  return layout;
}

type PierreLayout = {
  readonly width: number;
  readonly height: number;
  readonly marginTop: number;
  readonly marginBottom: number;
  readonly marginLeft: number;
  readonly marginRight: number;
};

const pierreLayoutByKey = new Map<string, PierreLayout>();

// Pierre icons keep a margin around their 24 grid for badges drawn past it, so the image is that
// much larger and negative margins take it back: the glyph lands where a `size` box would.
function pierreLayout(size: number, marginLeft?: number) {
  const key = `${size}:${marginLeft ?? 0}`;
  let layout = pierreLayoutByKey.get(key);
  if (layout === undefined) {
    const pad = (size * PIERRE_ICON_PAD) / 24;
    layout = {
      width: size + 2 * pad,
      height: size + 2 * pad,
      marginTop: -pad,
      marginBottom: -pad,
      marginLeft: (marginLeft ?? 0) - pad,
      marginRight: -pad,
    };
    pierreLayoutByKey.set(key, layout);
  }
  return layout;
}

function opacityStyle(opacity: number | undefined): { readonly opacity: number } | undefined {
  if (opacity === undefined || opacity === 1) return undefined;
  let style = opacityStyleByValue.get(opacity);
  if (style === undefined) {
    style = { opacity };
    opacityStyleByValue.set(opacity, style);
  }
  return style;
}

function tintedImageStyle(color: ColorValue, opacity?: number): ImageStyleProps {
  const key = opacity === undefined || opacity === 1 ? `${color}` : `${color}@${opacity}`;
  let style = imageStyleByKey.get(key);
  if (style === undefined) {
    if (imageStyleByKey.size > 256) imageStyleByKey.clear();
    style =
      opacity === undefined || opacity === 1 ? { tintColor: color } : { tintColor: color, opacity };
    imageStyleByKey.set(key, style);
  }
  return style;
}

function toCssColor(color: ColorValue): string {
  if (typeof color === "string") return color;
  return `#${(color >>> 0).toString(16).padStart(8, "0")}`;
}

const ALIASES: Record<string, string> = {
  "pull-request": "arrow.triangle.pull",
};
const FILE_ICON_PREFIX = "filetype.";
const MARK_PREFIX = "sourcecontrol.";

/** The `Icon` name of the Pierre file icon apps/mobile shows for `path` in trees and file links. */
export function fileIconName(path: string): string {
  return FILE_ICON_PREFIX + resolveMarkdownFileIcon(path);
}

/**
 * An SF Symbol or app glyph in any color. SF Symbols render through a cached native CGImage
 * layer; tinted custom glyphs use native Image `tintColor` (no offscreen CALayer.mask pass).
 */
function IconView(props: {
  /** An SF Symbol name, an app glyph name, a `fileIconName` or a `sourcecontrol.` mark. */
  readonly name: string;
  readonly size?: number;
  readonly marginLeft?: number;
  readonly color: ColorValue;
  readonly opacity?: number;
}) {
  const size = props.size ?? 18;
  const layout = iconLayout(size, props.marginLeft);
  const alphaStyle = opacityStyle(props.opacity);
  const assetKind = props.name.startsWith(FILE_ICON_PREFIX)
    ? "file"
    : props.name.startsWith(MARK_PREFIX)
      ? "mark"
      : undefined;
  if (assetKind !== undefined) {
    return (
      <AssetIcon
        kind={assetKind}
        token={props.name.slice((assetKind === "file" ? FILE_ICON_PREFIX : MARK_PREFIX).length)}
        layout={layout}
        alphaStyle={alphaStyle}
        tintStyle={tintedImageStyle(props.color, props.opacity)}
        fallback={
          <NativeSymbolIcon
            name={props.name}
            size={size}
            color={toCssColor(props.color)}
            layout={layout}
            {...(alphaStyle === undefined ? {} : { style: alphaStyle })}
          />
        }
      />
    );
  }
  const name = ALIASES[props.name] ?? props.name;
  const pierre = Platform.OS === "android" ? getPierreSymbolIcon(name) : undefined;
  if (pierre !== undefined) {
    return (
      <Image
        image={pierre}
        resizeMode="contain"
        layout={pierreLayout(size, props.marginLeft)}
        style={tintedImageStyle(props.color, props.opacity)}
      />
    );
  }
  const customImage: ImageLoader | undefined = glyphIcons[name];
  if (customImage === undefined) {
    return (
      <NativeSymbolIcon
        name={name}
        size={size}
        color={toCssColor(props.color)}
        layout={layout}
        {...(alphaStyle === undefined ? {} : { style: alphaStyle })}
      />
    );
  }
  return (
    <Image
      image={customImage}
      resizeMode="contain"
      layout={layout}
      style={tintedImageStyle(props.color, props.opacity)}
    />
  );
}

export const Icon = memo(IconView);

/**
 * Draws the SF Symbols among `icons` ahead of the rows that show them, off the main thread: the
 * first draw of a symbol in a size and color takes milliseconds, which would land in a row's bind.
 */
export function preloadIcons(
  icons: ReadonlyArray<{
    readonly name: string;
    readonly size: number;
    readonly color: ColorValue;
  }>,
): void {
  if (Platform.OS !== "ios") return;
  const symbols = icons.flatMap((icon) => {
    if (icon.name.startsWith(FILE_ICON_PREFIX) || icon.name.startsWith(MARK_PREFIX)) return [];
    const name = ALIASES[icon.name] ?? icon.name;
    return glyphIcons[name] === undefined
      ? [{ name, size: icon.size, color: toCssColor(icon.color) }]
      : [];
  });
  if (symbols.length > 0) preloadSymbols(symbols);
}
