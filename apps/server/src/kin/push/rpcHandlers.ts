import { KinPushError, KinPushRpcs } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { KinServer } from "../KinServer.ts";
import { KinDesktopNotices } from "./KinDesktopNotices.ts";
import { KinPushDevices, personIn } from "./KinPushDevices.ts";
import { KinPushPresence } from "./KinPushPresence.ts";
import { KinPushSender } from "./KinPushSender.ts";

const group = RpcGroup.make(...KinPushRpcs);
const disabled = Effect.fail(
  new KinPushError({ reason: "disabled", message: "Avalon Flow is not running on this host." }),
);

export const makeKinPushHandlers = Effect.fn("makeKinPushHandlers")(function* (
  session: AuthenticatedSession,
) {
  const kin = yield* Effect.serviceOption(KinServer);
  const caller = Effect.gen(function* () {
    if (Option.isNone(kin) || Option.isNone(kin.value.services)) return yield* disabled;
    const services = kin.value.services.value;
    const people = yield* Context.get(services, KinIdentity).resolve(session);
    return {
      devices: Context.get(services, KinPushDevices),
      sender: Context.get(services, KinPushSender),
      presence: Context.get(services, KinPushPresence),
      caller: { session, people },
      services,
    };
  });
  return group.of({
    "kin.push.registerDevice": (input) =>
      caller.pipe(
        Effect.flatMap(({ devices, sender, caller }) =>
          devices.register(caller, input).pipe(
            Effect.map(({ deviceId }) => ({
              deviceId,
              sending: sender.statusFor(input.platform),
            })),
          ),
        ),
      ),
    "kin.push.unregisterDevice": (input) =>
      caller.pipe(Effect.flatMap(({ devices, caller }) => devices.unregister(caller, input))),
    // Only the caller's own topics are answered, each from what they may still see.
    "kin.push.reconcile": (input) =>
      caller.pipe(
        Effect.flatMap(({ sender, caller }) =>
          personIn(caller, input.orgId).pipe(
            Effect.flatMap((person) =>
              sender.reconcile(input.orgId, person.personId, input.topics),
            ),
          ),
        ),
      ),
    "kin.push.desktopNotices": (input) =>
      Stream.unwrap(
        caller.pipe(
          Effect.flatMap(({ services, caller }) =>
            personIn(caller, input.orgId).pipe(
              Effect.flatMap(({ personId }) =>
                Context.get(services, KinDesktopNotices).listen(
                  input.orgId,
                  personId,
                  session.sessionId,
                ),
              ),
            ),
          ),
          Effect.map(Stream.fromQueue),
        ),
      ),
    "kin.push.watch": (input) =>
      Stream.unwrap(
        caller.pipe(Effect.map(({ presence, caller }) => presence.watch(caller, input.chatId))),
      ),
  });
});
