import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinkHref";
import { relabelThreadLinks } from "@t3tools/shared/threadLinksCopy";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { type MarkdownLinkEntry, markdownLinkUrls } from "../markdown/markdownDocument.ts";

/** apps/mobile's "thread" chip accent (lib/composerChipPresentation.ts). */
export const THREAD_CHIP_ACCENT = "#009c96";

/** apps/mobile draws the linked thread's project favicon, else this glyph; the module bundles the glyph only. */
export const THREAD_CHIP_ICON = "context-chip-icons/messages-square.png";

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
  markdown: string,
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
