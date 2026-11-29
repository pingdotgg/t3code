// rocc: expo-observe (crash/telemetry reporting to the T3 relay) is removed. This stub keeps the
// module surface so callers (index.ts, diagnostics settings) are unchanged; nothing is reported.
export const crashReportingAvailable = false;

export async function setCrashReportsEnabled(_enabled: boolean) {}
