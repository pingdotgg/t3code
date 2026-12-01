import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import { SymbolIconView } from "app-t3uikit";
import { memo } from "react";
import {
  type ColorValue,
  Image,
  MaskedView,
  registerView,
  type SharedViewProps,
  View,
  viewPropsSetters,
} from "react-nitro-renderer";
import { type ImageLoader, ImageFactory } from "react-nitro-renderer/hybrids";

import { sourceControlMarks } from "../features/settings/sourceControlIcons/index.ts";
import { fileIcons, glyphIcons } from "./icons/index.ts";

interface NativeSymbolIconProps extends SharedViewProps {
  name?: string;
  size?: number;
  color?: string;
}

declare module "react-nitro-renderer" {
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

type SymbolImage = ReturnType<typeof ImageFactory.loadFromSymbol>;

const symbols = new Map<string, SymbolImage>();
const layoutByKey = new Map<
  string,
  { readonly width: number; readonly height: number; readonly marginLeft?: number }
>();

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

function toCssColor(color: ColorValue): string {
  if (typeof color === "string") return color;
  return `#${(color >>> 0).toString(16).padStart(8, "0")}`;
}

// Names reach here from shared data too (activity kinds, provider glyphs), and some are app glyph
// names rather than SF Symbols. A miss throws inside render and would take the whole app down.
const FALLBACK_SYMBOL = "circle.dashed";
const ALIASES: Record<string, string> = {
  "pull-request": "arrow.triangle.pull",
};
const FILE_ICON_PREFIX = "filetype.";
const MARK_PREFIX = "sourcecontrol.";

function symbol(name: string): SymbolImage | undefined {
  let image = symbols.get(name);
  if (image === undefined) {
    try {
      image = ImageFactory.loadFromSymbol(name);
    } catch {
      console.warn(`Icon: no SF Symbol named "${name}"`);
      image = name === FALLBACK_SYMBOL ? undefined : symbol(FALLBACK_SYMBOL);
    }
    if (image !== undefined) symbols.set(name, image);
  }
  return image;
}

/** The `Icon` name of the Pierre file icon apps/mobile shows for `path` in trees and file links. */
export function fileIconName(path: string): string {
  return FILE_ICON_PREFIX + resolveMarkdownFileIcon(path);
}

/**
 * An SF Symbol or app glyph in any color. SF Symbols render through a single hardware-tinted
 * native UIImageView (no offscreen CALayer.mask pass); tinted custom glyphs keep MaskedView.
 */
function IconView(props: {
  /** An SF Symbol name, an app glyph name, a `fileIconName` or a `sourcecontrol.` mark. */
  readonly name: string;
  readonly size?: number;
  readonly marginLeft?: number;
  readonly color: ColorValue;
}) {
  const size = props.size ?? 18;
  const layout = iconLayout(size, props.marginLeft);
  if (props.name.startsWith(FILE_ICON_PREFIX)) {
    const file = fileIcons[props.name.slice(FILE_ICON_PREFIX.length)] ?? fileIcons.default!;
    return <Image image={file} resizeMode="contain" layout={layout} />;
  }
  const mark = props.name.startsWith(MARK_PREFIX)
    ? sourceControlMarks[props.name.slice(MARK_PREFIX.length)]
    : undefined;
  if (mark !== undefined && !mark.tinted) {
    return <Image image={mark.image} resizeMode="contain" layout={layout} />;
  }
  const name = ALIASES[props.name] ?? props.name;
  const customImage: ImageLoader | SymbolImage | undefined = mark?.image ?? glyphIcons[name];
  if (customImage === undefined) {
    return (
      <NativeSymbolIcon name={name} size={size} color={toCssColor(props.color)} layout={layout} />
    );
  }
  const image = customImage ?? symbol(name);
  if (image === undefined) return <View layout={layout} />;
  return (
    <MaskedView
      layout={layout}
      maskElement={<Image image={image} resizeMode="contain" layout={layout} />}
    >
      <View layout={layout} style={{ background: props.color }} />
    </MaskedView>
  );
}

export const Icon = memo(IconView);
