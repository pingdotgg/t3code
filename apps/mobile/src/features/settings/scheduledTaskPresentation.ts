import { msg, plural, part, select } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const INTERVAL_UNITS = [
  [
    7 * DAY,
    msg("Every week"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} week`,
          other: part`${{ count }} weeks`,
        },
      )}`,
  ],
  [
    DAY,
    msg("Every day"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} day`,
          other: part`${{ count }} days`,
        },
      )}`,
  ],
  [
    HOUR,
    msg("Every hour"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} hour`,
          other: part`${{ count }} hours`,
        },
      )}`,
  ],
  [
    MINUTE,
    msg("Every minute"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} minute`,
          other: part`${{ count }} minutes`,
        },
      )}`,
  ],
  [
    1_000,
    msg("Every second"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} second`,
          other: part`${{ count }} seconds`,
        },
      )}`,
  ],
  [
    1,
    msg("Every millisecond"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} millisecond`,
          other: part`${{ count }} milliseconds`,
        },
      )}`,
  ],
] as const;

export function formatScheduledTaskInterval(
  everyMs: number,
  window?: {
    readonly start: string;
    readonly end: string;
    readonly weekdays?: ReadonlyArray<number>;
  },
  resolve: MessageResolver = m,
  locale: string = "en",
): string {
  const interval = formatInterval(everyMs, resolve);
  if (!window) return interval;
  const minutes = everyMs / MINUTE;
  const cadence =
    everyMs % MINUTE === 0 && minutes >= 1
      ? resolve(msg("Every {minutes} min", { minutes }))
      : interval;
  const selected = new Set(window.weekdays ?? []);
  const days =
    selected.size === 0 || selected.size === 7
      ? resolve(msg("every day"))
      : selected.size === 5 && [1, 2, 3, 4, 5].every((day) => selected.has(day))
        ? [1, 5]
            .map((day) =>
              new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
                Date.UTC(2024, 0, 7 + day),
              ),
            )
            .join("–")
        : [1, 2, 3, 4, 5, 6, 0]
            .filter((day) => selected.has(day))
            .map((day) =>
              new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
                Date.UTC(2024, 0, 7 + day),
              ),
            )
            .join(", ");
  return resolve(
    msg("{interval}, {days} {start}–{end}", {
      interval: cadence,
      days,
      start: window.start,
      end: window.end,
    }),
  );
}

function formatInterval(everyMs: number, resolve: MessageResolver): string {
  let remaining = everyMs;
  const parts: string[] = [];
  for (const [size, every, amount] of INTERVAL_UNITS) {
    const count = Math.floor(remaining / size);
    if (count === 0) continue;
    if (count === 1 && remaining === everyMs && remaining === size) return resolve(every);
    parts.push(resolve(amount({ count })));
    remaining %= size;
  }
  return resolve(msg`Every ${{ duration: parts.join(" ") }}`);
}

function localCalendarDay(date: Date): number {
  // Compare calendar days, not 24-hour spans: DST days can have 23 or 25 hours.
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

const WEEKDAY_KEYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export function formatNextScheduledTaskRun(
  nextRunAt: string,
  now: number,
  resolve: MessageResolver = m,
): string {
  const next = new Date(nextRunAt);
  const current = new Date(now);
  const remaining = next.getTime() - now;
  if (!Number.isFinite(remaining)) return resolve(msg("Next run unavailable"));
  if (remaining <= 0) return resolve(msg("Next run due"));

  const days = localCalendarDay(next) - localCalendarDay(current);
  if (days === 0) {
    if (remaining < MINUTE) return resolve(msg("Next run in less than a minute"));
    const minutes = Math.round(remaining / MINUTE);
    if (minutes < 60) {
      return resolve(
        msg`${plural(
          { count: minutes },
          {
            one: part`Next run in ${{ count: minutes }} minute`,
            other: part`Next run in ${{ count: minutes }} minutes`,
          },
        )}`,
      );
    }
    return resolve(
      msg`${plural(
        { count: Math.round(remaining / HOUR) },
        {
          one: part`Next run in ${{ count: Math.round(remaining / HOUR) }} hour`,
          other: part`Next run in ${{ count: Math.round(remaining / HOUR) }} hours`,
        },
      )}`,
    );
  }

  const time = next.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days === 1) return resolve(msg`Next run tomorrow at ${{ time }}`);
  if (days <= 7) {
    return resolve(
      msg`${select(
        { day: WEEKDAY_KEYS[next.getDay()] ?? "saturday" },
        {
          sunday: part`Next run next Sunday at ${{ time }}`,
          monday: part`Next run next Monday at ${{ time }}`,
          tuesday: part`Next run next Tuesday at ${{ time }}`,
          wednesday: part`Next run next Wednesday at ${{ time }}`,
          thursday: part`Next run next Thursday at ${{ time }}`,
          friday: part`Next run next Friday at ${{ time }}`,
          other: part`Next run next Saturday at ${{ time }}`,
        },
      )}`,
    );
  }
  const date = next.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(next.getFullYear() !== current.getFullYear() ? { year: "numeric" as const } : {}),
  });
  return resolve(msg`Next run ${{ date }} at ${{ time }}`);
}
