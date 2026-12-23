import {
  isMonochromeSourceControlIcon,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { INLINE_CODE_FILE_LINK_REGEX } from "@t3tools/shared/markdownLinks";
import {
  MOBILE_TABLE_LAYOUT,
  type MarkdownTableAlignment,
} from "@t3tools/shared/mobileSurfaceStyle";
import {
  flattenThemeColor,
  isDarkThemeColor,
  themeAccentWithContrast,
  themeColorWithContrast,
} from "@t3tools/shared/mobileTheme";

import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { DEFAULT_BASE_FONT_SIZE, resolveMarkdownFontSizes } from "../../state/preferences.logic.ts";
import type { AppearanceTypography } from "../../ui/fonts.ts";
import type { Theme } from "../../ui/theme.ts";

const SYSTEM = "System";
// FontUtils maps this to the system monospaced face.
const MONOSPACE = "ui-monospace";
const TRANSPARENT = "#00000000";
// StyleSheet.hairlineWidth on the 3x screens the app ships to.
const HAIRLINE = 1 / 3;
// apps/mobile's "mention" chip accent, the color file links take.
const FILE_LINK_ACCENT = "#0096af";
// Bundled with the T3Markdown module (scripts/vendor.sh copies apps/mobile's link icons).
const LINK_ICON_KINDS = new Set([
  "azure-devops",
  "bitbucket",
  "cursor-origin",
  "forgejo",
  "gitcafe",
  "github",
  "gitlab",
]);

/** Native link pills parse opaque hex only. */
function hex(theme: Theme, color: string): string {
  return flattenThemeColor(color, theme.variables["--color-screen"]);
}

/** T3Markdown's JSON style parser accepts #RRGGBB and #RRGGBBAA hex only. */
function hexWithAlpha(color: string, fallback: string): string {
  if (color.startsWith("#")) return color;
  const match = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/.exec(
    color.trim(),
  );
  if (!match) return fallback;
  const byte = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value)))
      .toString(16)
      .padStart(2, "0");
  return `#${byte(Number(match[1]))}${byte(Number(match[2]))}${byte(Number(match[3]))}${byte(Number(match[4]) * 255)}`;
}

/** apps/mobile's contextChipAccent for an assistant message's text color. */
function chipAccent(theme: Theme, accent: string): string {
  const v = theme.variables;
  const darkText = isDarkThemeColor(v["--color-md-body"]);
  const surfaces = (
    [
      ["--color-user-bubble", "--color-user-bubble-foreground"],
      ["--color-thread-canvas", "--color-md-body"],
      ["--color-composer-surface", "--color-foreground"],
    ] as const
  )
    .filter(([, text]) => isDarkThemeColor(v[text]) === darkText)
    .map(([surface]) => flattenThemeColor(v[surface], v["--color-screen"]));
  return themeAccentWithContrast(accent, surfaces, 5);
}

const fileLinkColors = new WeakMap<Theme, string>();

/** The color file link pills take in `theme`. */
export function fileLinkColor(theme: Theme): string {
  let color = fileLinkColors.get(theme);
  if (color === undefined) {
    color = chipAccent(theme, FILE_LINK_ACCENT);
    fileLinkColors.set(theme, color);
  }
  return color;
}

/** apps/mobile's source control host links: the host's mark before the link text. */
function hostLinkVariants(linkColor: string) {
  return sourceControlClients.definitions.flatMap((definition) => {
    const host = definition.publicHost;
    if (host === null || definition.icon === null || !LINK_ICON_KINDS.has(definition.kind)) {
      return [];
    }
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [
      {
        pattern: `(?i)^https?://(?:[^/?#@]+\\.)?${escaped}(?::\\d+)?(?:[/?#]|$)`,
        color: linkColor,
        icon: `link-icons/${definition.kind}.png`,
        ...(isMonochromeSourceControlIcon(definition.icon) ? { iconTint: linkColor } : {}),
      },
    ];
  });
}

/** `userBubble` is apps/mobile's user message style: every text role in the bubble's foreground. */
export type MarkdownStyleVariant = "userBubble";

