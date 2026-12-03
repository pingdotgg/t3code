import { T, useGT, useMessages } from "gt-react";
import { Settings2Icon } from "lucide-react";

import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../ui/popover";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import {
  clampVisibleItems,
  DEFAULT_VISIBLE_ITEMS,
  type CollectionOverflow,
  type ContextBarStyle,
  type ModuleDisplay,
  type RowDensity,
  type ScriptsDisplay,
  type ThreadDetailsModuleLayout,
} from "./layoutModel";

export interface ModuleDisplayPopoverProps {
  readonly module: ThreadDetailsModuleLayout;
  readonly onDisplayChange: (display: ModuleDisplay) => void;
  readonly disabled?: boolean;
}

function Choice<TValue extends string>(props: {
  readonly label: string;
  readonly value: TValue;
  readonly options: readonly { readonly value: TValue; readonly label: string }[];
  readonly onSelect: (value: TValue) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-2xs font-medium text-muted-foreground">{props.label}</span>
      <ToggleGroup
        aria-label={props.label}
        variant="segmented"
        value={[props.value]}
        onValueChange={(next) => {
          const value = next[0];
          if (value !== undefined) props.onSelect(value as TValue);
        }}
      >
        {props.options.map((option) => (
          <Toggle key={option.value} value={option.value}>
            {option.label}
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
}

/** Per-module popover: one display control per module kind, plus overflow for collections. */
export function ModuleDisplayPopover({
  module,
  onDisplayChange,
  disabled = false,
}: ModuleDisplayPopoverProps) {
  const gt = useGT();
  const m = useMessages();
  const name = m(module.label);
  const display = module.display;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={disabled}
            aria-label={gt`Display options for ${{ name }}`}
          />
        }
      >
        <Settings2Icon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup width="sm" side="bottom" align="end">
        <div className="flex flex-col gap-3 p-1">
          <PopoverTitle>{gt`${{ name }} display`}</PopoverTitle>
          {display.kind === "contextBar" ? (
            <Choice
              label={gt`Context window bar`}
              value={display.style}
              options={[
                { value: "filled", label: gt`Filled` },
                { value: "segmented", label: gt`Segmented` },
                { value: "thin", label: gt`Thin` },
              ]}
              onSelect={(style: ContextBarStyle) =>
                onDisplayChange({ kind: "contextBar", style })
              }
            />
          ) : null}
          {display.kind === "rowDensity" ? (
            <Choice
              label={gt`Pull request and issue rows`}
              value={display.density}
              options={[
                { value: "comfortable", label: gt`Comfortable` },
                { value: "compact", label: gt`Compact` },
              ]}
              onSelect={(density: RowDensity) => onDisplayChange({ kind: "rowDensity", density })}
            />
          ) : null}
          {display.kind === "scripts" ? (
            <Choice
              label={gt`Project scripts`}
              value={display.display}
              options={[
                { value: "rows", label: gt`Rows` },
                { value: "chips", label: gt`Chips` },
              ]}
              onSelect={(value: ScriptsDisplay) => onDisplayChange({ kind: "scripts", display: value })}
            />
          ) : null}
          {display.kind === "collection" ? (
            <>
              <label className="flex flex-col gap-1.5">
                <span className="text-2xs font-medium text-muted-foreground">
                  <T>Visible items</T>
                </span>
                <Input
                  type="number"
                  size="compact"
                  className="w-full"
                  min={1}
                  max={20}
                  step={1}
                  value={display.visibleItems}
                  onChange={(event) =>
                    onDisplayChange({
                      ...display,
                      visibleItems: clampVisibleItems(
                        Number.parseInt(event.currentTarget.value, 10) || DEFAULT_VISIBLE_ITEMS,
                      ),
                    })
                  }
                />
              </label>
              <Choice
                label={gt`Extra items`}
                value={display.overflow}
                options={[
                  { value: "scroll", label: gt`Scroll` },
                  { value: "dropdown", label: gt`Dropdown` },
                ]}
                onSelect={(overflow: CollectionOverflow) =>
                  onDisplayChange({ ...display, overflow })
                }
              />
            </>
          ) : null}
          {display.kind === "none" ? (
            <span className="text-xs text-muted-foreground">
              <T>This section has no display options.</T>
            </span>
          ) : null}
          <p className={cn("text-2xs leading-relaxed text-muted-foreground")}>
            <T>Changes apply to this section only.</T>
          </p>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
