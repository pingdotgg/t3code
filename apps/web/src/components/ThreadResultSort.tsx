import {
  type ThreadResultOrder,
  sortThreadsLabel,
  threadResultOrders,
} from "@t3tools/client-runtime/state/thread-search";
import { useMessages } from "gt-react";
import { ArrowDownUpIcon } from "lucide-react";

import { SidebarHeaderIconButton } from "./sidebar/SidebarThreadHeader";
import { Button } from "./ui/button";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
} from "./ui/menu";

export function ThreadResultSort({
  value,
  onChange,
  sidebar = false,
}: {
  value: ThreadResultOrder;
  onChange: (order: ThreadResultOrder) => void;
  sidebar?: boolean;
}) {
  const m = useMessages();
  const label = m(sortThreadsLabel);
  return (
    <Menu>
      <MenuTrigger
        render={
          sidebar ? (
            <SidebarHeaderIconButton label={label} />
          ) : (
            <Button size="icon-sm" variant="ghost-muted" aria-label={label} title={label} />
          )
        }
      >
        <ArrowDownUpIcon aria-hidden className="size-4" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup value={value} onValueChange={(next) => onChange(next as ThreadResultOrder)}>
          {threadResultOrders.map(({ value: order, label: option }) => (
            <MenuRadioItem key={order} value={order} closeOnClick>
              <span className="flex items-center justify-between gap-3">
                {m(option)}
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
