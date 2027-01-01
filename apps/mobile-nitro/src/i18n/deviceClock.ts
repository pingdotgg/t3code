import { T3Voice } from "app-t3voice";
import { useState } from "react";

/** Whether the phone shows 17:00 rather than 5 PM, read when the screen opens. */
export function useDevice24HourClock(): boolean {
  const [is24Hour] = useState(() => new T3Voice().uses24HourClock());
  return is24Hour;
}
