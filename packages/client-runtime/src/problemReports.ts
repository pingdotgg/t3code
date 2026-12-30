import type { ProblemReportSubmitResult } from "@t3tools/contracts/problemReports";
import type { ServerConfig } from "@t3tools/contracts/server";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const PROBLEM_REPORT_COPY = {
  settingTitle: msg("Problem reports"),
  settingDescription: msg(
    "Send crash and problem reports to TruSphere Work, where they are fixed.",
  ),
  reportTitle: msg("Report a problem"),
  tandemReportTitle: msg("Report a problem with Tandem"),
  tandemReportDescription: msg(
    "Adds what Tandem did in the last 15 minutes: steps, times and errors, never what you said.",
  ),
  turnOnHint: msg("Turn on Problem reports to send one."),
  notePlaceholder: msg("What went wrong? What were you doing?"),
  send: msg("Send"),
  openItem: msg("Open in TruSphere"),
};

/**
 * Whether a server adds Tandem's timeline to a report. Older servers take reports without it; the
 * ones that have it always say whether they collect.
 */
export const takesTandemReports = (
  config: Pick<ServerConfig, "environment" | "observability"> | null | undefined,
): boolean =>
  config?.environment.capabilities.problemReports === true &&
  config.observability.tandemTelemetry !== undefined;

/** "hidden" on servers too old to take reports. */
export function problemReportRowState(
  capability: boolean | undefined,
  enabled: boolean,
): "hidden" | "off" | "ready" {
  if (capability !== true) return "hidden";
  return enabled ? "ready" : "off";
}

export function problemReportSentMessage(
  result: Pick<ProblemReportSubmitResult, "itemKey">,
  resolve: M = mSource,
): string {
  return resolve(msg`Sent as ${{ itemKey: result.itemKey }}`);
}

export function problemReportFailureMessage(failure: unknown, resolve: M = mSource): string {
  return failure instanceof Error
    ? failure.message
    : resolve(msg("The report could not be sent. Try again."));
}
