import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  resolveSideChatsAttention,
  resolveSideChatStatus,
  sideChatStatusLabel,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import type { ThreadId } from "@t3tools/contracts";
import type { NavigationAction } from "app-t3uikit";
import { mSource, type M } from "gt-i18n";

import type { DetailRoutes } from "../../routes.ts";
import type { HeaderMenu } from "../../ui/navigationBar.logic.ts";
import type { ThreadInspectorPreviewTarget } from "./threadInspectorContext.ts";

export const SIDE_CHATS_CONTROL_ID = "side-chats";

export type SideChatControlThread = Pick<EnvironmentThreadShell, "id" | "environmentId" | "title"> &
  ThreadListStatusInput;

export type SideChatsControl =
  | {
      readonly kind: "action";
      readonly action: NavigationAction;
      readonly onPress: () => void;
    }
  | {
      readonly kind: "menu";
      readonly menu: HeaderMenu;
    };

export interface BuildSideChatsControlInput<T extends SideChatControlThread> {
  readonly sideChats: ReadonlyArray<T>;
  readonly inspectorPreview?: boolean;
  readonly label: string;
  readonly resolve?: M;
  readonly colors: {
    readonly approval: string;
    readonly input: string;
  };
  readonly canUseInspectorColumn: boolean;
  readonly resolveLiveSideChat: (threadId: ThreadId) => T | null;
  readonly onOpenInInspector: (
    target: Extract<ThreadInspectorPreviewTarget, { type: "thread" }>,
  ) => void;
  readonly onPushThread: (params: DetailRoutes["Thread"]) => void;
}

export function buildSideChatsControl<T extends SideChatControlThread>(
  input: BuildSideChatsControlInput<T>,
): SideChatsControl | null {
  if (input.inspectorPreview === true || input.sideChats.length === 0) return null;

  const resolve = input.resolve ?? mSource;
  const attention = resolveSideChatsAttention(input.sideChats);
  const tintColor =
    attention === "approval"
      ? input.colors.approval
      : attention === "input"
        ? input.colors.input
        : undefined;
  const attentionLabel = sideChatStatusLabel(attention, resolve);
  const accessibilityLabel = [input.label, String(input.sideChats.length), attentionLabel]
    .filter(Boolean)
    .join(", ");

  const openIfLive = (threadId: ThreadId) => {
    const live = input.resolveLiveSideChat(threadId);
    if (live === null) return;
    if (input.canUseInspectorColumn) {
      input.onOpenInInspector({
        type: "thread",
        environmentId: live.environmentId,
        threadId: live.id,
        title: live.title,
      });
      return;
    }
    input.onPushThread({
      environmentId: live.environmentId,
      threadId: live.id,
      title: live.title,
      subtitle: "",
    });
  };

  if (input.sideChats.length === 1) {
    const only = input.sideChats[0]!;
    return {
      kind: "action",
      action: {
        id: SIDE_CHATS_CONTROL_ID,
        title: input.label,
        systemImage: "bubble.left.and.bubble.right",
        pinOutsideDuoMore: true,
        accessibilityLabel,
        ...(tintColor === undefined ? {} : { tintColor }),
      },
      onPress: () => openIfLive(only.id),
    };
  }

  return {
    kind: "menu",
    menu: {
      id: SIDE_CHATS_CONTROL_ID,
      title: input.label,
      icon: "bubble.left.and.bubble.right",
      androidInline: true,
      pinOutsideDuoMore: true,
      accessibilityLabel,
      ...(tintColor === undefined ? {} : { tintColor }),
      items: input.sideChats.map((sideChat) => {
        const subtitle = sideChatStatusLabel(resolveSideChatStatus(sideChat), resolve);
        return {
          id: `side-chat:${sideChat.id}`,
          title: sideChat.title,
          icon: "bubble.left",
          ...(subtitle === null ? {} : { subtitle }),
          onPress: () => openIfLive(sideChat.id),
        };
      }),
    },
  };
}

export function threadHeaderTrailingButtonCount(input: {
  readonly inspectorPreview: boolean;
  readonly headerActionCount: number;
  readonly hasTerminalMenu: boolean;
  readonly hasSideChatsMenu: boolean;
  readonly hasInspectorMoreMenu: boolean;
}): number {
  if (input.inspectorPreview) {
    return input.headerActionCount + 1 + Number(input.hasInspectorMoreMenu);
  }
  return (
    input.headerActionCount + 1 + Number(input.hasTerminalMenu) + Number(input.hasSideChatsMenu)
  );
}
