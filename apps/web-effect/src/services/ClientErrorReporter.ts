import {
  clientErrorReportAllowed,
  describeClientError,
  makeClientErrorDedupe,
} from "@t3tools/client-runtime/client-error-report";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerTelemetryStatus } from "@t3tools/contracts/server";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { DesktopBridgeRef } from "../lib/desktop.ts";
import { ClientErrors } from "./ClientErrors.ts";
import * as Environments from "./Environments.ts";
import { SettingsCoreApi } from "./SettingsCoreApi.ts";

/**
 * apps/web's client error reporting: each uncaught error goes to the primary host as its class
 * and app frames, never its message, while this device and that host are both at Full.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const errors = yield* ClientErrors;
    const environments = yield* Environments.Environments;
    const servers = yield* EnvironmentServers.EnvironmentServers;
    const settings = yield* SettingsCoreApi;
    const runtime = (yield* DesktopBridgeRef) === undefined ? "web" : "desktop";

    // Read as each error arrives; nothing is sent until both have loaded.
    let deviceTier: TelemetryTier | null = null;
    let primary: EnvironmentId | null = null;
    let hostStatus: ServerTelemetryStatus | undefined;
    yield* settings.clientSettings.pipe(
      Stream.runForEach((client) => Effect.sync(() => void (deviceTier = client.telemetryTier))),
      Effect.forkScoped,
    );
    yield* environments.primaryId.pipe(
      Effect.flatMap((environmentId) =>
        Effect.sync(() => void (primary = environmentId)).pipe(
          Effect.andThen(
            servers
              .config(environmentId)
              .pipe(
                Stream.runForEach((config) =>
                  Effect.sync(() => void (hostStatus = config?.observability.telemetry)),
                ),
              ),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    const isNew = makeClientErrorDedupe();
    yield* errors.errors.pipe(
      Stream.runForEach(({ source, error }) => {
        const environmentId = primary;
        if (environmentId === null || !clientErrorReportAllowed(deviceTier, hostStatus)) {
          return Effect.void;
        }
        const described = describeClientError(error);
        if (described === undefined || !isNew(source, described)) return Effect.void;
        return environments.rpc(environmentId).client.pipe(
          Effect.flatMap((client) =>
            client[WS_METHODS.serverReportClientError]({ runtime, source, ...described }),
          ),
          Effect.withSpan("ClientErrorReporter.report"),
          // A report that cannot leave is dropped, as apps/web's is.
          Effect.ignoreCause,
          Effect.forkScoped,
          Effect.asVoid,
        );
      }),
      Effect.forkScoped,
    );
  }),
);
