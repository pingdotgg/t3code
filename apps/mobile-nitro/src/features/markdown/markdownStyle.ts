import {
  isMonochromeSourceControlIcon,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { INLINE_CODE_FILE_LINK_REGEX } from "@t3tools/shared/markdownLinks";
import {
  flattenThemeColor,
  isDarkThemeColor,
  themeAccentWithContrast,
} from "@t3tools/shared/mobileTheme";

import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { Theme } from "../../ui/theme.ts";

// apps/mobile's resolveNativeMarkdownTypography at the default text size.
const BODY_SIZE = 16;
const BODY_LINE_HEIGHT = 23;
const HEADING_SIZES = [21, 19, 17, 15, 15, 15];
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

// Keyed by resolver too: the native menu labels follow the UI language.
const styleJsons = new WeakMap<Theme, WeakMap<MessageResolver, string>>();

/**
 * The renderer's StyleConfig as flat keys, mirroring apps/mobile's `enrichedStyle()` for an
 * assistant message. Every color the renderer reads is set: the native side has no defaults.
 * Built once per theme, so mounting a row costs no serialization.
 */
export function markdownStyleJson(theme: Theme, resolve: MessageResolver): string {
  let byResolver = styleJsons.get(theme);
  if (byResolver === undefined) {
    byResolver = new WeakMap();
    styleJsons.set(theme, byResolver);
  }
  let json = byResolver.get(resolve);
  if (json === undefined) {
    json = buildStyleJson(theme, resolve);
    byResolver.set(resolve, json);
  }
  return json;
}

function buildStyleJson(theme: Theme, resolve: MessageResolver): string {
  const v = theme.variables;
  const bodyColor = hex(theme, v["--color-md-body"]);
  const strongColor = hex(theme, v["--color-md-strong"]);
  const linkColor = hex(theme, v["--color-md-link"]);
  const dividerColor = hex(theme, v["--color-md-hr"]);
  const codeBackground = hex(theme, v["--color-md-code-bg"]);
  const mutedColor = bodyColor;
  const body = {
    FontSize: BODY_SIZE,
    FontFamily: SYSTEM,
    FontWeight: "",
    Color: bodyColor,
    MarginTop: 0,
    MarginBottom: 8,
    LineHeight: BODY_LINE_HEIGHT,
  };
  const block = {
    MarginTop: 4,
    MarginBottom: 12,
    BorderRadius: 8,
    BorderWidth: HAIRLINE,
    BorderColor: dividerColor,
  };
  const heading = (level: number) => {
    const fontSize = HEADING_SIZES[level - 1]!;
    return {
      ...body,
      Color: strongColor,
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
    link: { FontFamily: "", Color: linkColor, Underline: false },
    strong: { FontFamily: "", FontWeight: "bold", Color: strongColor },
    emphasis: { FontFamily: "", FontStyle: "italic" },
    strikethrough: { Color: theme.tertiary },
    underline: { Color: bodyColor },
    code: {
      FontFamily: MONOSPACE,
      FontSize: BODY_SIZE * 0.9,
      Color: hex(theme, v["--color-foreground-secondary"]),
      BackgroundColor: TRANSPARENT,
      BorderColor: TRANSPARENT,
    },
    codeBlock: {
      ...body,
      ...block,
      FontFamily: MONOSPACE,
      FontSize: BODY_SIZE * 0.9,
      Color: hex(theme, v["--color-md-code-text"]),
      BackgroundColor: codeBackground,
      Padding: 12,
    },
    blockquote: {
      ...body,
      Color: mutedColor,
      BackgroundColor: TRANSPARENT,
      BorderColor: hex(theme, v["--color-md-blockquote-border"]),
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
      HeaderFontFamily: "",
      HeaderTextColor: strongColor,
      HeaderBackgroundColor: codeBackground,
      RowEvenBackgroundColor: TRANSPARENT,
      RowOddBackgroundColor: TRANSPARENT,
      CellPaddingHorizontal: 10,
      CellPaddingVertical: 7,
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
      FontSize: BODY_SIZE * 1.15,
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
