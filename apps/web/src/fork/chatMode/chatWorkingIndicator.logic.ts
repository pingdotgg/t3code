import { toServerClock } from "@t3tools/client-runtime/clock";
import type { ThreadRunSummary, ThreadRuntimeSummary } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { isLatestRunSettled } from "../../session-logic";

export const WORKING_INDICATOR_RESERVE_PX = 28;

export type IndicatorRun = Pick<ThreadRunSummary, "runId" | "startedAt" | "completedAt" | "status">;
export type IndicatorRuntime = Pick<ThreadRuntimeSummary, "status" | "activeRunId">;

export function showsWorkingIndicator(input: {
  readonly chatMode: boolean;
  readonly working: boolean;
  readonly localSendPending: boolean;
  readonly activityRun: IndicatorRun | null;
  readonly runtime: IndicatorRuntime | null;
}): boolean {
  if (!input.chatMode || !input.working) return false;
  if (input.localSendPending) return true;
  const run = isLatestRunSettled(input.activityRun, input.runtime) ? null : input.activityRun;
  if (run?.status === "queued") return false;
  return true;
}

export function scrollToEndBottom(clearance: number, composerInset: number, reserve: number) {
  return reserve === 0 ? clearance + 4 : composerInset + 4 + reserve;
}

export function workingDurationText(
  startIso: string,
  environmentId: EnvironmentId,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  const startedAtMs = Date.parse(startIso);
  const seconds = Number.isFinite(startedAtMs)
    ? Math.max(0, Math.floor((toServerClock(environmentId, nowMs) - startedAtMs) / 1000))
    : 0;
  return seconds < 60 ? resolve(msg`${{ seconds }}s`) : formatDuration(seconds * 1000, resolve);
}

export function workingForText(
  startIso: string,
  environmentId: EnvironmentId,
  nowMs: number,
  format: (duration: string) => string = (duration) => `Working for ${duration}`,
  resolve: MessageResolver = m,
): string {
  return format(workingDurationText(startIso, environmentId, nowMs, resolve));
}

export function chatWorkingReservePx(chatMode: boolean): number {
  return chatMode ? WORKING_INDICATOR_RESERVE_PX : 0;
}
