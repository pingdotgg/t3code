import { CompositionLocalProvider, DateTimePicker as NativePicker } from "@expo/ui/jetpack-compose";
import type { ComponentProps } from "react";
import { useWindowDimensions } from "react-native";

export function useCalendarDialogWidth() {
  return Math.min(360, useWindowDimensions().width);
}

export function DateTimePicker(props: ComponentProps<typeof NativePicker>) {
  const width = useCalendarDialogWidth();
  // Material reserves 12 dp on each side of the seven calendar columns.
  const dayCellSize = Math.floor((width - 24) / 7);
  if (props.displayedComponents !== "date") return <NativePicker {...props} />;
  return (
    <CompositionLocalProvider values={{ minimumInteractiveComponentSize: dayCellSize }}>
      <NativePicker {...props} />
    </CompositionLocalProvider>
  );
}
