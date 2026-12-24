import type {
  ServerTraceDiagnosticsFailureSummary,
  ServerTraceDiagnosticsResult,
  ServerTraceDiagnosticsSpanSummary,
} from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { firstSentence } from "../providerPageText.ts";
import { formatRelativeElapsed } from "../relativeTime.ts";
import { formatDiagnosticsDuration, formatFixed } from "./format.ts";
import { type DiagnosticsReading, readingProblem } from "./readings.ts";
import {
  detailLines,
  type DiagnosticsRow,
  type DiagnosticsSection,
  type DiagnosticsText,
  SOURCE_TEXT,
} from "./rows.ts";

type TraceReading = DiagnosticsReading<ServerTraceDiagnosticsResult>;

const newestFirst =
  <A>(at: (item: A) => DateTime.Utc) =>
  (left: A, right: A) =>
    DateTime.toEpochMillis(at(right)) - DateTime.toEpochMillis(at(left));

/** The same failure on several environments counts once, dated by its latest. */
function mergeFailures(
  failures: ReadonlyArray<
    ServerTraceDiagnosticsFailureSummary & {
      readonly environment: string;
      readonly readAt: DateTime.Utc;
    }
  >,
) {
  const merged = new Map<string, (typeof failures)[number]>();
  for (const failure of failures) {
    const key = JSON.stringify([failure.name, failure.cause]);
    const other = merged.get(key);
    if (other === undefined) {
      merged.set(key, failure);
      continue;
    }
    const latest =
      newestFirst<typeof failure>(({ lastSeenAt }) => lastSeenAt)(other, failure) > 0
        ? failure
        : other;
    merged.set(key, {
      ...latest,
      count: other.count + failure.count,
      environment: `${other.environment}, ${failure.environment}`,
    });
  }
  return [...merged.values()].sort((left, right) => right.count - left.count);
}

function mergeSpans(spans: ReadonlyArray<ServerTraceDiagnosticsSpanSummary>) {
  const merged = new Map<string, ServerTraceDiagnosticsSpanSummary>();
  for (const span of spans) {
    const other = merged.get(span.name);
    if (other === undefined) {
      merged.set(span.name, span);
      continue;
    }
    const count = other.count + span.count;
    const totalDurationMs = other.totalDurationMs + span.totalDurationMs;
    merged.set(span.name, {
      name: span.name,
      count,
      failureCount: other.failureCount + span.failureCount,
      totalDurationMs,
      averageDurationMs: count === 0 ? 0 : totalDurationMs / count,
      maxDurationMs: Math.max(other.maxDurationMs, span.maxDurationMs),
    });
  }
  return [...merged.values()].sort((left, right) => right.count - left.count);
}

