import * as ThreadList from "@t3tools/client-runtime/state/thread-list";
import type { MenuAction } from "@react-native-menu/menu";

import { m } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";

// The model lives in client-runtime so the Nitro app shares it; these bind its English
// defaults to the app's language.
export {
  getThreadListV2OrderedSection,
  nextSnoozeWakeAfter,
  resolveThreadListV2ProviderDrivers,
  resolveThreadListV2RowStatus,
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2Status,
  resolveThreadListV2SwipeActions,
  resolveThreadListV2WokeAt,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  threadHasUnseenCompletion,
  threadListInboxReturns,
  threadListV2LayoutTime,
  threadListV2ListItemsAreEqual,
  buildThreadListV2Items,
  type ThreadListV2Item,
  type ThreadListV2Layout,
  type ThreadListV2SettledShelfListItem,
  type ThreadListV2SnoozedShelfListItem,
  type ThreadListV2Status,
  type ThreadListV2SwipeAction,
  type ThreadListV2ThreadListItem,
  type ThreadListV2WorkingShelfListItem,
} from "@t3tools/client-runtime/state/thread-list";

export type ThreadListV2PendingListItem = ThreadList.ThreadListV2PendingListItem<PendingNewTask>;
export type ThreadListV2ListItem = ThreadList.ThreadListV2ListItem<PendingNewTask>;

export const isThreadListV2ListItem = (value: { readonly type: string }) =>
  ThreadList.isThreadListV2ListItem<PendingNewTask>(value);

export function resolveThreadListV2SnoozePresets(
  input: Parameters<typeof ThreadList.resolveThreadListV2SnoozePresets>[0],
  resolve: typeof m = m,
) {
  return ThreadList.resolveThreadListV2SnoozePresets(input, resolve);
}

export function resolveThreadListV2SnoozeMenuSelection(
  input: Parameters<typeof ThreadList.resolveThreadListV2SnoozeMenuSelection>[0],
) {
  return ThreadList.resolveThreadListV2SnoozeMenuSelection({ resolve: m, ...input });
}

export function layoutThreadListV2RowMenuActions(
  input: Parameters<typeof ThreadList.layoutThreadListV2RowMenuActions<MenuAction>>[0],
  resolve: typeof m = m,
): MenuAction[] {
  return ThreadList.layoutThreadListV2RowMenuActions(input, resolve);
}

export function threadListV2ShowMoreAccessibilityLabel(hiddenCount: number, resolve = m) {
  return ThreadList.threadListV2ShowMoreAccessibilityLabel(hiddenCount, resolve);
}

export function threadListV2RowAccessibilityLabel(
  input: Parameters<typeof ThreadList.threadListV2RowAccessibilityLabel>[0],
  resolve = m,
) {
  return ThreadList.threadListV2RowAccessibilityLabel(input, resolve);
}

export function buildThreadListV2ListItems(
  input: Parameters<typeof ThreadList.buildThreadListV2ListItems<PendingNewTask>>[0],
): ThreadListV2ListItem[] {
  return ThreadList.buildThreadListV2ListItems({ resolve: m, ...input });
}
