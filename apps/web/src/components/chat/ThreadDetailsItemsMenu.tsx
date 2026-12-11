import { useMessages } from "gt-react";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { MenuCheckboxItem, MenuSub, MenuSubPopup, MenuSubTrigger } from "../ui/menu";
import {
  resolveThreadDetailsGroupCounts,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_GROUPS,
  THREAD_DETAILS_ITEMS,
  type ThreadDetailsItemId,
} from "./threadDetailsItems";

const itemById = new Map(THREAD_DETAILS_ITEMS.map((item) => [item.id, item]));

/** Menu body that shows and hides thread details items, grouped by card section. The card's context menu and Settings share it. */
export function ThreadDetailsItemsMenuItems() {
  const visibility = useClientSettings(resolveThreadDetailsVisibility);
  const counts = resolveThreadDetailsGroupCounts(visibility);
  const m = useMessages();
  return (
    <>
      {THREAD_DETAILS_GROUPS.map((group) => {
        const { on, total } = counts[group.id];
        return (
          <MenuSub key={group.id}>
            <MenuSubTrigger>
              <span className="flex min-w-0 flex-1 items-center justify-between gap-4">
                <span className="truncate">{m(group.label)}</span>
                <span className="shrink-0 text-secondary-label tabular-nums">
                  {on}/{total}
                </span>
              </span>
            </MenuSubTrigger>
            <MenuSubPopup>
              {group.itemIds.map((id: ThreadDetailsItemId) => {
                const item = itemById.get(id)!;
                return (
                  <MenuCheckboxItem
                    key={item.id}
                    checked={visibility[item.id]}
                    onCheckedChange={(checked) =>
                      updateClientSettings({
                        threadDetailsItems: setThreadDetailsItem(
                          getClientSettings(),
                          item,
                          checked,
                        ),
                      })
                    }
                  >
                    {m(item.label)}
                  </MenuCheckboxItem>
                );
              })}
            </MenuSubPopup>
          </MenuSub>
        );
      })}
    </>
  );
}