// Keyed by theme, resolver, and typography key so mounting a row costs no serialization.
const styleJsons = new WeakMap<Theme, WeakMap<MessageResolver, Map<string, string>>>();

type MarkdownStyleOptions =
  | "plain"
  | "framed-table"
  | "framed-code"
  | {
      readonly mode: "table-cell";
      readonly isHeader: boolean;
      readonly alignment?: MarkdownTableAlignment;
    };

function styleOptionsKey(options: MarkdownStyleOptions): string {
  if (typeof options === "string") return options;
  return `table-cell:${options.isHeader ? "h" : "b"}:${options.alignment ?? "left"}`;
}

/**
 * The renderer's StyleConfig as flat keys, mirroring apps/mobile's `enrichedStyle()` for an
 * assistant message. Every color the renderer reads is set: the native side has no defaults.
 * Built once per (theme, resolver, typography), so mounting a row costs no serialization.
 */
export function markdownStyleJson(
  theme: Theme,
  resolve: MessageResolver,
  typography?: AppearanceTypography,
  options: MarkdownStyleOptions = "plain",
  variant?: MarkdownStyleVariant,
): string {
  let byResolver = styleJsons.get(theme);
  if (byResolver === undefined) {
    byResolver = new WeakMap();
    styleJsons.set(theme, byResolver);
  }
  let byTypography = byResolver.get(resolve);
  if (byTypography === undefined) {
    byTypography = new Map();
    byResolver.set(resolve, byTypography);
  }
  const cacheKey = `${variant ?? ""}:${typography?.key ?? "default"}:${styleOptionsKey(options)}`;
  let json = byTypography.get(cacheKey);
  if (json === undefined) {
    if (byTypography.size >= 32) byTypography.clear();
    json = buildStyleJson(theme, resolve, typography, options, variant);
    byTypography.set(cacheKey, json);
  }
  return json;
}

