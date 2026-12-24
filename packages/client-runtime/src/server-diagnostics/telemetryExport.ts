import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OtlpEndpointCheckResult,
  OtlpSignal,
  ServerConfig,
  ServerObservability,
} from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import { detailLines, type DiagnosticsRow } from "./rows.ts";

export const TELEMETRY_SIGNALS = [
  {
    key: "otlpTracesUrl",
    sourceKey: "otlpTracesSource",
    variableKey: "otlpTracesVariable",
    label: msg("Traces endpoint"),
    shortLabel: msg("Traces"),
    signal: "traces",
  },
  {
    key: "otlpMetricsUrl",
    sourceKey: "otlpMetricsSource",
    variableKey: "otlpMetricsVariable",
    label: msg("Metrics endpoint"),
    shortLabel: msg("Metrics"),
    signal: "metrics",
  },
  {
    key: "otlpLogsUrl",
    sourceKey: "otlpLogsSource",
    variableKey: "otlpLogsVariable",
    label: msg("Logs endpoint"),
    shortLabel: msg({ context: "noun, log records sent to a receiver" })`Logs`,
    signal: "logs",
  },
] as const satisfies ReadonlyArray<{
  readonly key: keyof ServerSettings["observability"];
  readonly sourceKey: keyof ServerObservability;
  readonly variableKey: keyof ServerObservability;
  readonly label: string | Msg;
  readonly shortLabel: string | Msg;
  readonly signal: OtlpSignal;
}>;

export type TelemetrySignal = (typeof TELEMETRY_SIGNALS)[number];
export type TelemetrySignalKey = TelemetrySignal["key"];

const OVERRIDE_LABELS = {
  environment: msg("Set by environment"),
  bootstrap: msg("Set by desktop"),
} as const;

/** What decides an endpoint in place of the saved setting, if anything does. */
export function runningTelemetryOverride(
  running: ServerObservability | undefined,
  { key, sourceKey, variableKey }: TelemetrySignal,
  resolve: M = mSource,
) {
  const url = running?.[key];
  const source = running?.[sourceKey];
  if (url === undefined || (source !== "environment" && source !== "bootstrap")) return undefined;
  return { url, label: resolve(OVERRIDE_LABELS[source]), variable: running?.[variableKey] };
}

/** `result` is null while the environment is still trying the endpoint. */
export interface TelemetryEndpointCheck {
  readonly url: string;
  readonly result: OtlpEndpointCheckResult | null;
}

