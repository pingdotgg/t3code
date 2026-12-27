import { T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SelectButton } from "../ui/select";

export function SettingsCheckboxMenu<Key extends string>({
  label,
  options,
  onChange,
}: {
  label: string;
  options: readonly { key: Key; label: string; checked: boolean; icon?: ReactNode }[];
  onChange: (key: Key, checked: boolean) => void;
}) {
  const gt = useGT();
  const selected = options.filter((option) => option.checked);
  const summary =
    selected.length === 0 ? (
      gt`None`
    ) : selected.length === options.length ? (
      gt`All`
    ) : selected.length === 1 ? (
      selected[0]?.label
    ) : (
      <T>
        <Var>{selected.length}</Var> of <Var>{options.length}</Var> on
      </T>
    );
  return (
    <Menu>
      <MenuTrigger
        render={
          <SelectButton
            size="sm"
            className="w-full @min-[32rem]/settings-row:w-52"
            aria-label={label}
            title={selected.map((option) => option.label).join(", ")}
          />
        }
      >
        <span className="truncate">{summary}</span>
      </MenuTrigger>
      <MenuPopup align="end">
        {options.map((option) => (
          <MenuCheckboxItem
            key={option.key}
            indicatorPlacement="end"
            closeOnClick={false}
            checked={option.checked}
            onCheckedChange={(checked) => onChange(option.key, checked)}
          >
            <span className="flex items-center gap-2">
              {option.icon}
              {option.label}
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
