import type { ServerSignalProcessResult } from "@t3tools/contracts/server";
import { type DatabaseStorageStatus, type StorageCleanupReport } from "@t3tools/contracts/settings";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as Option from "effect/Option";

import {
  processDiagnostics,
  processResourceHistory,
  resourceTelemetryHistory,
  resourceTelemetrySnapshot,
  traceDiagnostics,
} from "../fixtures/Diagnostics.ts";
import type { ServerContext } from "./Context.ts";

export interface DiagnosticsOptions {
  /** The database's size and what compacting would reclaim; unknown unless set. */
  readonly databaseStorage?: DatabaseStorageStatus;
  /** The last storage cleanup's report; none has run unless set. */
  readonly storageCleanupReport?: StorageCleanupReport;
  /** Why the server refuses every signal; each is sent unless set. */
  readonly signalRefusal?: string;
}

/** The machine's diagnostics as its server reads them (`fixtures/Diagnostics.ts`). */
export const install = (ctx: ServerContext, options: DiagnosticsOptions = {}) => {
  answer(ctx.host, WS_METHODS.serverGetProcessDiagnostics, () => processDiagnostics);
  answer(ctx.host, WS_METHODS.serverGetTraceDiagnostics, () => traceDiagnostics);
  answer(ctx.host, WS_METHODS.serverGetProcessResourceHistory, processResourceHistory);
  answer(ctx.host, WS_METHODS.serverGetResourceTelemetryHistory, resourceTelemetryHistory);
  subscription(ctx.host, WS_METHODS.subscribeResourceTelemetry, () => [resourceTelemetrySnapshot]);
  answer(
    ctx.host,
    WS_METHODS.serverSignalProcess,
    ({ pid, signal }): ServerSignalProcessResult => ({
      pid,
      signal,
      signaled: options.signalRefusal === undefined,
      message: Option.fromUndefinedOr(options.signalRefusal),
    }),
  );

  // Storage cleanup has never run until a story asks for it, and finds nothing to remove.
  let cleanupReport: StorageCleanupReport | null = options.storageCleanupReport ?? null;
  const reports = subscription(ctx.host, WS_METHODS.serverGetStorageCleanupReport, () => [
    cleanupReport,
  ]);
  subscription(ctx.host, WS_METHODS.serverGetDatabaseStorage, () => [
    options.databaseStorage ?? null,
  ]);
  const cleanups = answer(ctx.host, WS_METHODS.serverRunStorageCleanup, () => {
    cleanupReport = {
      trigger: "manual",
      startedAt: CLEANUP_AT,
      finishedAt: CLEANUP_AT,
      entries: [],
      counts: { removed: 0, kept: 0, failed: 0 },
      omittedCount: 0,
      bytesFreed: 0,
    };
    reports.push([cleanupReport]);
    return cleanupReport;
  });
  // Client error reports, which the server takes without saying whether it kept them.
  const clientErrors = answer(ctx.host, WS_METHODS.serverReportClientError, () => true);
  return { cleanups, clientErrors };
};

const CLEANUP_AT = "2026-11-27T00:00:00.000Z";
