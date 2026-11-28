import {
  BasicAlertDialog,
  CompositionLocalProvider,
  DateTimePicker,
} from "@expo/ui/jetpack-compose";
import { width } from "@expo/ui/jetpack-compose/modifiers";
import { createContext, useContext, type ComponentProps } from "react";
import { useWindowDimensions } from "react-native";

// Material's calendar has seven day cells and 12 dp of padding on each side.
const calendarPadding = 24;
const calendarColumns = 7;
const preferredDayCellSize = 48;
const preferredCalendarWidth = calendarPadding + calendarColumns * preferredDayCellSize;
const CalendarDayCellSize = createContext(preferredDayCellSize);

export function CalendarDialog({
  children,
  onDismissRequest,
}: Pick<ComponentProps<typeof BasicAlertDialog>, "children" | "onDismissRequest">) {
  const { width: windowWidth } = useWindowDimensions();
  const dialogWidth = Math.min(windowWidth, preferredCalendarWidth);
  const dayCellSize = Math.floor((dialogWidth - calendarPadding) / calendarColumns);

  return (
    <CalendarDayCellSize.Provider value={dayCellSize}>
      <BasicAlertDialog
        onDismissRequest={onDismissRequest}
        properties={{ usePlatformDefaultWidth: false }}
        modifiers={[width(dialogWidth)]}
      >
        {children}
      </BasicAlertDialog>
    </CalendarDayCellSize.Provider>
  );
}

export function CalendarDialogPicker(props: ComponentProps<typeof DateTimePicker>) {
  const dayCellSize = useContext(CalendarDayCellSize);
  return (
    <CompositionLocalProvider
      values={
        props.displayedComponents === "date" ? { minimumInteractiveComponentSize: dayCellSize } : {}
      }
    >
      <DateTimePicker {...props} />
    </CompositionLocalProvider>
  );
}
