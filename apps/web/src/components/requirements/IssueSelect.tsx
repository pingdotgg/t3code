import type { IssueOption } from "@t3tools/contracts";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function IssueSelect({
  label,
  placeholder,
  value,
  options,
  onChange,
  disabled = false,
  size = "sm",
}: {
  label: string;
  placeholder?: string;
  value: string;
  options: ReadonlyArray<IssueOption>;
  onChange: (value: string) => void;
  disabled?: boolean;
  size?: "sm" | "default";
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
      disabled={disabled}
      items={options.map((option) => ({ value: option.value, label: option.label }))}
    >
      <SelectTrigger size={size} aria-label={label}>
        <SelectValue placeholder={placeholder ?? label} />
      </SelectTrigger>
      <SelectPopup>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
