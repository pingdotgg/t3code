import type { pingSidebarRows } from "@t3tools/client-runtime/state/team-relay-messaging";
import { useEffect } from "react";
import { create } from "zustand";

import type { PingShortcut } from "./pingViews";
import { flattenSplitPanes, paneCurrentTarget, type SplitColumn } from "~/splitViewStore";

interface PingSidebarStore {
  /** By `pingScope`: sections showing their inactive conversations, until the app restarts. */
  readonly revealed: Readonly<Record<string, ReadonlySet<string>>>;
  readonly toggleRevealed: (scope: string, section: string) => void;
  /** Asks the conversation list for one of its shortcuts, wherever that list is or will be. */
  readonly requestedView: PingShortcut | null;
  readonly requestView: (view: PingShortcut | null) => void;
}

const NONE: ReadonlySet<string> = new Set();

export const usePingSidebarStore = create<PingSidebarStore>((set) => ({
  revealed: {},
  toggleRevealed: (scope, section) =>
    set(({ revealed }) => {
      const next = new Set(revealed[scope]);
      if (!next.delete(section)) next.add(section);
      return { revealed: { ...revealed, [scope]: next } };
    }),
  requestedView: null,
  requestView: (requestedView) => set({ requestedView }),
}));

export const revealedSections = ({ revealed }: Pick<PingSidebarStore, "revealed">, scope: string) =>
  revealed[scope] ?? NONE;

type DrawnSections = ReadonlyArray<{
  readonly rows: ReadonlyArray<ReturnType<typeof pingSidebarRows>[number]>;
}>;

/** What the conversation list on screen draws, by `pingScope`. Only key presses read it. */
const drawn = new Map<string, DrawnSections>();

/** Undefined while no list is on screen. */
export const drawnPingSections = (scope: string) => drawn.get(scope);

export function useDrawnPingSections(scope: string, sections: DrawnSections) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the keys that walk this list belong to the conversation pane, elsewhere in the tree
  useEffect(() => {
    drawn.set(scope, sections);
    return () => {
      if (drawn.get(scope) === sections) drawn.delete(scope);
    };
  }, [scope, sections]);
}

/** Conversation keys on screen in any split pane; hiding one of those would look like losing it. */
export const openConversationKeys = (columns: ReadonlyArray<SplitColumn>): ReadonlySet<string> =>
  new Set(
    flattenSplitPanes(columns).flatMap((pane) => {
      const target = paneCurrentTarget(pane);
      return target?.kind === "messaging-chat" && target.conversationKey
        ? [target.conversationKey]
        : [];
    }),
  );
