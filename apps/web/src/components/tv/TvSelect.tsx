import { Select } from "@base-ui/react/select";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { TV_FIELD } from "./TvControls";
import { dismissTvOverlayOnClick, useTvBackHandler } from "./tvOverlayBack";

export function TvSelect<Value extends string | number>({
  className,
  id,
  label,
  labelledBy,
  value,
  options,
  placeholder,
  disabled = false,
  onValueChange,
}: {
  className?: string;
  id?: string;
  label?: string;
  labelledBy?: string;
  value: Value | null;
  options: readonly { value: Value; label: string }[];
  placeholder?: string;
  disabled?: boolean;
  onValueChange: (value: NoInfer<Value>) => void;
}) {
  const [open, setOpen] = useState(false);
  const dismiss = () => setOpen(false);
  useTvBackHandler(open, dismiss);
  return (
    <Select.Root<Value>
      open={open}
      onOpenChange={(next, details) => {
        if (details.reason === "outside-press") details.cancel();
        else setOpen(next);
      }}
      disabled={disabled}
      items={options}
      modal={false}
      value={value}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
    >
      <Select.Trigger
        id={id}
        aria-label={label}
        aria-labelledby={labelledBy}
        className={cn(
          TV_FIELD,
          "inline-flex min-h-11 max-w-full touch-manipulation items-center justify-between gap-3 bg-(--silk-surface-well) text-start enabled:cursor-pointer enabled:hover:bg-(--silk-surface-hover) disabled:opacity-55",
          className,
        )}
      >
        <Select.Value className="min-w-0 truncate" placeholder={placeholder} />
        <Select.Icon>
          <ChevronDownIcon aria-hidden="true" className="size-4 text-(--silk-violet)" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Backdrop
          data-tv-select-backdrop
          className="fixed inset-0 z-50 [-webkit-app-region:no-drag]"
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => dismissTvOverlayOnClick(event, dismiss)}
        />
        <Select.Positioner
          align="start"
          alignItemWithTrigger={false}
          sideOffset={8}
          collisionPadding={8}
          collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
          className="z-50"
        >
          <Select.Popup
            aria-label={label}
            aria-labelledby={labelledBy}
            data-slot="select-popup"
            className="max-h-[min(24rem,var(--available-height))] w-max max-w-(--available-width) min-w-[min(var(--anchor-width),var(--available-width))] overflow-y-auto overscroll-contain rounded-xl p-1 outline-none [-webkit-app-region:no-drag]"
          >
            {options.map((option) => (
              <Select.Item
                key={option.value}
                value={option.value}
                className="flex min-h-11 cursor-pointer touch-manipulation items-center gap-2 rounded-lg px-3 py-1 outline-none"
              >
                <Select.ItemText className="min-w-0 flex-1 truncate">
                  {option.label}
                </Select.ItemText>
                <Select.ItemIndicator className="text-(--silk-cyan)">
                  <CheckIcon aria-hidden="true" className="size-4" />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}