export const isHttpUrl = (url: string) => /^https?:\/\/[^\s/?#]/i.test(url);

export function telemetryEndpointStatus(
  url: string,
  check: TelemetryEndpointCheck | undefined,
  resolve: M = mSource,
): {
  readonly label: string;
  /** Without what only the details need, for a narrow row. */
  readonly short?: string;
  readonly tone: "neutral" | "pending" | "connected" | "failed";
} {
  if (url === "") {
    return { label: resolve(msg({ context: "export disabled" })`Off`), tone: "neutral" };
  }
  if (check?.url !== url) return { label: resolve(msg("Not checked")), tone: "neutral" };
  const { result } = check;
  if (result === null) return { label: resolve(msg("Checking…")), tone: "pending" };
  switch (result._tag) {
    case "Accepted":
      return {
        label: resolve(msg`Connected · ${{ ms: Math.round(result.latencyMs) }} ms`),
        short: resolve(msg("Connected")),
        tone: "connected",
      };
    case "Rejected":
      return {
        label: resolve(msg`Rejected · HTTP ${{ status: result.status }}`),
        short: resolve(msg({ context: "a receiver refused the data" })`Rejected`),
        tone: "failed",
      };
    case "Unreachable":
      return {
        label: result.timedOut ? resolve(msg("Timed out")) : resolve(msg("Unreachable")),
        tone: "failed",
      };
  }
}

/** One environment the export form writes to. */
export interface TelemetryExportMember {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: Pick<ServerSettings, "observability">;
  readonly running: ServerConfig["observability"] | undefined;
  /** Whether it can be asked to try an endpoint. */
  readonly canCheck: boolean;
}

/** Only what was changed, so saving leaves what differs between environments alone. */
export type TelemetryExportDraft = Partial<Record<TelemetrySignalKey, string>>;

export type TelemetryExportChecks = ReadonlyMap<string, TelemetryEndpointCheck>;

export const telemetryCheckKey = (environmentId: EnvironmentId, key: TelemetrySignalKey): string =>
  `${environmentId}:${key}`;

/** The saved endpoint every environment shares, or null when they differ. */
export function sharedTelemetryUrl(
  members: ReadonlyArray<TelemetryExportMember>,
  key: TelemetrySignalKey,
): string | null {
  const [first = "", ...others] = members.map(({ settings }) => settings.observability[key]);
  return others.every((url) => url === first) ? first : null;
}

export function editTelemetryDraft(
  members: ReadonlyArray<TelemetryExportMember>,
  draft: TelemetryExportDraft,
  key: TelemetrySignalKey,
  value: string,
): TelemetryExportDraft {
  const next = { ...draft, [key]: value };
  // A restored value is no change, so a later save can't overwrite another client's.
  if (value.trim() === sharedTelemetryUrl(members, key)) delete next[key];
  return next;
}

/** What is wrong with a draft, or null. */
export function telemetryDraftProblem(
  draft: TelemetryExportDraft,
  resolve: M = mSource,
): string | null {
  return Object.values(draft).every((url) => url.trim() === "" || isHttpUrl(url.trim()))
    ? null
    : resolve(msg("Enter an HTTP or HTTPS endpoint, or leave empty to disable export."));
}

export const telemetryDraftPatch = (draft: TelemetryExportDraft): ServerSettingsPatch => ({
  observability: Object.fromEntries(Object.entries(draft).map(([key, url]) => [key, url.trim()])),
});

/** The endpoint an environment would send to: its override, the draft, or what it saved. */
function effectiveUrl(
  member: TelemetryExportMember,
  signal: TelemetrySignal,
  draft: TelemetryExportDraft,
): string {
  return (
    runningTelemetryOverride(member.running, signal)?.url ??
    draft[signal.key]?.trim() ??
    member.settings.observability[signal.key]
  );
}

export function telemetryChecksToRun(
  members: ReadonlyArray<TelemetryExportMember>,
  draft: TelemetryExportDraft,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly key: TelemetrySignalKey;
  readonly signal: OtlpSignal;
  readonly url: string;
}> {
  return members.flatMap((member) =>
    member.canCheck
      ? TELEMETRY_SIGNALS.flatMap((signal) => {
          const url = effectiveUrl(member, signal, draft);
          return isHttpUrl(url)
            ? [{ environmentId: member.environmentId, key: signal.key, signal: signal.signal, url }]
            : [];
        })
      : [],
  );
}

/** How each kind of telemetry is doing, over every environment in scope. */
export function telemetryStatusRows(
  members: ReadonlyArray<TelemetryExportMember>,
  draft: TelemetryExportDraft,
  checks: TelemetryExportChecks,
  resolve: M = mSource,
): ReadonlyArray<DiagnosticsRow> {
  return TELEMETRY_SIGNALS.map((signal) => {
    const states = members.map((member) => {
      const { environmentId, label, running, settings, canCheck } = member;
      const url = effectiveUrl(member, signal, draft);
      const override = runningTelemetryOverride(running, signal, resolve);
      const check = checks.get(telemetryCheckKey(environmentId, signal.key));
      const status = telemetryEndpointStatus(url, check, resolve);
      // Without a check, whether it is on is all there is to say.
      const text =
        canCheck || url === "" ? status.label : resolve(msg({ context: "export enabled" })`On`);
      const runningUrl = running?.[signal.key] ?? "";
      const differs = settings.observability[signal.key] !== runningUrl;
      return {
        label,
        text: canCheck && status.short !== undefined ? status.short : text,
        failed: status.tone === "failed",
        override,
        detail: detailLines([
          [resolve(msg("Status")), text],
          [resolve(msg("Endpoint")), url],
          [
            resolve(msg({ context: "the export endpoint the server uses now" })`Running`),
            differs || override ? runningUrl || resolve(msg("Disabled")) : null,
          ],
          [resolve(msg("Set by")), override?.variable ?? override?.label],
        ]),
      };
    });
    const texts = new Set(states.map(({ text }) => text));
    const failed = states.filter((state) => state.failed);
    const line =
      failed.length > 0 && members.length > 1
        ? failed.map(({ label }) => label).join(", ")
        : states.find(({ override }) => override)?.override?.label;
    const summary =
      failed.length > 0 && failed.length < states.length
        ? resolve(msg`${{ failed: failed.length }} of ${{ total: states.length }} failed`)
        : texts.size === 1
          ? [...texts][0]!
          : failed.length > 0
            ? resolve(msg("Failed"))
            : states.every(({ text }) => text !== resolve(msg("Checking…")))
              ? resolve(msg("Mixed"))
              : resolve(msg("Checking…"));
    return {
      key: signal.key,
      title: resolve(signal.shortLabel),
      value: summary,
      ...(line === undefined ? {} : { line }),
      ...(failed.length > 0 ? { danger: true } : {}),
      detail: states
        .map(({ label, detail }) => (members.length > 1 ? `${label}\n${detail}` : detail))
        .join("\n\n"),
    };
  });
}
