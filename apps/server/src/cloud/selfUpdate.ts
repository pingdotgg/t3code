import {
  ServerSelfUpdateError,
  type ServerSelfUpdateCapability,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

export function resolveServerSelfUpdateCapability(_input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
}): ServerSelfUpdateCapability | null {
  return null;
}

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/cloud/selfUpdate/ServerSelfUpdate") {}

export const pruneRuntimesOnStart = Effect.fn("cloud.server_self_update.prune_on_start")(
  function (_input: { readonly baseDir: string; readonly managed: boolean }) {
    return Effect.succeed([] as ReadonlyArray<string>);
  },
);

export function trackSwitchBlockReason(_input: {
  readonly serverVersion: string;
  readonly targetVersion: string;
  readonly currentMigration: number;
  readonly targetMigration: number | undefined;
}): string | null {
  return "Auto-updates are disabled in mTalk.";
}

const disabledError = new ServerSelfUpdateError({
  reason: "Auto-updates are disabled in mTalk.",
});

export const make = () =>
  Effect.succeed(
    ServerSelfUpdate.of({
      update: Effect.fn("ServerSelfUpdate.update")(function () {
        return Effect.fail(disabledError);
      }),
      commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(function () {
        return Effect.fail(disabledError);
      }),
    }),
  );

export const layer = Layer.effect(ServerSelfUpdate, make());

export const updateProgressStream = (
  _selfUpdate: ServerSelfUpdate["Service"],
  _input: ServerSelfUpdateInput,
): Stream.Stream<ServerSelfUpdateProgressEvent, ServerSelfUpdateError> =>
  Stream.fail(disabledError);
