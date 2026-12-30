import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";
import {
  flattenThemeColor,
  isDarkThemeColor,
  themeAccentWithContrast,
} from "@t3tools/shared/mobileTheme";
import { parseThreadLinkHref, type ParsedThreadLinks } from "@t3tools/shared/threadLinks";
import { relabelThreadLinks } from "@t3tools/shared/threadLinksCopy";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { Theme } from "../../ui/theme.ts";
import { type MarkdownLinkEntry, markdownLinkUrls } from "../markdown/markdownDocument.ts";
import type { MarkdownStyleVariant } from "../markdown/markdownStyle.ts";

/** apps/mobile's "thread" chip accent (lib/composerChipPresentation.ts). */
export const THREAD_CHIP_ACCENT = "#009c96";

/** apps/mobile draws the linked thread's project favicon, else this glyph; the module bundles the glyph only. */
export const THREAD_CHIP_ICON = "context-chip-icons/messages-square.png";

/** The color of a message's text where it is drawn: on the thread's canvas, or in a user bubble. */
export function messageTextColor(theme: Theme, variant?: MarkdownStyleVariant): string {
  const v = theme.variables;
  return variant === "userBubble"
    ? flattenThemeColor(v["--color-user-bubble-foreground"], v["--color-user-bubble"])
    : flattenThemeColor(v["--color-md-body"], v["--color-screen"]);
}

const chipColors = new WeakMap<Theme, Map<string, string>>();

/**
 * apps/mobile's contextChipAccent: `accent`, readable on every surface whose text is the shade of
 * `textColor`, the text the chip sits in. A bubble with light text on a light theme shares no
 * color with the canvas, so its chips are matched against the bubble alone.
 */
export function messageChipColor(theme: Theme, accent: string, textColor: string): string {
  let colors = chipColors.get(theme);
  if (colors === undefined) {
    colors = new Map();
    chipColors.set(theme, colors);
  }
  const darkText = isDarkThemeColor(textColor);
  const key = `${darkText ? 1 : 0}${accent}`;
  let color = colors.get(key);
  if (color === undefined) {
    const v = theme.variables;
    const surfaces = (
      [
        ["--color-user-bubble", "--color-user-bubble-foreground"],
        ["--color-thread-canvas", "--color-md-body"],
        ["--color-composer-surface", "--color-foreground"],
      ] as const
    )
      .map(([surface, text]) => {
        const backdrop = flattenThemeColor(v[surface], v["--color-screen"]);
        return { backdrop, dark: isDarkThemeColor(flattenThemeColor(v[text], backdrop)) };
      })
      .filter((entry) => entry.dark === darkText)
      .map((entry) => entry.backdrop);
    color = themeAccentWithContrast(accent, surfaces, 5);
    colors.set(key, color);
  }
  return color;
}

/**
 * What a linked thread is called: its title, the localized "Thread" while its title is unknown,
 * or the machine only the message's environment reaches it on.
 */
export type ThreadLinkTitle = string | { readonly fallback: true } | { readonly machine: string };

export const FALLBACK_THREAD_TITLE: ThreadLinkTitle = { fallback: true };

export const threadLinkKey = (ref: ScopedThreadRef) =>
  JSON.stringify([ref.environmentId, ref.threadId]);

/**
 * apps/mobile's useLiveThreadLinkLabels: every thread link written with its thread's current
 * title, and a link to a thread nobody can name as plain text.
 */
export function liveThreadLinkMarkdown(
  markdown: string | ParsedThreadLinks,
  environmentId: EnvironmentId,
  titles: ReadonlyMap<string, ThreadLinkTitle>,
  resolve: MessageResolver,
): string {
  return relabelThreadLinks(
    markdown,
    environmentId,
    (ref, label) => {
      const title = titles.get(threadLinkKey(ref));
      if (title === undefined || typeof title === "string") return title;
      // A thread only the message's environment can reach keeps its written name.
      if ("machine" in title) {
        return label?.trim() || resolve(msg`Thread on ${{ label: title.machine }}`);
      }
      return resolve(msg({ context: "fallback title of a linked thread" })`Thread`);
    },
    resolve,
  );
}

/**
 * The thread links of `markdown` as apps/mobile draws them: the chip glyph before the title, in
 * the thread accent, and wrapping like text (a pill is one unbreakable box, and titles are long).
 */
export function threadLinkEntries(
  markdown: string,
  look: { readonly color: string; readonly fontFamily: string },
): ReadonlyArray<MarkdownLinkEntry> {
  const entries: MarkdownLinkEntry[] = [];
  for (const url of markdownLinkUrls(markdown)) {
    if (parseThreadLinkHref(normalizeMarkdownLinkDestination(url)) === null) continue;
    entries.push({
      url,
      color: look.color,
      ...(look.fontFamily === "" ? {} : { fontFamily: look.fontFamily }),
      icon: THREAD_CHIP_ICON,
      iconTint: look.color,
    });
  }
  return entries;
}
