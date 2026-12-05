import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { type RefObject, useEffect, useRef, useState } from "react";

import { useQuietThreadShell } from "~/state/entities";
import { botReplied } from "../Sidebar.forkBots.logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

/** Where the reply sits once it scrolls into view: below the top fade, like a minimap jump. */
const REPLY_VIEW_OFFSET = 48;

/**
 * Fork: opening a bot thread whose reply the user has not seen yet scrolls to that reply, not
 * the bottom, which may hold later runs other bots started. The target is read once, as the
 * thread opens, before the visit that clears it.
 */
export function useForkBotReplyReveal(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly ready: boolean;
}) {
  const shell = useQuietThreadShell(input.threadRef);
  const key = input.threadRef === null ? null : scopedThreadKey(input.threadRef);
  const [target, setTarget] = useState<{
    readonly key: string | null;
    readonly messageId: string | null;
    readonly decided: boolean;
  }>({ key: null, messageId: null, decided: false });
  let current = target;
  if (target.key !== key || (!target.decided && shell !== null)) {
    current = {
      key,
      messageId: shell !== null && botReplied(shell) ? (shell.botReply?.messageId ?? null) : null,
      decided: shell !== null,
    };
    setTarget(current);
  }
  const revealed = useRef<string | null>(null);
  const { messageId } = current;
  const index =
    messageId === null
      ? -1
      : input.rows.findIndex((row) => row.kind === "message" && row.message.id === messageId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the external virtual list once its rows include the reply
  useEffect(() => {
    if (!input.ready || index < 0 || messageId === null) return;
    const once = `${key}\n${messageId}`;
    if (revealed.current === once) return;
    revealed.current = once;
    void input.listRef.current?.scrollToIndex({
      index,
      animated: false,
      viewOffset: REPLY_VIEW_OFFSET,
    });
  }, [input.ready, index, messageId, key, input.listRef]);
}
