import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerProcessDiagnosticsEntry,
  ServerProcessDiagnosticsResult,
  ServerSignalProcessResult,
} from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import { type M, mSource, msg } from "gt-i18n";

import { firstSentence } from "../providerPageText.ts";
import { formatBytes, formatCpuPercent } from "./format.ts";
import { formatProcessName, isStaleProcessSignalMessage } from "./processes.ts";
import { type DiagnosticsReading, readingProblem } from "./readings.ts";
import { type DiagnosticsRow, type DiagnosticsText, SOURCE_TEXT } from "./rows.ts";

type ProcessReading = DiagnosticsReading<ServerProcessDiagnosticsResult>;

export const loadLabel = (cpuPercent: number, bytes: number, { locale }: DiagnosticsText): string =>
  `${formatCpuPercent(cpuPercent, locale)}% · ${formatBytes(bytes, locale)}`;

/** How busy each environment is with what its server started. */
export interface EnvironmentLoadRow extends DiagnosticsRow {
  readonly environmentId: EnvironmentId;
  /** Whether the environment answered, so its resources can be opened. */
  readonly readable: boolean;
}

export function environmentLoadRows(
  readings: ReadonlyArray<ProcessReading>,
  text: DiagnosticsText = SOURCE_TEXT,
): ReadonlyArray<EnvironmentLoadRow> {
  const { resolve } = text;
  return readings.map((reading) => {
    const { environmentId, data } = reading;
    const problem =
      readingProblem(reading, resolve) ??
      (data === null ? null : (Option.getOrNull(data.error)?.message ?? null));
    return {
      key: environmentId,
      environmentId,
      title: readings.length === 1 ? resolve(msg("Resources")) : reading.label,
      readable: data !== null,
      ...(data === null
        ? reading.isPending
          ? { value: resolve(msg("Checking…")) }
          : {}
        : { value: loadLabel(data.totalCpuPercent, data.totalRssBytes, text) }),
      ...(problem === null
        ? {}
        : { line: firstSentence(problem), danger: reading.denied === null, detail: problem }),
    };
  });
}

/** One process, on the environment that runs it. */
export interface EnvironmentProcess {
  readonly environmentId: EnvironmentId;
  readonly environment: string;
  readonly name: string;
  readonly process: ServerProcessDiagnosticsEntry;
}

/** Every environment's processes, the busiest first. */
export function environmentProcesses(
  readings: ReadonlyArray<ProcessReading>,
): ReadonlyArray<EnvironmentProcess> {
  return readings
    .flatMap(({ environmentId, label, data }) =>
      (data?.processes ?? []).map((process) => ({
        environmentId,
        environment: label,
        name: formatProcessName(process),
        process,
      })),
    )
    .sort(
      (left, right) =>
        right.process.cpuPercent - left.process.cpuPercent ||
        right.process.rssBytes - left.process.rssBytes,
    );
}

/** A pid is used again after its process exits, so the start time belongs to its identity. */
export const processKey = (
  environmentId: EnvironmentId,
  process: { readonly pid: number; readonly startTimeMs: number },
): string => `${environmentId}:${process.pid}:${process.startTimeMs}`;

export function processRow(
  { environmentId, environment, name, process }: EnvironmentProcess,
  several: boolean,
  text: DiagnosticsText = SOURCE_TEXT,
): DiagnosticsRow {
  return {
    key: processKey(environmentId, process),
    title: name,
    value: loadLabel(process.cpuPercent, process.rssBytes, text),
    line: several ? `${environment} · PID ${process.pid}` : `PID ${process.pid}`,
  };
}

export function processDetailRows(
  { environment, name, process }: EnvironmentProcess,
  { resolve, locale }: DiagnosticsText = SOURCE_TEXT,
): ReadonlyArray<DiagnosticsRow> {
  return [
    { key: "environment", title: resolve(msg("Environment")), value: environment },
    {
      key: "cpu",
      title: resolve(msg("CPU")),
      value: `${formatCpuPercent(process.cpuPercent, locale)}%`,
    },
    {
      key: "memory",
      title: resolve(msg("Memory")),
      value: formatBytes(process.rssBytes, locale),
    },
    { key: "running", title: resolve(msg("Running for")), value: process.elapsed },
    {
      key: "children",
      title: resolve(msg("Child processes")),
      value: String(process.childPids.length),
    },
    { key: "pid", title: resolve(msg("PID")), value: String(process.pid) },
    // Current servers send only the name, which the page's title shows.
    ...(process.command === name
      ? []
      : [
          {
            key: "command",
            title: resolve(msg("Command")),
            line: process.command,
            detail: process.command,
            copy: { label: resolve(msg("Copy command")), text: process.command },
          },
        ]),
  ];
}

/** What came of asking a process to stop. Null when the environment passed it on. */
export function processSignalProblem(
  result: ServerSignalProcessResult,
  resolve: M = mSource,
): { readonly exited: boolean; readonly reason: string } | null {
  if (result.signaled) return null;
  const message = Option.getOrUndefined(result.message);
  return {
    exited: isStaleProcessSignalMessage(message),
    reason: message ?? resolve(msg`Failed to send ${{ signal: result.signal }}.`),
  };
}
