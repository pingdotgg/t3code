import {
  clientErrorReportAllowed,
  describeClientError,
  makeClientErrorDedupe,
} from "@t3tools/client-runtime/client-error-report";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ClientErrorSource } from "@t3tools/contracts/server";

import { getClientTelemetryTier } from "~/cloud/publicConfig";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { primaryServerConfigAtom, serverEnvironment } from "~/state/server";

const isNew = makeClientErrorDedupe();

/** Reports an error to the primary host as its class and app frames, never its message. */
export function reportClientError(source: ClientErrorSource, error: unknown): void {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const status = appAtomRegistry.get(primaryServerConfigAtom)?.observability.telemetry;
  if (environmentId === null || !clientErrorReportAllowed(getClientTelemetryTier(), status)) {
    return;
  }
  const described = describeClientError(error);
  if (described === undefined || !isNew(source, described)) return;
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.reportClientError,
    {
      environmentId,
      input: { runtime: window.desktopBridge ? "desktop" : "web", source, ...described },
    },
    { reportFailure: false },
  );
}

/** Reports uncaught errors and unhandled rejections of this window. */
export function startClientErrorReporting(): void {
  window.addEventListener("error", (event) => reportClientError("window.error", event.error));
  window.addEventListener("unhandledrejection", (event) =>
    reportClientError("window.unhandledrejection", event.reason),
  );
}
