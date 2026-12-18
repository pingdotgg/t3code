import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveSideChatsAttention,
  resolveSideChatStatus,
  sideChatStatusLabel,
  type SideChatAttention,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";
import type { ColorValue } from "react-native";

import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import type { MessageResolver } from "../../i18n/messages";

const SIDE_CHATS_CONTROL_ID = "thread-side-chats";
const SIDE_CHATS_LABEL = msg("Side chats");

export type SideChatControlItem = Pick<EnvironmentThreadShell, "id" | "environmentId" | "title"> &
  ThreadListStatusInput;

export interface SideChatsControlColors {
  readonly "--color-warning-foreground": ColorValue;
  readonly "--color-primary-text": ColorValue;
}

export type SideChatsControl =
  | { readonly kind: "action"; readonly action: AppBarAction }
  | { readonly kind: "menu"; readonly menu: AppBarMenu };

export interface BuildSideChatsControlInput {
  readonly hasLiveThread?: boolean;
  readonly sideChats: ReadonlyArray<SideChatControlItem>;
  readonly colors: SideChatsControlColors;
  readonly getLiveSideChats?: () => ReadonlyArray<
    Pick<SideChatControlItem, "environmentId" | "id">
  >;
  readonly onOpenSideChat: (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => void;
  readonly resolve?: MessageResolver;
}

function attentionTintColor(
  attention: SideChatAttention | null,
  colors: SideChatsControlColors,
): ColorValue | undefined {
  switch (attention) {
    case "approval":
      return colors["--color-warning-foreground"];
    case "input":
      return colors["--color-primary-text"];
    case null:
      return undefined;
  }
}

export function buildSideChatsControl(input: BuildSideChatsControlInput): SideChatsControl | null {
  if (input.hasLiveThread === false || input.sideChats.length === 0) return null;

  const resolve = input.resolve ?? mSource;
  const sideChatsLabel = resolve(SIDE_CHATS_LABEL);
  const attention = resolveSideChatsAttention(input.sideChats);
  const tintColor = attentionTintColor(attention, input.colors);
  const attentionLabel = attention === null ? null : sideChatStatusLabel(attention, resolve);
  const accessibilityLabel = [sideChatsLabel, String(input.sideChats.length), attentionLabel]
    .filter((part): part is string => part !== null)
    .join(", ");

  const openIfLive = (candidate: Pick<SideChatControlItem, "environmentId" | "id">) => {
    const live = input.getLiveSideChats?.() ?? input.sideChats;
    const stillExists = live.some(
      (entry) => entry.environmentId === candidate.environmentId && entry.id === candidate.id,
    );
    if (!stillExists) return;
    input.onOpenSideChat({
      environmentId: candidate.environmentId,
      threadId: candidate.id,
    });
  };

  if (input.sideChats.length === 1) {
    const only = input.sideChats[0]!;
    const statusSubtitle = sideChatStatusLabel(resolveSideChatStatus(only), resolve);
    return {
      kind: "action",
      action: {
        id: SIDE_CHATS_CONTROL_ID,
        title: sideChatsLabel,
        accessibilityLabel,
        icon: "bubble.left.and.bubble.right",
        separateBackground: true,
        pinOutsideDuoMore: true,
        ...(statusSubtitle === null ? {} : { subtitle: statusSubtitle }),
        ...(tintColor === undefined ? {} : { tintColor }),
        onPress: () => openIfLive(only),
      },
    };
  }

  return {
    kind: "menu",
    menu: {
      title: sideChatsLabel,
      accessibilityLabel,
      icon: "bubble.left.and.bubble.right",
      separateBackground: true,
      pinOutsideDuoMore: true,
      ...(tintColor === undefined ? {} : { tintColor }),
      items: input.sideChats.map((sideChat) => {
        const itemSubtitle = sideChatStatusLabel(resolveSideChatStatus(sideChat), resolve);
        return {
          id: sideChat.id,
          title: sideChat.title,
          icon: "bubble.left",
          ...(itemSubtitle === null ? {} : { subtitle: itemSubtitle }),
          onPress: () => openIfLive(sideChat),
        };
      }),
    },
  };
}

export interface ExpandedSideChatsRowStore {
  readonly isExpanded: (threadKey: string | null) => boolean;
  readonly setExpanded: (threadKey: string | null, expanded: boolean) => void;
  readonly toggleExpanded: (threadKey: string | null) => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createExpandedSideChatsRowStore(maxEntries = 100): ExpandedSideChatsRowStore {
  const expandedKeys = new Set<string>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setExpanded = (threadKey: string | null, expanded: boolean) => {
    if (threadKey === null) return;
    if (expanded) {
      if (expandedKeys.has(threadKey)) return;
      expandedKeys.add(threadKey);
      if (expandedKeys.size > maxEntries) {
        const oldest = expandedKeys.values().next().value;
        if (oldest !== undefined) expandedKeys.delete(oldest);
      }
      notify();
      return;
    }
    if (!expandedKeys.delete(threadKey)) return;
    notify();
  };

  return {
    isExpanded: (threadKey) => threadKey !== null && expandedKeys.has(threadKey),
    setExpanded,
    toggleExpanded: (threadKey) => {
      if (threadKey === null) return false;
      const next = !expandedKeys.has(threadKey);
      setExpanded(threadKey, next);
      return next;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const expandedSideChatsRowStore = createExpandedSideChatsRowStore();
