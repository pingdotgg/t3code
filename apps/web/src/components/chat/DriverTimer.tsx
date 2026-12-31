import { DRIVER_MINUTES } from "@t3tools/client-runtime/state/team-roster";
import { useGT } from "gt-react";
import { Select, SelectTrigger, SelectPopup, SelectItem } from "../ui/select";

export function DriverTimer({
  minutes,
  onChange,
}: {
  minutes: number;
  onChange: (minutes: number) => void;
}) {
  const gt = useGT();
  const display = (count: number) => (count ? gt`${{ count }} min` : gt`Off`);
  return (
    <Select
      value={minutes}
      onValueChange={(value) => {
        if (value !== null) onChange(value);
      }}
    >
      <SelectTrigger size="compact" variant="ghost" aria-label={gt`Driver timer`}>
        {gt`Driver timer`} · {display(minutes)}
      </SelectTrigger>
      <SelectPopup>
        {DRIVER_MINUTES.map((value) => (
          <SelectItem key={value} value={value}>
            {display(value)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
