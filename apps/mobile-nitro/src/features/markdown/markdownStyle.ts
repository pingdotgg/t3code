import type { Theme } from "../../ui/theme.ts";

const BODY_SIZE = 16;
const BODY_LINE_HEIGHT = 23;
const SYSTEM = "System";
// FontUtils maps this to the system monospaced face.
const MONOSPACE = "ui-monospace";
const TRANSPARENT = "#00000000";

/**
 * The renderer's StyleConfig as flat keys, mirroring apps/mobile's `enrichedStyle()`. Every color
 * the renderer reads is set: the native side has no defaults of its own.
 */
export function markdownStyleJson(theme: Theme): string {
  const body = {
    FontSize: BODY_SIZE,
    FontFamily: SYSTEM,
    FontWeight: "",
    Color: theme.foreground,
    MarginTop: 0,
    MarginBottom: 8,
    LineHeight: BODY_LINE_HEIGHT,
  };
  const block = {
    MarginTop: 4,
    MarginBottom: 12,
    BorderRadius: 8,
    BorderWidth: 1,
    BorderColor: theme.border,
  };
  const heading = (level: number) => {
    const fontSize = BODY_SIZE * (1.6 - level * 0.1);
    return {
      ...body,
      FontWeight: "bold",
      FontSize: fontSize,
      LineHeight: fontSize * 1.35,
      MarginTop: 8,
    };
  };
  const groups: Record<string, Record<string, string | number | boolean>> = {
    paragraph: body,
    h1: heading(1),
    h2: heading(2),
    h3: heading(3),
    h4: heading(4),
    h5: heading(5),
    h6: heading(6),
    link: { FontFamily: "", Color: theme.primary, Underline: false },
    strong: { FontFamily: "", FontWeight: "bold", Color: theme.foreground },
    emphasis: { FontFamily: "", FontStyle: "italic" },
    strikethrough: { Color: theme.tertiary },
    underline: { Color: theme.foreground },
    code: {
      FontFamily: MONOSPACE,
      FontSize: BODY_SIZE * 0.9,
      Color: theme.secondary,
      BackgroundColor: TRANSPARENT,
      BorderColor: TRANSPARENT,
    },
    codeBlock: {
      ...body,
      ...block,
      FontFamily: MONOSPACE,
      FontSize: BODY_SIZE * 0.875,
      LineHeight: 21,
      Color: theme.foreground,
      BackgroundColor: theme.codeBackground,
      Padding: 12,
    },
    blockquote: {
      ...body,
      Color: theme.secondary,
      BackgroundColor: TRANSPARENT,
      BorderColor: theme.border,
      BorderWidth: 2,
      GapWidth: 12,
      BorderRadius: 0,
      Padding: 0,
    },
    listStyle: {
      ...body,
      BulletColor: theme.secondary,
      BulletSize: 6,
      MarkerMinWidth: 0,
      MarkerColor: theme.secondary,
      MarkerFontWeight: "500",
      GapWidth: 12,
      MarginLeft: 24,
      ItemSpacing: 0,
    },
    thematicBreak: { Color: theme.border, Height: 1, MarginTop: 8, MarginBottom: 8 },
    table: {
      ...body,
      ...block,
      FontSize: 15,
      LineHeight: 21,
      HeaderFontFamily: "",
      HeaderTextColor: theme.foreground,
      HeaderBackgroundColor: theme.groupedCard,
      RowEvenBackgroundColor: TRANSPARENT,
      RowOddBackgroundColor: TRANSPARENT,
      CellPaddingHorizontal: 10,
      CellPaddingVertical: 7,
      HorizontalOverflow: 0,
      Align: "",
    },
    taskList: {
      CheckedColor: theme.primary,
      BorderColor: theme.secondary,
      CheckboxSize: 14,
      CheckboxBorderRadius: 3,
      CheckmarkColor: theme.primaryForeground,
      CheckedTextColor: theme.foreground,
      CheckedStrikethrough: false,
    },
    // The box takes the image's own aspect ratio up to MaxHeight, like apps/mobile's message
    // images, instead of a fixed-height crop.
    image: {
      Height: 200,
      MaxHeight: 480,
      AspectRatio: 0,
      ResizeMode: "contain",
      BorderRadius: 8,
      MarginTop: 0,
      MarginBottom: 12,
    },
    inlineImage: { Size: 20 },
    spoiler: {
      Color: theme.secondary,
      ParticleDensity: 8,
      ParticleSpeed: 20,
      SolidBorderRadius: 4,
    },
    superscript: { FontScale: 0.75, BaselineOffsetScale: 0.35 },
    subscript: { FontScale: 0.75, BaselineOffsetScale: 0.2 },
    highlight: { Color: theme.foreground, BackgroundColor: "#fef08a" },
  };
  const flat: Record<string, string | number | boolean | Theme["syntax"]> = {
    codeBlockSyntaxColors: theme.syntax,
  };
  for (const [group, values] of Object.entries(groups)) {
    for (const [key, value] of Object.entries(values)) flat[`${group}${key}`] = value;
  }
  return JSON.stringify(flat);
}
