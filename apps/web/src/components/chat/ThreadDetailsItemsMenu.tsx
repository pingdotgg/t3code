import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { PopoverClose, PopoverPopup, PopoverTitle } from "../ui/popover";
import { Switch } from "../ui/switch";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  resolveThreadDetailsGroupCounts,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_GROUPS,
  THREAD_DETAILS_ITEMS,
  type ThreadDetailsGroupId,
} from "./threadDetailsItems";

export function ThreadDetailsItemsPopup() {
  return (
    <PopoverPopup align="end" width="md" padding="none">
      <ThreadDetailsEditor />
    </PopoverPopup>
  );
}

function ThreadDetailsEditor() {
  const gt = useGT();
  const m = useMessages();
  const visibility = useClientSettings(resolveThreadDetailsVisibility);
  const [groupId, setGroupId] = useState<ThreadDetailsGroupId>("workspace");
  const group = THREAD_DETAILS_GROUPS.find((entry) => entry.id === groupId)!;
  const { on: enabled, total } = resolveThreadDetailsGroupCounts(visibility)[group.id];

  return (
    <div className="pb-2 [--primary:var(--thread-details-accent)]">
      <div className="flex min-h-13 items-center justify-between gap-2 border-b border-border/65 px-4">
        <PopoverTitle>
          <T>Customize details</T>
        </PopoverTitle>
        <PopoverClose render={<Button variant="secondary" size="sm" />}>
          <T>Done</T>
        </PopoverClose>
      </div>
      <div className="px-4 pt-3">
        <ToggleGroup
          aria-label={gt`Thread details`}
          className="w-full"
          size="default"
          value={[group.id]}
          onValueChange={([id]) => {
            const next = THREAD_DETAILS_GROUPS.find((entry) => entry.id === id);
            if (next) setGroupId(next.id);
          }}
        >
          {THREAD_DETAILS_GROUPS.map(({ id, Icon, label }) => (
            <ToggleGroupItem
              key={id}
              value={id}
              aria-label={m(label)}
              title={m(label)}
              className="min-w-0 flex-1"
            >
              <Icon
                className={id === group.id ? "text-primary" : "text-muted-foreground"}
                aria-hidden
              />
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="flex min-h-11 items-center justify-between gap-2 px-1">
          <span className="text-sm font-semibold">{m(group.label)}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt`${{ enabled }} of ${{ total }} on`}
          </span>
        </div>
      </div>
      {group.itemIds.map((id) => {
        const item = THREAD_DETAILS_ITEMS.find((entry) => entry.id === id)!;
        return (
          <label
            key={id}
            className="flex min-h-11 cursor-pointer items-center gap-2.5 border-t border-border/65 px-5 py-2 text-sm hover:bg-foreground/5"
          >
            <item.Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1">{m(item.label)}</span>
            <Switch
              checked={visibility[id]}
              onCheckedChange={(checked) =>
                updateClientSettings({
                  threadDetailsItems: setThreadDetailsItem(getClientSettings(), item, checked),
                })
              }
            />
          </label>
        );
      })}
    </div>
  );
}
