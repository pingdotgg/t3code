import { WS_METHODS } from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import {
  processDiagnostics,
  processResourceHistory,
  resourceTelemetryHistory,
  resourceTelemetrySnapshot,
  traceDiagnostics,
} from "../fixtures/Diagnostics.ts";
import type { ServerContext } from "./Context.ts";

/** The machine's diagnostics as its server reads them (`fixtures/Diagnostics.ts`). */
export const install = (ctx: ServerContext) => {
  answer(ctx.host, WS_METHODS.serverGetProcessDiagnostics, () => processDiagnostics);
  answer(ctx.host, WS_METHODS.serverGetTraceDiagnostics, () => traceDiagnostics);
  answer(ctx.host, WS_METHODS.serverGetProcessResourceHistory, processResourceHistory);
  answer(ctx.host, WS_METHODS.serverGetResourceTelemetryHistory, resourceTelemetryHistory);
  subscription(ctx.host, WS_METHODS.subscribeResourceTelemetry, () => [resourceTelemetrySnapshot]);
};
