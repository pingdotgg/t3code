import { T, useGT } from "gt-react";
import { useId } from "react";

import { cn } from "../../../lib/utils";
import { Switch } from "../../ui/switch";

export interface ShowThreadDetailsByDefaultControlProps {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly disabled?: boolean;
  readonly className?: string;
}

/**
 * Device-level preference control. Deliberately controlled: the caller decides whether the value
 * lives in client settings, ui-state, or a server setting.
 */
export function ShowThreadDetailsByDefaultControl({
  checked,
  onCheckedChange,
  disabled = false,
  className,
}: ShowThreadDetailsByDefaultControlProps) {
  const gt = useGT();
  const id = useId();
  return (
    <div className={cn("flex items-center justify-between gap-3", className)}>
      <label htmlFor={id} className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xs font-medium text-foreground">
          <T>Show Thread Details by default</T>
        </span>
        <span className="text-2xs text-muted-foreground">
          <T>New threads open with the Thread Details card visible.</T>
        </span>
      </label>
      <Switch
        id={id}
        size="sm"
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={gt`Show Thread Details by default`}
      />
    </div>
  );
}