function buildStyleJson(
  theme: Theme,
  resolve: MessageResolver,
  typography?: AppearanceTypography,
  options: MarkdownStyleOptions = "plain",
  variant?: MarkdownStyleVariant,
): string {
  const mode = typeof options === "string" ? options : options.mode;
  const framedTable = mode === "framed-table";
  const framedCode = mode === "framed-code";
  const tableCell = typeof options === "object" ? options : null;
  const sizes = resolveMarkdownFontSizes(
    typography?.appearance.baseFontSize ?? DEFAULT_BASE_FONT_SIZE,
    typography?.appearance.isCodeFontSizeCustom ? typography.appearance.codeFontSize : null,
  );
  const tableFontSize = Math.max(12, Math.round(sizes.body * 0.93));
  const tableLineHeight = Math.round(sizes.bodyLineHeight * 0.93);
  const uiFamily = typography?.nativeUiFonts.regular ?? SYSTEM;
  const uiMediumFamily = typography?.nativeUiFonts.medium ?? uiFamily;
  const uiBoldFamily = typography?.nativeUiFonts.bold ?? "";
  const monoFamily = typography?.nativeMonoFont ?? MONOSPACE;
  const v = theme.variables;
  const bubble = variant === "userBubble";
  const surface = hex(theme, v[bubble ? "--color-user-bubble" : "--color-screen"]);
  const on = (color: string) => flattenThemeColor(color, surface);
  const bodyColor = on(v[bubble ? "--color-user-bubble-foreground" : "--color-md-body"]);
  const strongColor = bubble ? bodyColor : on(v["--color-md-strong"]);
  const linkColor = bubble
    ? themeColorWithContrast(on(v["--color-md-link"]), surface)
    : on(v["--color-md-link"]);
  const dividerColor = bubble ? bodyColor : on(v["--color-md-hr"]);
  const codeBlockSurface = theme.surfaceTokens.codeBlockSurface;
  const codeBackground = bubble
    ? on(v["--color-md-user-fence-bg"])
    : hex(theme, codeBlockSurface.backgroundColor);
  // Zero-alpha dark/light RGB preserves ENRMColorIsDark() polarity for iOS scroll indicator contrast.
  const framedCodeBackground = theme.appearance === "dark" ? "#00000000" : "#ffffff00";
  const codeBorderColor =
    codeBlockSurface.borderColor === "transparent"
      ? dividerColor
      : hex(theme, codeBlockSurface.borderColor);
  const table = theme.surfaceTokens.table;
  const mutedColor = bodyColor;
  const body = {
    // The bubble's plain text is 16/22 at every base size, so its markdown matches it.
    FontSize: bubble ? 16 : sizes.body,
    FontFamily: uiFamily,
    FontWeight: "",
    Color: bodyColor,
    MarginTop: 0,
    MarginBottom: 8,
    LineHeight: bubble ? 22 : sizes.bodyLineHeight,
  };
  const paragraph =
    tableCell === null
      ? body
      : {
          FontSize: tableFontSize,
          FontFamily: tableCell.isHeader
            ? table.headerBold
              ? uiBoldFamily || uiFamily
              : uiMediumFamily
            : uiFamily,
          FontWeight: tableCell.isHeader ? (table.headerBold ? "600" : "500") : "",
          Color: tableCell.isHeader && table.headerBold ? strongColor : bodyColor,
          MarginTop: 0,
          MarginBottom: 0,
          LineHeight: tableLineHeight,
          // NSTextAlignment: Left = 0, Center = 1, Right = 2.
          TextAlign: tableCell.alignment === "center" ? 1 : tableCell.alignment === "right" ? 2 : 0,
        };
  const block = {
    MarginTop: 4,
    MarginBottom: 12,
    BorderRadius: 10,
    BorderWidth: codeBlockSurface.borderColor === "transparent" ? 0 : HAIRLINE,
    BorderColor: codeBorderColor,
  };
  const heading = (level: number) => {
    const fontSize = sizes.headingSizes[level - 1]!;
    return {
      ...body,
      FontFamily: uiBoldFamily || uiFamily,
      Color: strongColor,
      FontWeight: "bold",
      FontSize: fontSize,
      LineHeight: fontSize * 1.35,
      MarginTop: 8,
    };
  };
  const groups: Record<string, Record<string, string | number | boolean>> = {
    paragraph,
    h1: heading(1),
    h2: heading(2),
    h3: heading(3),
    h4: heading(4),
    h5: heading(5),
    h6: heading(6),
    link: { FontFamily: "", Color: linkColor, Underline: false },
    strong: { FontFamily: uiBoldFamily, FontWeight: "bold", Color: strongColor },
    emphasis: { FontFamily: "", FontStyle: "italic" },
    strikethrough: { Color: theme.tertiary },
    underline: { Color: bodyColor },
    code: {
      FontFamily: monoFamily,
      FontSize: tableCell === null ? sizes.inlineCode : Math.min(sizes.inlineCode, tableFontSize),
      Color: on(
        v[bubble ? "--color-user-bubble-foreground-muted" : "--color-foreground-secondary"],
      ),
      BackgroundColor: TRANSPARENT,
      BorderColor: TRANSPARENT,
    },
    codeBlock: {
      ...body,
      ...block,
      MarginTop: framedCode ? 0 : block.MarginTop,
      MarginBottom: framedCode ? 0 : block.MarginBottom,
      BorderRadius: framedCode ? 0 : block.BorderRadius,
      BorderWidth: framedCode ? 0 : block.BorderWidth,
      BorderColor: framedCode ? TRANSPARENT : block.BorderColor,
      FontFamily: monoFamily,
      FontSize: sizes.codeBlock,
      LineHeight: sizes.codeBlockLineHeight,
      Color: on(v[bubble ? "--color-md-user-code-text" : "--color-md-code-text"]),
      BackgroundColor: framedCode ? framedCodeBackground : codeBackground,
      Padding: 12,
    },
    blockquote: {
      ...body,
      Color: mutedColor,
      BackgroundColor: TRANSPARENT,
      BorderColor: bubble ? bodyColor : on(v["--color-md-blockquote-border"]),
      BorderWidth: 2,
      GapWidth: 12,
      BorderRadius: 0,
      Padding: 0,
    },
    listStyle: {
      ...body,
      BulletColor: mutedColor,
      BulletSize: 6,
      MarkerMinWidth: 0,
      MarkerColor: mutedColor,
      MarkerFontWeight: "500",
      GapWidth: 12,
      MarginLeft: 24,
      ItemSpacing: 0,
    },
    thematicBreak: { Color: dividerColor, Height: 1, MarginTop: 8, MarginBottom: 8 },
    table: {
      ...body,
      ...block,
      MarginTop: framedTable ? 0 : block.MarginTop,
      MarginBottom: framedTable ? 0 : block.MarginBottom,
      FontSize: tableFontSize,
      LineHeight: tableLineHeight,
      BorderWidth: HAIRLINE,
      BorderColor: table.hairline,
      BorderRadius: framedTable ? 0 : MOBILE_TABLE_LAYOUT.borderRadius,
      HeaderFontFamily: table.headerBold ? uiBoldFamily : uiMediumFamily,
      HeaderTextColor: table.headerBold ? strongColor : bodyColor,
      HeaderBackgroundColor: framedTable
        ? hexWithAlpha(table.headerOverlay, table.headerFill)
        : table.headerFill,
      RowEvenBackgroundColor: framedTable ? TRANSPARENT : table.fill,
      RowOddBackgroundColor: framedTable ? TRANSPARENT : table.fill,
      CellPaddingHorizontal: MOBILE_TABLE_LAYOUT.cellPaddingHorizontal,
      CellPaddingVertical: MOBILE_TABLE_LAYOUT.cellPaddingVertical,
      HorizontalOverflow: 0,
      Align: "",
    },
    taskList: {
      CheckedColor: linkColor,
      BorderColor: mutedColor,
      CheckboxSize: 14,
      CheckboxBorderRadius: 3,
      CheckmarkColor: theme.primaryForeground,
      CheckedTextColor: bodyColor,
      CheckedStrikethrough: false,
    },
    // Images the timeline does not draw itself (inside lists and quotes): the box takes the
    // image's own aspect ratio up to MaxHeight, like apps/mobile's message images.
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
    video: {
      MarginTop: 4,
      MarginBottom: 12,
      BorderRadius: 10,
      AspectRatio: 16 / 9,
      BackgroundColor: codeBackground,
    },
    math: {
      FontSize: Math.round(sizes.body * 1.15),
      Color: bodyColor,
      BackgroundColor: codeBackground,
      Padding: 12,
      MarginTop: 4,
      MarginBottom: 12,
      TextAlign: "center",
    },
    inlineMath: { Color: bodyColor },
    spoiler: {
      Color: theme.secondary,
      ParticleDensity: 8,
      ParticleSpeed: 20,
      SolidBorderRadius: 4,
    },
    superscript: { FontScale: 0.75, BaselineOffsetScale: 0.35 },
    subscript: { FontScale: 0.75, BaselineOffsetScale: 0.2 },
    highlight: { Color: bodyColor, BackgroundColor: "#fef08a" },
  };
  const flat: Record<string, unknown> = {
    codeBlockSyntaxColors: theme.syntax,
    linkVariants: hostLinkVariants(linkColor),
    inlineCodeLinkPattern: INLINE_CODE_FILE_LINK_REGEX.source,
    labels: {
      openLink: resolve(msg("Open link")),
      copyLink: resolve(msg("Copy link")),
      shareLink: resolve(msg("Share link")),
      copy: resolve(msg({ context: "verb" })`Copy`),
      copied: resolve(msg("Copied")),
      copyAsMarkdown: resolve(msg("Copy as Markdown")),
      copyImageUrl: resolve(msg("Copy Image URL")),
      copyImageUrls: resolve(msg("Copy Image URLs")),
    },
  };
  for (const [group, values] of Object.entries(groups)) {
    for (const [key, value] of Object.entries(values)) flat[`${group}${key}`] = value;
  }
  return JSON.stringify(flat);
}
