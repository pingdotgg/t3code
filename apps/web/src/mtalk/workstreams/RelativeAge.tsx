import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
export function RelativeAge({ time }: { time: string | number }) {
  const iso = typeof time === "number" ? new Date(time).toISOString() : time;
  const age = useRelativeTimeState(iso);
  return <time dateTime={iso}>{age.status === "relative" ? age.value : ""}</time>;
}
