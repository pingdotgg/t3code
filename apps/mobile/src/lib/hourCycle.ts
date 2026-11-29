export type SystemHourCycle = "h12" | "h23";

export function systemHourCycle(is24Hour: boolean | undefined): SystemHourCycle | undefined {
  return is24Hour === undefined ? undefined : is24Hour ? "h23" : "h12";
}

export function systemHourCycleOptions(is24Hour: boolean | undefined): {
  readonly hourCycle?: SystemHourCycle;
} {
  const hourCycle = systemHourCycle(is24Hour);
  return hourCycle === undefined ? {} : { hourCycle };
}
