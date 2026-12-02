import {
  ServerSelfUpdateError,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

export class DesktopAppUpdate extends Context.Service<
  DesktopAppUpdate,
  {
    readonly available: boolean;
    readonly run: (
      reportProgress: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      trackSwitch?: DesktopTelemetryReceiver.DesktopTrackSwitch,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commit: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/desktopUpdate/DesktopAppUpdate") {}

const disabledError = new ServerSelfUpdateError({
  reason: "Auto-updates are disabled in mTalk.",
});

export const make = Effect.fn("desktopUpdate.desktopAppUpdate.make")(function () {
  return Effect.succeed(
    DesktopAppUpdate.of({
      available: false,
      run: Effect.fn("DesktopAppUpdate.run")(function () {
        return Effect.fail(disabledError);
      }),
      commit: Effect.fn("DesktopAppUpdate.commit")(function () {
        return Effect.fail(disabledError);
      }),
    }),
  );
});

export const layer = Layer.effect(DesktopAppUpdate, make());
