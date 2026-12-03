import {
  BotIcon,
  CalendarClockIcon,
  CircleDotIcon,
  ListTodoIcon,
  FolderTreeIcon,
  MessageSquareTextIcon,
  RadioTowerIcon,
} from "lucide-react";
import type { Msg } from "gt-react";
import { type ComponentType, createContext } from "react";

import type {
  DefaultStoredLayout,
  ForkBotRowItemId,
  SidebarRowItemId,
  SidebarRowLayout,
  StoredSidebarRowLayout,
} from "../sidebar/sidebarRowLayout";

/** A row layout the thread-row editor can edit other than the thread rows' own. */
export interface ForkRowLayoutTarget {
  readonly stored: StoredSidebarRowLayout;
  readonly defaults: DefaultStoredLayout;
  readonly save: (layout: SidebarRowLayout) => void;
  /** Names that differ from the thread rows', such as the title as "Bot name". */
  /** An encoded `msg()` label. */
  readonly label: (id: SidebarRowItemId) => string | Msg | undefined;
  readonly Preview: ComponentType<{ readonly layout: SidebarRowLayout }>;
}

export const ForkRowLayoutTargetContext = createContext<ForkRowLayoutTarget | null>(null);

export const FORK_BOT_ITEM_ICONS: Record<ForkBotRowItemId, typeof BotIcon> = {
  botIcon: BotIcon,
  botAsks: CircleDotIcon,
  botOwed: ListTodoIcon,
  botStatus: MessageSquareTextIcon,
  botNextRun: CalendarClockIcon,
  botGroup: FolderTreeIcon,
  botHubReport: RadioTowerIcon,
};
