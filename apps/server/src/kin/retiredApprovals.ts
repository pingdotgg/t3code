import {
  KinApprovalError,
  KinApprovalRpcs,
  KinChatError,
  KinLevelRpcs,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as Audit from "./audit/Audit.ts";
import { KinIdentity, type PersonIdentity } from "./chat/KinIdentity.ts";
import { KinServer } from "./KinServer.ts";
import { KinLevelControl } from "./levels/LevelControl.ts";
import { ownerLevel } from "./people/KinAccess.ts";

const group = RpcGroup.make(...KinApprovalRpcs, ...KinLevelRpcs);
const message = "Approvals were removed from Avalon Flow. Nothing waits on you here.";
const unavailable = Effect.fail(new KinApprovalError({ reason: "unavailable", message }));
const levelUnavailable = Effect.fail(new KinChatError({ reason: "unavailable", message }));
const disabled = new KinApprovalError({
  reason: "disabled",
  message: "Avalon Flow is not running on this host.",
});
const levelDisabled = new KinChatError({
  reason: "disabled",
  message: "Avalon Flow is not running on this host.",
});
const levelDefect = (cause: unknown) =>
  Effect.logWarning("Kin RPC defect.", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new KinChatError({ reason: "unavailable", message: "Avalon Flow is unavailable." }),
      ),
    ),
  );

const failed = () =>
  new KinApprovalError({ reason: "unavailable", message: "Avalon Flow audit is unavailable." });

export const makeKinRetiredApprovalHandlers = Effect.fn("makeKinRetiredApprovalHandlers")(
  function* (
    session: AuthenticatedSession,
    kin: Option.Option<Context.Context<KinIdentity | SqlClient.SqlClient>>,
  ) {
    const audit = yield* Audit.make;
    const server = yield* Effect.serviceOption(KinServer);
    const call = Effect.fn("KinLevels.rpc")(function* <A>(
      method: (
        control: KinLevelControl["Service"],
        people: ReadonlyArray<PersonIdentity>,
      ) => Effect.Effect<A, KinChatError>,
    ) {
      if (Option.isNone(server) || Option.isNone(server.value.services))
        return yield* levelDisabled;
      const services = server.value.services.value;
      const people = yield* Context.get(services, KinIdentity).resolve(session);
      return yield* method(Context.get(services, KinLevelControl), people);
    }, Effect.catchDefect(levelDefect));
    // Owner-level only (spec section 11): membership in the org is not enough.
    const asOwner = Effect.fn("KinApprovals.asOwner")(function* (orgId: KinOrgId) {
      if (Option.isNone(kin)) return yield* disabled;
      const identity = Context.get(kin.value, KinIdentity);
      const person = (yield* identity.resolve(session)).find((p) => p.orgId === orgId);
      const level =
        person !== undefined &&
        (yield* ownerLevel(orgId, person.personId).pipe(
          Effect.provideContext(kin.value),
          Effect.orElseSucceed(() => false),
        ));
      if (identity.owner.orgId !== orgId || !level) {
        return yield* new KinApprovalError({ reason: "not_owner", message: "Owner only." });
      }
      return audit;
    });
    return group.of({
      "kin.approvals.list": () => Stream.fromEffect(unavailable),
      "kin.approvals.get": () => unavailable,
      "kin.approvals.challenge": () => unavailable,
      "kin.approvals.submitGrant": () => unavailable,
      "kin.approvals.reject": () => unavailable,
      "kin.approvals.keyChallenge": () => unavailable,
      "kin.approvals.registerKey": () => unavailable,
      "kin.approvals.listKeys": () => Effect.succeed({ keys: [], activity: [] }),
      "kin.approvals.revokeKey": () => unavailable,
      "kin.levels.get": (input) => call((control, people) => control.view(people, input)),
      "kin.levels.lower": (input) => call((control, people) => control.lower(people, input)),
      "kin.levels.raise": () => levelUnavailable,
      "kin.audit.list": (input) =>
        asOwner(input.orgId).pipe(
          Effect.flatMap((owner) => owner.list(input).pipe(Effect.mapError(failed))),
        ),
      "kin.audit.verify": (input) =>
        asOwner(input.orgId).pipe(
          Effect.flatMap((owner) => owner.verify(input).pipe(Effect.mapError(failed))),
        ),
    });
  },
);