/** What the trace files of every environment say, each list merged over all of them. */
export function traceSections(
  readings: ReadonlyArray<TraceReading>,
  { resolve, locale }: DiagnosticsText = SOURCE_TEXT,
): ReadonlyArray<DiagnosticsSection> {
  const several = readings.length > 1;
  const answered = readings.flatMap(({ label, data }) =>
    data === null ? [] : [{ environment: label, data }],
  );
  const every = <A>(items: (data: ServerTraceDiagnosticsResult) => ReadonlyArray<A>) =>
    answered.flatMap(({ environment, data }) =>
      items(data).map((item) => ({ ...item, environment, readAt: data.readAt })),
    );
  const total = (count: (data: ServerTraceDiagnosticsResult) => number) =>
    answered.reduce((sum, { data }) => sum + count(data), 0);
  // Counted from the environment's own clock, as of when it read its files.
  const ago = (at: DateTime.Utc, readAt: DateTime.Utc) =>
    formatRelativeElapsed(
      Math.max(0, DateTime.toEpochMillis(readAt) - DateTime.toEpochMillis(at)),
      resolve,
    ).label;
  const duration = (value: number) => formatDiagnosticsDuration(value, locale);
  const count = (value: number) => formatFixed(value, 0, locale);
  const where = (environment: string, text?: string) =>
    [several ? environment : null, text ? firstSentence(text) : null].filter(Boolean).join(" · ");
  const copy = (traceId: string) => ({ label: resolve(msg("Copy trace ID")), text: traceId });
  const environmentLine = (environment: string) =>
    [resolve(msg("Environment")), environment] as const;
  const traceLine = (traceId: string) => [resolve(msg("Trace")), traceId] as const;
  const line = (text: string) => (text === "" ? {} : { line: text });

  const problems = readings.flatMap((reading): DiagnosticsRow[] => {
    const problem = readingProblem(reading, resolve);
    const failed = reading.data === null ? undefined : Option.getOrUndefined(reading.data.error);
    const partial =
      reading.data !== null && Option.getOrElse(reading.data.partialFailure, () => false);
    const reason =
      problem ??
      (failed === undefined
        ? null
        : partial
          ? resolve(
              msg`Some trace files could not be read, so diagnostics may be incomplete. ${{ message: failed.message }}`,
            )
          : failed.message);
    if (reason === null) return [];
    return [
      {
        key: `problem:${reading.environmentId}`,
        title: reading.label,
        machine: reading.machine,
        line: firstSentence(reason),
        danger: reading.denied === null && !partial,
        detail: reason,
      },
    ];
  });
  if (answered.length === 0) {
    return problems.length === 0
      ? []
      : [{ key: "summary", title: resolve(msg("Summary")), rows: problems }];
  }

  const slowThreshold = Math.max(...answered.map(({ data }) => data.slowSpanThresholdMs));
  const parseErrors = total((data) => data.parseErrorCount);
  return [
    {
      key: "summary",
      title: resolve(msg("Summary")),
      rows: [
        {
          key: "spans",
          title: resolve(msg("Spans")),
          value: count(total((data) => data.recordCount)),
        },
        {
          key: "failures",
          title: resolve(msg("Failures")),
          value: count(total((data) => data.failureCount)),
        },
        {
          key: "slow",
          title: resolve(msg("Slow spans")),
          value: count(total((data) => data.slowSpanCount)),
          line: resolve(msg`${{ duration: duration(slowThreshold) }} or longer`),
        },
        ...(parseErrors === 0
          ? []
          : [
              {
                key: "parse-errors",
                title: resolve(msg("Parse errors")),
                value: count(parseErrors),
              },
            ]),
        ...problems,
      ],
    },
    {
      key: "latest-failures",
      title: resolve(msg("Latest failures")),
      empty: resolve(msg("No failed spans found.")),
      rows: every((data) => data.latestFailures)
        .sort(newestFirst(({ endedAt }) => endedAt))
        .map((failure) => ({
          key: `${failure.traceId}:${failure.spanId}`,
          title: failure.name,
          value: ago(failure.endedAt, failure.readAt),
          ...line(where(failure.environment, failure.cause)),
          detail: detailLines([
            [resolve(msg("Cause")), failure.cause],
            [resolve(msg("Duration")), duration(failure.durationMs)],
            environmentLine(failure.environment),
            traceLine(failure.traceId),
          ]),
          copy: copy(failure.traceId),
        })),
    },
    {
      key: "common-failures",
      title: resolve(msg("Most common failures")),
      empty: resolve(msg("No repeated failures found.")),
      rows: mergeFailures(every((data) => data.commonFailures)).map((failure) => ({
        key: JSON.stringify([failure.name, failure.cause]),
        title: failure.name,
        value: `${count(failure.count)}×`,
        line: firstSentence(failure.cause),
        detail: detailLines([
          [resolve(msg("Cause")), failure.cause],
          [resolve(msg("Last seen")), ago(failure.lastSeenAt, failure.readAt)],
          environmentLine(failure.environment),
          traceLine(failure.traceId),
        ]),
        copy: copy(failure.traceId),
      })),
    },
    {
      key: "slowest",
      title: resolve(msg("Slowest spans")),
      empty: resolve(msg("No spans found.")),
      rows: every((data) => data.slowestSpans)
        .sort((left, right) => right.durationMs - left.durationMs)
        .map((span) => ({
          key: `${span.traceId}:${span.spanId}`,
          title: span.name,
          value: duration(span.durationMs),
          ...line(where(span.environment, ago(span.endedAt, span.readAt))),
          detail: detailLines([
            [resolve(msg("Duration")), duration(span.durationMs)],
            [resolve(msg("Ended")), ago(span.endedAt, span.readAt)],
            environmentLine(span.environment),
            traceLine(span.traceId),
          ]),
          copy: copy(span.traceId),
        })),
    },
    {
      key: "logs",
      title: resolve(msg("Span logs")),
      empty: resolve(msg("No warnings or errors found.")),
      rows: every((data) => data.latestWarningAndErrorLogs)
        .sort(newestFirst(({ seenAt }) => seenAt))
        .map((event, index) => ({
          key: `${event.traceId}:${event.spanId}:${index}`,
          title: firstSentence(event.message),
          value: ago(event.seenAt, event.readAt),
          line: [event.level, several ? event.environment : event.spanName].join(" · "),
          detail: detailLines([
            [resolve(msg("Message")), event.message],
            [resolve(msg("Level")), event.level],
            [resolve(msg("Span")), event.spanName],
            environmentLine(event.environment),
            traceLine(event.traceId),
          ]),
          copy: copy(event.traceId),
        })),
    },
    {
      key: "top-spans",
      title: resolve(msg("Top span names")),
      empty: resolve(msg("No spans found.")),
      rows: mergeSpans(answered.flatMap(({ data }) => data.topSpansByCount)).map((span) => ({
        key: span.name,
        title: span.name,
        value: `${count(span.count)}×`,
        detail: detailLines([
          [resolve(msg("Count")), count(span.count)],
          [resolve(msg("Failures")), count(span.failureCount)],
          [resolve(msg("Average")), duration(span.averageDurationMs)],
          [resolve(msg("Max")), duration(span.maxDurationMs)],
        ]),
      })),
    },
  ];
}
