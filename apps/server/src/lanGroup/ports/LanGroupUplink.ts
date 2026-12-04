import type { LanGroupCommand, LanGroupCommandResult, LanGroupId } from "@t3tools/contracts";
import { LanGroupError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

/**
 * How code on this machine sends a command to a group as this machine's member: to the local
 * dispatcher for a group this machine hosts, or over the member link for a group it joined.
 * The AI line uses it to decide on and report jobs. The host line registers both routes when its
 * layer is built, which keeps the layers free of cycles. Owned by the contract: do not change.
 */
export type LanGroupCommandRoute = (
  groupId: LanGroupId,
  command: LanGroupCommand,
) => Effect.Effect<LanGroupCommandResult, LanGroupError>;

export class LanGroupUplink extends Context.Service<
  LanGroupUplink,
  {
    readonly send: LanGroupCommandRoute;
    /** Host line: commands for groups this machine hosts, sent as the owner's member. */
    readonly registerLocal: (
      isHosted: (groupId: LanGroupId) => Effect.Effect<boolean>,
      route: LanGroupCommandRoute,
    ) => Effect.Effect<void>;
    /** Host line: commands for groups this machine joined, sent over their member link. */
    readonly registerRemote: (route: LanGroupCommandRoute) => Effect.Effect<void>;
  }
>()("t3/lanGroup/ports/LanGroupUplink") {}

interface LocalRoute {
  readonly isHosted: (groupId: LanGroupId) => Effect.Effect<boolean>;
  readonly route: LanGroupCommandRoute;
}

const make = Effect.gen(function* () {
  const local = yield* Ref.make<LocalRoute | null>(null);
  const remote = yield* Ref.make<LanGroupCommandRoute | null>(null);

  const send = Effect.fn("LanGroupUplink.send")(function* (
    groupId: LanGroupId,
    command: LanGroupCommand,
  ) {
    const hosted = yield* Ref.get(local);
    if (hosted !== null && (yield* hosted.isHosted(groupId))) {
      return yield* hosted.route(groupId, command);
    }
    const route = yield* Ref.get(remote);
    if (route === null) {
      return yield* new LanGroupError({
        message: "The group connection is not ready yet.",
        code: "unreachable",
      });
    }
    return yield* route(groupId, command);
  });

  const registerLocal = Effect.fn("LanGroupUplink.registerLocal")(function* (
    isHosted: LocalRoute["isHosted"],
    route: LanGroupCommandRoute,
  ) {
    yield* Ref.set(local, { isHosted, route });
  });

  const registerRemote = Effect.fn("LanGroupUplink.registerRemote")(function* (
    route: LanGroupCommandRoute,
  ) {
    yield* Ref.set(remote, route);
  });

  return LanGroupUplink.of({ send, registerLocal, registerRemote });
});

export const layer = Layer.effect(LanGroupUplink, make);
