import type { GitHistoryCommit } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";
import { formatShortTimestamp, parseTimestampDate } from "~/timestampFormat";

export type GitTimeField = "committed" | "authored";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatGitTabularDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatGitClockTime(
  date: Date,
  timestampFormat: TimestampFormat,
  includeSeconds = false,
): string {
  const hours = date.getHours();
  const minutes = pad2(date.getMinutes());
  const seconds = includeSeconds ? `:${pad2(date.getSeconds())}` : "";

  if (timestampFormat === "24-hour") {
    return `${pad2(hours)}:${minutes}${seconds}`;
  }
  if (timestampFormat === "12-hour") {
    const period = hours >= 12 ? "PM" : "AM";
    const hour12 = hours % 12 === 0 ? 12 : hours % 12;
    return `${hour12}:${minutes}${seconds} ${period}`;
  }
  if (!includeSeconds) {
    return formatShortTimestamp(date.toISOString(), "locale");
  }
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function localCalendarDayIndex(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

export function formatGitCommitTimestamp(
  isoDate: string,
  options: {
    readonly timestampFormat: TimestampFormat;
    readonly smartDate: boolean;
    readonly nowMs?: number | undefined;
    readonly resolve?: MessageResolver | undefined;
  },
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const time = formatGitClockTime(date, options.timestampFormat, false);
  if (options.smartDate && options.nowMs !== undefined && Number.isFinite(options.nowMs)) {
    const resolve = options.resolve ?? m;
    const todayIndex = localCalendarDayIndex(new Date(options.nowMs));
    const targetIndex = localCalendarDayIndex(date);
    const diff = todayIndex - targetIndex;
    if (diff === 0) return resolve(msg("Today {time}", { time }));
    if (diff === 1) return resolve(msg("Yesterday {time}", { time }));
  }
  return `${formatGitTabularDate(date)} ${time}`;
}

export function formatGitExactSecondTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  return `${formatGitTabularDate(date)} ${formatGitClockTime(date, timestampFormat, true)}`;
}

export function formatGitCommitTimestampTooltip(
  commit: Pick<
    GitHistoryCommit,
    "author" | "authorEmail" | "authoredAt" | "committer" | "committerEmail" | "committedAt"
  >,
  timestampFormat: TimestampFormat,
  resolve: MessageResolver = m,
): string {
  const authored = formatGitExactSecondTimestamp(commit.authoredAt, timestampFormat);
  const committed = formatGitExactSecondTimestamp(commit.committedAt, timestampFormat);
  const authorLine = resolve(
    msg("Author: {name} <{email}> · {time}", {
      name: commit.author,
      email: commit.authorEmail,
      time: authored,
    }),
  );
  const committerLine = resolve(
    msg("Committer: {name} <{email}> · {time}", {
      name: commit.committer,
      email: commit.committerEmail,
      time: committed,
    }),
  );
  return `${authorLine}\n${committerLine}`;
}
