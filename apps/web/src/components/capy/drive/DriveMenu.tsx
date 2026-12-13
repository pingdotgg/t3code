import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem } from "../../ui/menu";
import { CapyMenuIconButton } from "../CapyListKit";

/** A single-choice menu behind a borderless header icon, as Capy's Drive draws filter and display. */
export function DriveRadioMenu<Value extends string>({
  label,
  icon,
  heading,
  value,
  options,
  onChange,
}: {
  label: string;
  icon: LucideIcon;
  heading?: ReactNode;
  value: Value;
  options: ReadonlyArray<{ value: Value; label: string }>;
  onChange: (value: Value) => void;
}) {
  return (
    <Menu>
      <CapyMenuIconButton label={label} icon={icon} bordered={false} />
      <MenuPopup align="end" side="bottom">
        {heading ? (
          <div className="px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">
            {heading}
          </div>
        ) : null}
        <MenuRadioGroup value={value} onValueChange={(next) => onChange(next as Value)}>
          {options.map((option) => (
            <MenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
