import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import {
  Menu,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";

export interface WorkflowFilterOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly count?: number;
}

/**
 * One compact filter of the Workflows list. Quiet ghost text at rest so filters do not box in
 * the header; highlighted once narrowed to a non-default choice.
 */
export function WorkflowFilterMenu<Value extends string>({
  label,
  shortLabel = label,
  value,
  options,
  align = "start",
  onChange,
  onOpenChangeComplete,
}: {
  readonly label: string;
  /** What the trigger shows at rest, where the full name would crowd the row. */
  readonly shortLabel?: string;
  readonly value: Value;
  readonly options: ReadonlyArray<WorkflowFilterOption<Value>>;
  readonly align?: "start" | "end";
  readonly onChange: (value: Value) => void;
  readonly onOpenChangeComplete?: (open: boolean) => void;
}) {
  const gt = useGT();
  const current = options.find((option) => option.value === value) ?? options[0];
  if (current === undefined) return null;
  const atRest = current.value === options[0]?.value;
  return (
    <Menu {...(onOpenChangeComplete === undefined ? {} : { onOpenChangeComplete })}>
      <MenuTrigger
        aria-label={gt`${{ label }}: ${{ value: current.label }}`}
        render={<Button variant={atRest ? "ghost-muted" : "secondary"} size="xs" />}
        className="min-w-0 max-w-44"
      >
        <span className="truncate">{atRest ? shortLabel : current.label}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0 opacity-60" />
      </MenuTrigger>
      <MenuPopup align={align} side="bottom">
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => {
            const picked = options.find((option) => option.value === next);
            if (picked !== undefined) onChange(picked.value);
          }}
        >
          {options.map((option) => (
            <MenuRadioItem key={option.value} value={option.value} closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                {option.icon}
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {option.count === undefined ? null : (
                  <MenuItemDetail>{option.count}</MenuItemDetail>
                )}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
