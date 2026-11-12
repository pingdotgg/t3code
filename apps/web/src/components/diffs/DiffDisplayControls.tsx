import { T, useGT } from "gt-react";
import { Columns2Icon, Rows3Icon, Settings2Icon } from "lucide-react";
import { useId } from "react";

import { useClientSettings, updateClientSettings } from "~/hooks/useSettings";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Separator } from "../ui/separator";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface DiffDisplayOption {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}

function DiffDisplayOptionRow({ label, ...props }: DiffDisplayOption) {
  const id = useId();
  return (
    <div className="flex min-h-7 items-center justify-between gap-3 text-xs">
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
        {label}
      </label>
      <Switch id={id} size="sm" {...props} />
    </div>
  );
}

/** Workspace diffs, Code and Guide share the same saved display preferences. */
export function DiffDisplayControls({
  filters,
  whitespace,
  wordWrap,
  onWrapChange,
  onWhitespaceChange,
}: {
  /** View-specific filters; absent in the guide, where every chapter keeps its files. */
  filters?: ReadonlyArray<DiffDisplayOption>;
  whitespace?: boolean;
  wordWrap?: boolean;
  onWrapChange?: (checked: boolean) => void;
  onWhitespaceChange?: (checked: boolean) => void;
}) {
  const gt = useGT();
  const settings = useClientSettings();
  const updateSettings = updateClientSettings;
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={<Button size="icon-sm" variant="ghost" />}
              aria-label={gt("Diff options")}
            />
          }
        >
          <Settings2Icon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="top">
          <T>Diff options</T>
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" width="md" padding="none" aria-label={gt("Diff options")}>
        <div className="px-3 py-2">
          <ToggleGroup
            aria-label={gt("Diff layout")}
            variant="segmented"
            className="w-full *:flex-1"
            value={[settings.diffLayout]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "stacked" || next === "split") updateSettings({ diffLayout: next });
            }}
          >
            <Toggle aria-label={gt("Unified diff view")} value="stacked">
              <Rows3Icon className="size-3.5" />
              <T>Unified</T>
            </Toggle>
            <Toggle aria-label={gt("Split diff view")} value="split">
              <Columns2Icon className="size-3.5" />
              <T>Split</T>
            </Toggle>
          </ToggleGroup>
        </div>
        <Separator />
        <div className="px-3 py-1.5">
          <DiffDisplayOptionRow
            label={gt("Wrap lines")}
            checked={wordWrap ?? settings.wordWrap}
            onCheckedChange={onWrapChange ?? ((checked) => updateSettings({ wordWrap: checked }))}
          />
          <DiffDisplayOptionRow
            label={gt("Hide whitespace changes")}
            checked={whitespace ?? settings.diffIgnoreWhitespace}
            onCheckedChange={
              onWhitespaceChange ?? ((checked) => updateSettings({ diffIgnoreWhitespace: checked }))
            }
          />
        </div>
        {filters && filters.length > 0 ? (
          <>
            <Separator />
            <div className="px-3 py-1.5">
              {filters.map((option) => (
                <DiffDisplayOptionRow key={option.label} {...option} />
              ))}
            </div>
          </>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
