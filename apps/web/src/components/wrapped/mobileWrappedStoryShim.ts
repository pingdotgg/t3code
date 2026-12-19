const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function formatWrappedShortDate(day: string | null): string {
  if (!day) return "";
  const parts = day.split("-");
  const month = Number.parseInt(parts[1] ?? "", 10);
  const date = Number.parseInt(parts[2] ?? "", 10);
  const monthName = SHORT_MONTHS[month - 1];
  if (!monthName || !Number.isFinite(date)) return day;
  return `${monthName} ${date}`;
}
