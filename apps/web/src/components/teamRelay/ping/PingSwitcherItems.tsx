import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { pingConversations } from "@t3tools/client-runtime/state/ping-search";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { HashIcon, LockIcon, MessagesSquareIcon, SearchIcon } from "lucide-react";
import { syncSidebarModeForSection } from "~/sidebarModeStore";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../../CommandPalette.logic";
import { openMessagingDialog } from "../messagingDialog";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";

const disabled = Atom.make(false);
export function useConversationItems(overview: TeamRelayChatOverview | null) {
  const gt = useGT();
  const navigate = useNavigate();
  if (!overview) return [];
  return pingConversations(overview).map((row) => {
    const Icon =
      row.kind === "confidential" || row.kind === "private"
        ? LockIcon
        : row.kind === "public"
          ? HashIcon
          : MessagesSquareIcon;
    const description =
      row.kind === "confidential"
        ? gt`Confidential DM`
        : row.kind === "private"
          ? gt`Private channel`
          : row.kind === "dm"
            ? gt`Direct message`
            : row.kind === "public"
              ? gt`Channel`
              : gt`Agent session`;
    return {
      key: row.key,
      kind: "action" as const,
      value: "ping:" + row.key,
      searchTerms: ["ping", row.title, "#" + row.title],
      title: row.title,
      description,
      icon: <Icon className={ITEM_ICON_CLASS} />,
      run: async () => {
        syncSidebarModeForSection("messaging");
        await navigate({ to: "/ping/chat", search: { c: row.key } });
      },
    };
  });
}

export function usePingPaletteItems(
  environmentId: EnvironmentId | null,
  searching: boolean,
): readonly CommandPaletteActionItem[] {
  const config = useServerConfigs();
  const onPing = useLocation({ select: (location) => location.pathname.startsWith("/ping/") });
  const featureOn = environmentId !== null && isPingFeatureOn(config.get(environmentId), "search");
  const allowed = useAtomValue(
    featureOn ? teamRelayEnvironment.chatAction.permissionAtom(environmentId) : disabled,
  );
  const enabled = featureOn && allowed;
  const overview = useEnvironmentQuery(
    enabled && searching ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
  );
  const rows = useConversationItems(enabled && searching ? overview.data : null);
  const navigate = useNavigate();
  const gt = useGT();
  if (!enabled) return [];
  return [
    ...rows.map((row) => ({ ...row, description: gt`Ping · ${{ type: row.description }}` })),
    ...(["switcher", "search"] as const).map((dialog) => ({
      kind: "action" as const,
      value: "action:ping-" + dialog,
      title: dialog === "search" ? gt`Search Ping` : gt`Ping quick switcher`,
      searchTerms: ["ping", dialog],
      icon: <SearchIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        syncSidebarModeForSection("messaging");
        if (!onPing) await navigate({ to: "/ping/chat" });
        openMessagingDialog(dialog);
      },
    })),
  ];
}
