import {
  KinChatError,
  KinOwnerTimeZone as OwnerTimeZoneInput,
  KinOwnerTimeZoneRead as OwnerTimeZone,
  type KinOrgId,
  type KinOwnerTimeZoneGetInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import { PersistenceSqlError, toPersistenceSqlError } from "../../persistence/Errors.ts";
import type { PersonIdentity } from "../chat/KinIdentity.ts";
import { isOrgOwner } from "../lead/orgState.ts";
import { unsetOwnerZone } from "../work/recordRows.ts";
import type * as Routines from "./routines.ts";

type TimeZoneError = KinChatError | PersistenceSqlError;

const notFound = new KinChatError({
  reason: "not_found",
  message: "Avalon Flow organization not found.",
});
const notAllowed = new KinChatError({
  reason: "not_allowed",
  message: "Only the owner or a co-owner can set Avalon Flow's time zone.",
});
const invalid = new KinChatError({
  reason: "invalid_state",
  message: "Invalid Avalon Flow time zone.",
});
const unavailable = new KinChatError({
  reason: "unavailable",
  message: "Avalon Flow is unavailable.",
});
const isChatError = Schema.is(KinChatError);
const isPersistenceError = Schema.is(PersistenceSqlError);
const mapError = (cause: unknown): TimeZoneError =>
  isSqlError(cause)
    ? toPersistenceSqlError("KinOwnerTimeZone")(cause)
    : isChatError(cause) || isPersistenceError(cause)
      ? cause
      : invalid;
const decode = Schema.decodeUnknownEffect(OwnerTimeZone);
const decodeInput = Schema.decodeUnknownEffect(OwnerTimeZoneInput);

/** The owner's zone. Writes go through the lead runtime's routines, which reschedule triggers. */
export class KinOwnerTimeZone extends Context.Service<
  KinOwnerTimeZone,
  {
    readonly get: (
      people: ReadonlyArray<PersonIdentity>,
      input: KinOwnerTimeZoneGetInput,
    ) => Effect.Effect<OwnerTimeZone, TimeZoneError>;
    readonly set: (
      people: ReadonlyArray<PersonIdentity>,
      input: OwnerTimeZoneInput,
    ) => Effect.Effect<OwnerTimeZone, TimeZoneError>;
    readonly attach: (
      routines: Routines.KinRoutines["Service"],
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/kin/triggers/ownerTimeZone/KinOwnerTimeZone") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let attached: Routines.KinRoutines["Service"] | undefined;

  const member = Effect.fn("KinOwnerTimeZone.member")(function* (
    people: ReadonlyArray<PersonIdentity>,
    orgId: KinOrgId,
  ) {
    const person = people.find((candidate) => candidate.orgId === orgId);
    if (person === undefined) return yield* notFound;
    const rows =
      yield* sql`SELECT 1 FROM kin_people WHERE org_id = ${orgId} AND person_id = ${person.personId} ORDER BY person_id`;
    if (rows.length === 0) return yield* notFound;
    return person;
  });
  const owner = Effect.fn("KinOwnerTimeZone.owner")(function* (
    people: ReadonlyArray<PersonIdentity>,
    orgId: KinOrgId,
  ) {
    const person = yield* member(people, orgId);
    const allowed = yield* isOrgOwner(orgId, person.personId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    if (!allowed) return yield* notAllowed;
  });
  const read = Effect.fn("KinOwnerTimeZone.read")(function* (orgId: KinOrgId) {
    // oxlint-disable-next-line t3code/kin-zoned-time -- Settings shows whether the zone is the host stand-in
    const [row] = yield* sql<{
      time_zone: string;
    }>`SELECT time_zone FROM kin_trigger_settings WHERE org_id = ${orgId} ORDER BY org_id`;
    return yield* decode(
      row === undefined
        ? { orgId, timeZone: unsetOwnerZone(), fromHost: true }
        : { orgId, timeZone: row.time_zone },
    );
  });

  return KinOwnerTimeZone.of({
    // Due times show in this zone for everyone; the owner level changes it.
    get: Effect.fn("KinOwnerTimeZone.get")(function* (people, input) {
      yield* member(people, input.orgId);
      return yield* read(input.orgId);
    }, Effect.mapError(mapError)),
    set: Effect.fn("KinOwnerTimeZone.set")(function* (people, input) {
      const { orgId, timeZone } = yield* decodeInput(input);
      yield* owner(people, orgId);
      if (attached === undefined) return yield* unavailable;
      yield* attached.setTimeZone(orgId, timeZone).pipe(
        Effect.tapError((cause) => Effect.logWarning("Kin time zone not saved", { orgId, cause })),
        Effect.mapError(() => unavailable),
      );
      return yield* read(orgId);
    }, Effect.mapError(mapError)),
    attach: Effect.fn("KinOwnerTimeZone.attach")(function* (next) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          attached = next;
        }),
        () =>
          Effect.sync(() => {
            if (attached === next) attached = undefined;
          }),
      );
    }),
  });
});

export const layer = Layer.effect(KinOwnerTimeZone, make);
