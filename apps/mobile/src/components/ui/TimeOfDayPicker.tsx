import { DateTimePicker } from "@expo/ui/community/datetime-picker";

import type { TimeOfDayPickerProps } from "./TimeOfDayPicker.types";

/** An inline wheel; it stays open until the caller closes it. */
export function TimeOfDayPicker(props: TimeOfDayPickerProps) {
  return (
    <DateTimePicker
      value={props.value}
      mode="time"
      display="spinner"
      onDismiss={props.onClose}
      onValueChange={(_, selected) => props.onChange(selected)}
    />
  );
}
