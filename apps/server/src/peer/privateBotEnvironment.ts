import { TeamRelayIdentity } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";

// Access level and machine labels cannot establish ownership. A provisioner pins
// one private environment in managed policy. Sign-out and account switches invalidate it.
export const privateBotBinding = Effect.gen(function* () {
  const policy = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const binding = Option.getOrUndefined(policy)?.document?.privateBotEnvironment;
  return binding;
});

export const privateEnvironment = Effect.gen(function* () {
  const binding = yield* privateBotBinding;
  if (!binding) return undefined;
  const relay = yield* Effect.serviceOption(TeamRelay.TeamRelay);
  if (Option.isNone(relay)) return undefined;
  const personId = yield* relay.value.call("teamrelay.whoami", []).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(TeamRelayIdentity)),
    Effect.map((identity) => identity.personId),
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  return personId === binding.ownerPersonId ? binding.environmentId : undefined;
});
