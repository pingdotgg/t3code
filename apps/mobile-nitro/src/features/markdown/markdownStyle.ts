import {
  isMonochromeSourceControlIcon,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { markdownLinkExclusionRanges } from "@t3tools/shared/composerContextReferences";
import { externalLinkLabel } from "@t3tools/shared/externalLinkLabel";
import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";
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
import { type MarkdownLinkEntry, markdownLinkPill, markdownLinkUrls } from "./markdownDocument.ts";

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
  "bitbucket-data-center",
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

const messageLinkColor = (theme: Theme, bubble: boolean, surface: string): string => {
  const color = flattenThemeColor(theme.variables["--color-md-link"], surface);
  return bubble ? themeColorWithContrast(color, surface) : color;
};

const messageSurface = (theme: Theme, bubble: boolean): string =>
  hex(theme, theme.variables[bubble ? "--color-user-bubble" : "--color-screen"]);

type SourceControlDefinition = (typeof sourceControlClients.definitions)[number];

/** The mark of a source control host, where the module bundles one. */
function hostLinkIcon(definition: SourceControlDefinition | undefined, linkColor: string) {
  if (!definition?.icon || !LINK_ICON_KINDS.has(definition.kind)) return null;
  return {
    icon: `link-icons/${definition.kind}.png`,
    ...(isMonochromeSourceControlIcon(definition.icon) ? { iconTint: linkColor } : {}),
  };
}

const LINK_DESTINATION = /\]:\s*<?(https?:\/\/[^\s>]+)/gi;
const BARE_LINK = /(?<!\](?:\(|:)\s*)<(https?:\/\/[^\s<>]+)>/gi;

/** The URLs that inline links and reference definitions give a text. Code only quotes them. */
function namedLinkUrls(prepared: string): ReadonlySet<string> {
  const named = Array.from(prepared.matchAll(LINK_DESTINATION));
  if (named.length === 0) return markdownLinkUrls(prepared);
  const links = markdownLinkExclusionRanges(prepared).filter(
    ({ start }) => prepared[start] === "[",
  );
  const definitions = named.filter(({ index }) =>
    links.some(({ start, end }) => start < index && index < end),
  );
  return new Set([...markdownLinkUrls(prepared), ...definitions.map(([, url]) => url!)]);
}

/**
 * A chat message's bare URLs of known services as pills of their short label: more entries of the
 * native view's `linksJson`. `prepared` has each bare URL written as `<url>` (preparedMarkdown). A
 * pill replaces every link to its URL, so a URL that any link gives its own text keeps it.
 */
export function shortLinksJson(prepared: string, linkColor: string): string {
  const bare = new Set(Array.from(prepared.matchAll(BARE_LINK), ([, url]) => url!));
  if (bare.size === 0) return "";
  const named = namedLinkUrls(prepared);
  const entries: MarkdownLinkEntry[] = [];
  for (const url of bare) {
    const short = named.has(url) ? null : externalLinkLabel(url);
    if (!short) continue;
    const icon = hostLinkIcon(sourceControlClients.findByPublicDomain(short.iconHost), linkColor);
    entries.push({
      url,
      color: linkColor,
      ...icon,
      pill: markdownLinkPill(icon ? short.label : short.namedLabel),
    });
  }
  return entries.length === 0 ? "" : JSON.stringify(entries);
}

/** The color links take in a message: on the thread's canvas, or in a user bubble. */
export function linkColor(theme: Theme, variant?: MarkdownStyleVariant): string {
  const bubble = variant === "userBubble";
  return messageLinkColor(theme, bubble, messageSurface(theme, bubble));
}

/** apps/mobile's source control host links: the host's mark before the link text. */
function hostLinkVariants(linkColor: string) {
  return sourceControlClients.definitions.flatMap((definition) => {
    const host = definition.publicHost;
    const icon = hostLinkIcon(definition, linkColor);
    if (host === null || icon === null) return [];
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [
      {
        pattern: `(?i)^https?://(?:[^/?#@]+\\.)?${escaped}(?::\\d+)?(?:[/?#]|$)`,
        color: linkColor,
        ...icon,
      },
    ];
  });
}

