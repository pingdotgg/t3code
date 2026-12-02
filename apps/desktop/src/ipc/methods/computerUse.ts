import {
  ComputerUseApproveRequestInput,
  ComputerUseDenyRequestInput,
  ComputerUseMintExternalPairingResult,
  ComputerUsePermissionKind,
  ComputerUseSnapshot,
  ComputerUseWindowCandidate,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DesktopComputerUse, type Manager } from "../../computerUse/DesktopComputerUseManager.ts";
import { COMPUTER_USE_CHANNELS } from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class ComputerUseIpcError extends Schema.TaggedError<ComputerUseIpcError>()("ComputerUseIpcError", {
  message: Schema.String,
}) {}

function method<A, EncodedA, B, EncodedB>(
  name: Exclude<keyof typeof COMPUTER_USE_CHANNELS, "stateChanged">,
  payload: Schema.Codec<A, EncodedA>,
  result: Schema.Codec<B, EncodedB>,
  run: (manager: Manager, input: A) => B | Promise<B>,
) {
  return DesktopIpc.makeIpcMethod({
    channel: COMPUTER_USE_CHANNELS[name],
    payload,
    result,
    handler: Effect.fn(`desktop.ipc.computerUse.${name}`)(function* (input) {
      const manager = yield* DesktopComputerUse;
      return yield* Effect.tryPromise({
        try: async () => run(manager, input),
        catch: (cause) =>
          new ComputerUseIpcError({
            message: cause instanceof Error ? cause.message : "UNAVAILABLE_HOST",
          }),
      });
    }),
  });
}

export const methods = [
  method("getState", Schema.Void, ComputerUseSnapshot, (manager) => manager.getState()),
  method("setEnabled", Schema.Boolean, ComputerUseSnapshot, (manager, enabled) =>
    manager.setEnabled(enabled),
  ),
  method("refreshPermissions", Schema.Void, ComputerUseSnapshot, (manager) =>
    manager.refreshPermissions(),
  ),
  method("openPermissionSettings", ComputerUsePermissionKind, Schema.Void, (manager, kind) =>
    manager.openPermissionSettings(kind),
  ),
  method("listEligibleWindows", Schema.Void, Schema.Array(ComputerUseWindowCandidate), (manager) =>
    manager.listEligibleWindows(),
  ),
  method("approveRequest", ComputerUseApproveRequestInput, ComputerUseSnapshot, (manager, input) =>
    manager.approveRequest(input),
  ),
  method("denyRequest", ComputerUseDenyRequestInput, ComputerUseSnapshot, (manager, input) =>
    manager.denyRequest(input),
  ),
  method("stop", Schema.Void, ComputerUseSnapshot, (manager) => manager.stop()),
  method("mintExternalPairing", Schema.Void, ComputerUseMintExternalPairingResult, (manager) =>
    manager.mintExternalPairing(),
  ),
  method(
    "revokeExternalSession",
    TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    ComputerUseSnapshot,
    (manager, sessionId) => manager.revokeExternalSession(sessionId),
  ),
] as const;
