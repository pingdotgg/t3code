import * as Diagnostics from "@t3tools/client-runtime/server-diagnostics";
import type { ResourceTelemetryProcess } from "@t3tools/contracts/resourceTelemetry";
import { mSource } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { getFormattingLocale } from "../../i18n/runtime";

export function processIdentityKey(process: Pick<ResourceTelemetryProcess, "identity">): string {
  return `${process.identity.pid}:${process.identity.startTimeMs}`;
}

export function visibleResourceTelemetryProcesses(
  processes: ReadonlyArray<ResourceTelemetryProcess>,
  collapsed: ReadonlySet<string>,
): ReadonlyArray<ResourceTelemetryProcess> {
  const childrenByParent = new Map<number, ResourceTelemetryProcess[]>();
  for (const process of processes) {
    const children = childrenByParent.get(process.ppid) ?? [];
    children.push(process);
    childrenByParent.set(process.ppid, children);
  }

  const hidden = new Set<string>();
  const hideDescendants = (pid: number): void => {
    for (const child of childrenByParent.get(pid) ?? []) {
      // Depth 0 rows are their own roots, e.g. the server launched by Electron main.
      if (child.depth === 0) continue;
      const key = processIdentityKey(child);
      if (hidden.has(key)) continue;
      hidden.add(key);
      hideDescendants(child.identity.pid);
    }
  };
  for (const process of processes) {
    if (collapsed.has(processIdentityKey(process))) {
      hideDescendants(process.identity.pid);
    }
  }
  return processes.filter((process) => !hidden.has(processIdentityKey(process)));
}

export const formatCpuPercent = (value: number): string =>
  Diagnostics.formatCpuPercent(value, getFormattingLocale());

export const formatDurationSeconds = (value: number): string =>
  Diagnostics.formatDurationSeconds(value, getFormattingLocale());

export const formatDurationMicros = (value: number): string =>
  Diagnostics.formatDurationMicros(value, getFormattingLocale());

export const formatCpuTime = (seconds: number, resolve: MessageResolver = mSource): string =>
  Diagnostics.formatCpuTime(seconds, getFormattingLocale(), resolve);

export const formatHistoryWindowLabel = (
  windowMs: number,
  resolve: MessageResolver = mSource,
): string => Diagnostics.formatHistoryWindowLabel(windowMs, getFormattingLocale(), resolve);

export const formatSamplingStatus = (
  intervalMs: number,
  resolve: MessageResolver = mSource,
): string => Diagnostics.formatSamplingStatus(intervalMs, getFormattingLocale(), resolve);