/** `userBubble` is apps/mobile's user message style: every text role in the bubble's foreground. */
export type MarkdownStyleVariant = "userBubble" | "forge";

// Keyed by theme, resolver, and typography key so mounting a row costs no serialization.
const styleJsons = new WeakMap<Theme, WeakMap<MessageResolver, Map<string, string>>>();

/**
 * The renderer's StyleConfig as flat keys, mirroring apps/mobile's `enrichedStyle()` for an
 * assistant message. Every color the renderer reads is set: the native side has no defaults.
 * Built once per (theme, resolver, typography), so mounting a row costs no serialization.
 */
export function markdownStyleJson(
  theme: Theme,
  resolve: MessageResolver,
  typography?: AppearanceTypography,
  variant?: MarkdownStyleVariant,
  windowsDrivePaths?: boolean,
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
  const cacheKey = `${variant ?? ""}:${typography?.key ?? "default"}:${windowsDrivePaths !== false}`;
  let json = byTypography.get(cacheKey);
  if (json === undefined) {
    if (byTypography.size >= 8) byTypography.clear();
    json = buildStyleJson(theme, resolve, typography, variant, windowsDrivePaths);
    byTypography.set(cacheKey, json);
  }
  return json;
}

function buildStyleJson(
  theme: Theme,
  resolve: MessageResolver,
  typography?: AppearanceTypography,
  variant?: MarkdownStyleVariant,
  windowsDrivePaths?: boolean,
): string {
  const sizes = resolveMarkdownFontSizes(
    typography?.appearance.baseFontSize ?? DEFAULT_BASE_FONT_SIZE,
    typography?.appearance.isCodeFontSizeCustom ? typography.appearance.codeFontSize : null,
  );
  const uiFamily = typography?.nativeUiFonts.regular ?? SYSTEM;
  const uiBoldFamily = typography?.nativeUiFonts.bold ?? "";
  const monoFamily = typography?.nativeMonoFont ?? MONOSPACE;
  const v = theme.variables;
  const bubble = variant === "userBubble";
  const surface = messageSurface(theme, bubble);
  const on = (color: string) => flattenThemeColor(color, surface);
  const bodyColor = on(v[bubble ? "--color-user-bubble-foreground" : "--color-md-body"]);
  const strongColor = bubble ? bodyColor : on(v["--color-md-strong"]);
  const linkColor = messageLinkColor(theme, bubble, surface);
  const dividerColor = bubble ? bodyColor : on(v["--color-md-hr"]);
  const codeBackground = on(v[bubble ? "--color-md-user-fence-bg" : "--color-md-code-bg"]);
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
  const block = {
    MarginTop: 4,
    MarginBottom: 12,
    BorderRadius: 8,
    BorderWidth: HAIRLINE,
    BorderColor: dividerColor,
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
    paragraph: body,
    h1: heading(1),
    h2: heading(2),
    h3: heading(3),
    h4: heading(4),
    h5: heading(5),
    h6: heading(6),
    link: { FontFamily: "", Color: linkColor, Underline: true },
    strong: { FontFamily: uiBoldFamily, FontWeight: "bold", Color: strongColor },
    emphasis: { FontFamily: "", FontStyle: "italic" },
    strikethrough: { Color: theme.tertiary },
    underline: { Color: bodyColor },
    code: {
      FontFamily: monoFamily,
      FontSize: sizes.inlineCode,
      Color: on(
        v[bubble ? "--color-user-bubble-foreground-muted" : "--color-foreground-secondary"],
      ),
      BackgroundColor: TRANSPARENT,
      BorderColor: TRANSPARENT,
    },
    codeBlock: {
      ...body,
      ...block,
      FontFamily: monoFamily,
      FontSize: sizes.codeBlock,
      LineHeight: sizes.codeBlockLineHeight,
      Color: on(v[bubble ? "--color-md-user-code-text" : "--color-md-code-text"]),
      BackgroundColor: codeBackground,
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
    inlineCodeLinkPattern:
      variant === "forge" ? undefined : inlineCodeFileLinkRegexFor(windowsDrivePaths).source,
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
