import { CloudEnvironmentLinkError } from "@t3tools/client-runtime/cloud-link";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { request, runStream } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { msg } from "gt-react";

import {
  finishRelayClientInstall,
  reportRelayClientInstallProgress,
  requestRelayClientInstallConfirmation,
} from "./relayClientInstallDialog";

const relayClientRpcError = (message: string) => (cause: unknown) =>
  CloudEnvironmentLinkError.of([message], { cause });

/** Installs the relay client on an environment that has none, once the user agrees. */
export const ensureRelayClientAvailable = Effect.fn("linkEnvironment.ensureRelayClientAvailable")(
  function* (
    environmentId: EnvironmentId,
  ): Effect.fn.Return<void, CloudEnvironmentLinkError, EnvironmentRegistry.EnvironmentRegistry> {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const status = yield* registry
      .run(environmentId, request(WS_METHODS.cloudGetRelayClientStatus, {}))
      .pipe(
        Effect.mapError(relayClientRpcError(msg("Could not check relay client availability."))),
      );
    if (status.status === "available") return;
    if (status.status === "unsupported") {
      return yield* CloudEnvironmentLinkError.of([
        msg`T3 Code cannot install the relay client automatically on ${{ platform: status.platform }}-${{ arch: status.arch }}.`,
      ]);
    }

    const confirmed = yield* Effect.tryPromise({
      try: () => requestRelayClientInstallConfirmation(status.version),
      catch: relayClientRpcError(msg("Could not confirm relay client installation.")),
    });
    if (!confirmed) {
      return yield* CloudEnvironmentLinkError.of([msg("Relay client installation was cancelled.")]);
    }

    const installed = yield* registry
      .runStream(
        environmentId,
        runStream(WS_METHODS.cloudInstallRelayClient, {}).pipe(
          Stream.tap((event) => Effect.sync(() => reportRelayClientInstallProgress(event))),
        ),
      )
      .pipe(
        Stream.runLast,
        Effect.mapError(relayClientRpcError(msg("Could not install the relay client."))),
        Effect.ensuring(Effect.sync(finishRelayClientInstall)),
      );
    if (Option.isNone(installed) || installed.value.type !== "complete") {
      return yield* CloudEnvironmentLinkError.of([
        msg("The relay client install completed without a final status."),
      ]);
    }
    const installedStatus = installed.value.status;
    if (installedStatus.status !== "available") {
      return yield* CloudEnvironmentLinkError.of([
        installedStatus.status === "unsupported"
          ? msg`T3 Code cannot install the relay client automatically on ${{ platform: installedStatus.platform }}-${{ arch: installedStatus.arch }}.`
          : msg("The relay client is still unavailable after installation."),
      ]);
    }
  },
);
