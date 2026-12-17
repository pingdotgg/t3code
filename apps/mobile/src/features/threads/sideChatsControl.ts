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

import type {
  AppBarAction,
  AppBarMenu,
  AppBarMenuItem,
  AppBarProps,
} from "../../components/ui/AppBar.types";
import type { MessageResolver } from "../../i18n/messages";

const SIDE_CHATS_CONTROL_ID = "thread-side-chats";
const SIDE_CHATS_LABEL = msg("Side chats");
export const DELETE_SIDE_CHAT_TITLE_MENU_ID = "delete-side-chat";
const DELETE_SIDE_CHAT_LABEL = msg("Delete side chat");

/** A thread shown outside its route: in the inspector pane, or presented full screen with a close. */
export type ThreadInspectorPresentation =
  | { readonly onMaximize: () => void; readonly onBack?: () => void }
  | { readonly onClose: () => void };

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

export function shouldShowListedThreadTitleMenu(input: {
  readonly thread: Pick<EnvironmentThreadShell, "lineage"> | null | undefined;
  readonly denied: boolean;
  readonly hasServerConfig: boolean;
}): boolean {
  return (
    input.thread != null &&
    !input.denied &&
    input.hasServerConfig &&
    input.thread.lineage.sideChat !== true
  );
}

export function buildSideChatTitleMenuItems(input: {
  readonly thread: Pick<EnvironmentThreadShell, "lineage"> | null | undefined;
  readonly canOperate: boolean;
  readonly onDelete: () => void;
  readonly resolve?: MessageResolver;
}): ReadonlyArray<AppBarMenuItem> {
  if (input.thread?.lineage.sideChat !== true || !input.canOperate) {
    return [];
  }
  const resolve = input.resolve ?? mSource;
  return [
    {
      id: DELETE_SIDE_CHAT_TITLE_MENU_ID,
      title: resolve(DELETE_SIDE_CHAT_LABEL),
      icon: "trash",
      destructive: true,
      onPress: input.onDelete,
    },
  ];
}

export function buildThreadInspectorAppBarProps(input: {
  readonly presentation: ThreadInspectorPresentation;
  readonly title: string;
  readonly subtitle?: string;
  readonly activityMenu?: AppBarMenu | null;
  readonly sideChatsControl?: SideChatsControl | null;
  readonly titleMenuItems?: ReadonlyArray<AppBarMenuItem>;
  readonly paneWidth: number;
  readonly maximizeLabel: string;
  readonly closeLabel: string;
}): AppBarProps {
  const sideChatsActions =
    input.sideChatsControl?.kind === "action" ? [input.sideChatsControl.action] : [];
  const menus = [
    ...(input.sideChatsControl?.kind === "menu" ? [input.sideChatsControl.menu] : []),
    ...(input.activityMenu ? [input.activityMenu] : []),
  ];
  const titleMenu =
    input.titleMenuItems && input.titleMenuItems.length > 0
      ? { items: input.titleMenuItems, paneWidth: input.paneWidth }
      : undefined;

  if ("onMaximize" in input.presentation) {
    return {
      title: input.title,
      ...(titleMenu ? { titleMenu } : {}),
      subtitle: input.subtitle,
      onBack: input.presentation.onBack,
      menus,
      actions: [
        ...sideChatsActions,
        {
          accessibilityLabel: input.maximizeLabel,
          icon: "arrow.up.left.and.arrow.down.right",
          onPress: input.presentation.onMaximize,
        },
      ],
    };
  }
  return {
    title: input.title,
    ...(titleMenu ? { titleMenu } : {}),
    subtitle: input.subtitle,
    onClose: input.presentation.onClose,
    closeAccessibilityLabel: input.closeLabel,
    actions: sideChatsActions,
    menus,
    hideBottomBorder: true,
  };
}
