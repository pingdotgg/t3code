import { DateTimePicker } from "@expo/ui/community/datetime-picker";

import type { TimeOfDayPickerProps } from "./TimeOfDayPicker.types";

/** The system time dialog; it closes once a time is picked. */
export function TimeOfDayPicker(props: TimeOfDayPickerProps) {
  return (
    <DateTimePicker
      value={props.value}
      mode="time"
      display="default"
      onDismiss={props.onClose}
      onValueChange={(_, selected) => {
        props.onClose();
        props.onChange(selected);
      }}
    />
  );
}
