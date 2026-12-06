import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  flattenThemeColor,
  isDarkThemeColor,
  themeAccentWithContrast,
} from "@t3tools/shared/mobileTheme";
import { threadLinkRefs } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  FALLBACK_THREAD_TITLE,
  liveThreadLinkMarkdown,
  THREAD_CHIP_ACCENT,
  threadLinkEntries,
  threadLinkKey,
  type ThreadLinkTitle,
} from "./threadLinkChips.logic.ts";

export { hasThreadLinks } from "@t3tools/shared/threadLinkHref";

const chipColors = new WeakMap<Theme, Map<string, string>>();

/** apps/mobile's contextChipAccent for an assistant message: `accent`, readable on its surface. */
export function messageChipColor(theme: Theme, accent: string): string {
  let colors = chipColors.get(theme);
  if (colors === undefined) {
    colors = new Map();
    chipColors.set(theme, colors);
  }
  let color = colors.get(accent);
  if (color === undefined) {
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
    color = themeAccentWithContrast(accent, surfaces, 5);
    colors.set(accent, color);
  }
  return color;
}

const decodeThreadKey = Schema.decodeUnknownSync(Schema.Tuple([EnvironmentId, ThreadId]));
const decodeTitlesKey = Schema.decodeUnknownSync(Schema.Array(Schema.String));

// A thread this app has not listed (omitted, archived) needs only a metadata lookup.
const threadTitleAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = decodeThreadKey(JSON.parse(key));
  return Atom.make((get): ThreadLinkTitle | null => {
    const shell = get(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
    if (shell !== null) return shell.title;
    const titles = get(
      orchestrationEnvironment.threadLinkMetadata({
        environmentId,
        input: { threadIds: [threadId] },
      }),
    );
    return AsyncResult.isSuccess(titles)
      ? (titles.value[threadId]?.title ?? (titles.waiting ? FALLBACK_THREAD_TITLE : null))
      : FALLBACK_THREAD_TITLE;
  }).pipe(Atom.withLabel(`nitro:thread-link-title:${key}`));
});

/** The titles of one message's linked threads; its key is the message's environment, then theirs. */
const threadLinkTitlesAtom = Atom.family((key: string) => {
  const [environment = "", ...refKeys] = decodeTitlesKey(JSON.parse(key));
  const environmentId = EnvironmentId.make(environment);
  const refs = refKeys.map((refKey) => ({
    refKey,
    environmentId: decodeThreadKey(JSON.parse(refKey))[0],
  }));
  return Atom.make((get) => {
    const titles = new Map<string, ThreadLinkTitle>();
    for (const ref of refs) {
      const title = get(threadTitleAtom(ref.refKey));
      if (typeof title !== "string" && ref.environmentId !== environmentId) {
        // Read only for a thread on another machine that has no title here: the machines the
        // message's environment links to, whose threads it can still open.
        const machine = offersLinkedEnvironments(
          get(serverEnvironment.configValueAtom(environmentId)),
        )
          ? AsyncResult.getOrElse(
              get(peerLinkEnvironment.names({ environmentId, input: {} })),
              () => null,
            )?.links.find((link) => link.environmentId === ref.environmentId)?.label
          : undefined;
        if (machine !== undefined) {
          titles.set(ref.refKey, { machine });
          continue;
        }
      }
      if (title !== null) titles.set(ref.refKey, title);
    }
    return titles;
  }).pipe(Atom.withLabel(`nitro:thread-link-titles:${key}`));
});

/**
 * A message's markdown with its thread links as apps/mobile's chips: each written with its
 * thread's live title, plus their `linksJson` entries. It subscribes to those titles, so call it
 * only from a component mounted for text that `hasThreadLinks`.
 */
export function useThreadLinkChips(
  text: string,
  environmentId: EnvironmentId,
): { readonly text: string; readonly linksJson: string } {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const m = useMessages();
  const key = useMemo(
    () =>
      JSON.stringify([environmentId, ...threadLinkRefs(text, environmentId).map(threadLinkKey)]),
    [text, environmentId],
  );
  const titles = useAtomValue(threadLinkTitlesAtom(key));
  const { regular, medium } = typography.nativeUiFonts;
  return useMemo(() => {
    const live = liveThreadLinkMarkdown(text, environmentId, titles, m);
    const entries = threadLinkEntries(live, {
      color: messageChipColor(theme, THREAD_CHIP_ACCENT),
      fontFamily: medium === regular ? "" : medium,
    });
    return { text: live, linksJson: entries.length === 0 ? "" : JSON.stringify(entries) };
  }, [text, environmentId, titles, m, theme, regular, medium]);
}
