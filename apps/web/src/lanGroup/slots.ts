import type { LanGroupId, LanGroupMessageCard, LanGroupTaskId } from "@t3tools/contracts";

import type { LanGroupViewState } from "./client/reduce";

/**
 * Where the lines' screens meet. The group page (UI line, `./shell/`) renders the board tab
 * (board line, `./board/LanGroupBoardTab.tsx`) and each card message (AI line,
 * `./ai/LanGroupMessageCardView.tsx`) with these props. Owned by the contract.
 */
export interface LanGroupBoardTabProps {
  readonly groupId: LanGroupId;
  readonly view: LanGroupViewState;
  /** The task whose detail is open on the right, e.g. after "查看" on a progress card. */
  readonly selectedTaskId: LanGroupTaskId | null;
  readonly onSelectTask: (taskId: LanGroupTaskId | null) => void;
}

export interface LanGroupMessageCardViewProps {
  readonly groupId: LanGroupId;
  readonly card: LanGroupMessageCard;
  readonly view: LanGroupViewState;
  /** Switches the page to the board tab with this task's detail open. */
  readonly onOpenTask: (taskId: LanGroupTaskId) => void;
}
