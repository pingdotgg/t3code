import { PlusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

/** Everything that can still be connected, behind the one button that adds to the list. */
export function ConnectMenu({
  label,
  options,
}: {
  readonly label: string;
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly icon: ReactNode;
    readonly onOpen: () => void;
  }>;
}) {
  if (options.length === 0) return null;
  return (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="outline" />}>
        <PlusIcon aria-hidden />
        {label}
      </MenuTrigger>
      <MenuPopup align="end">
        {options.map((option) => (
          <MenuItem key={option.id} onClick={option.onOpen}>
            {option.icon}
            {option.name}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
