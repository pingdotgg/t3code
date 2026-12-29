import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { mentionedThreadRefs, relabelThreadMentions } from "@t3tools/client-runtime/user-message";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { threadLinkRefs } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { linkedThreadTitleAtom, peerLinkEnvironment } from "../../state/peerLinks.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import type { MarkdownStyleVariant } from "../markdown/markdownStyle.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  FALLBACK_THREAD_TITLE,
  liveThreadLinkMarkdown,
  messageChipColor,
  messageTextColor,
  THREAD_CHIP_ACCENT,
  threadLinkEntries,
  threadLinkKey,
  type ThreadLinkTitle,
} from "./threadLinkChips.logic.ts";

export { hasThreadLinks } from "@t3tools/shared/threadLinks";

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
  const refs = refKeys.map((refKey) => {
    const [refEnvironmentId, threadId] = decodeThreadKey(JSON.parse(refKey));
    return { refKey, environmentId: refEnvironmentId, threadId };
  });
  return Atom.make((get) => {
    const titles = new Map<string, ThreadLinkTitle>();
    for (const ref of refs) {
      const linkedTitle = get(linkedThreadTitleAtom(environmentId, ref));
      if (linkedTitle !== null) {
        titles.set(ref.refKey, linkedTitle);
        continue;
      }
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

const NO_TITLES_ATOM = Atom.make<ReadonlyMap<string, ThreadLinkTitle>>(new Map()).pipe(
  Atom.withLabel("nitro:thread-link-titles:none"),
);

/** A sent message's text with each thread mention named by its thread's current title. */
export function useLiveThreadMentions(
  text: string,
  records: ReadonlyArray<ComposerContextRecord> | undefined,
  environmentId: EnvironmentId,
): string {
  const refs = mentionedThreadRefs(records);
  const titles = useAtomValue(
    refs.length === 0
      ? NO_TITLES_ATOM
      : threadLinkTitlesAtom(JSON.stringify([environmentId, ...refs.map(threadLinkKey)])),
  );
  return relabelThreadMentions(text, records, (ref) => {
    const title = titles.get(threadLinkKey(ref));
    return typeof title === "string" ? title : undefined;
  });
}

/**
 * A message's markdown with its thread links as apps/mobile's chips: each written with its
 * thread's live title, plus their `linksJson` entries. It subscribes to those titles, so call it
 * only from a component mounted for text that `hasThreadLinks`.
 */
export function useThreadLinkChips(
  text: string,
  environmentId: EnvironmentId,
  variant?: MarkdownStyleVariant,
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
      color: messageChipColor(theme, THREAD_CHIP_ACCENT, messageTextColor(theme, variant)),
      fontFamily: medium === regular ? "" : medium,
    });
    return { text: live, linksJson: entries.length === 0 ? "" : JSON.stringify(entries) };
  }, [text, environmentId, titles, m, theme, variant, regular, medium]);
}
