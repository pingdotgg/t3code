import { KinChatError, KinFilesRpcs, type KinOrgId, type KinPersonId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { sessionUploadOwner } from "../../assets/AttachmentUpload.ts";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { KinServer, type Services } from "../KinServer.ts";
import { type FilesActor, KinFiles } from "./KinFiles.ts";

const group = RpcGroup.make(...KinFilesRpcs);
const unavailable = new KinChatError({
  reason: "unavailable",
  message: "Avalon Flow is unavailable.",
});
const missing = new KinChatError({
  reason: "not_found",
  message: "Avalon Flow couldn't find that file.",
});
const isKinChatError = Schema.is(KinChatError);
const asKinError = (error: unknown) => (isKinChatError(error) ? error : unavailable);

/**
 * A person's own tap: a live session a pairing recorded, the proof standing rules ask for. The
 * dev credential, a device migrated before Kin recorded pairings, an API key and every agent
 * path read and file as their person, but never widen who sees a file or empty Trash.
 */
export const ownTapOf = Effect.fn("KinFiles.ownTap")(
  function* (session: AuthenticatedSession, orgId: KinOrgId, personId: KinPersonId) {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql`SELECT 1 FROM auth_sessions s
      JOIN kin_auth_paired_sessions paired ON paired.session_id = s.session_id
      JOIN kin_people p ON p.org_id = ${orgId} AND p.person_id = ${personId}
      WHERE s.session_id = ${session.sessionId} AND s.subject = ${session.subject}
        AND s.method = ${session.method} AND s.revoked_at IS NULL AND s.expires_at > ${now}
        AND p.removed_at IS NULL AND paired.via IN ('one-time-token', 'desktop-bootstrap')`;
    return row !== undefined;
  },
  Effect.orElseSucceed(() => false),
);

/** Thin transport: the session's person in the asked company, then one `KinFiles` call. */
export const makeKinFilesHandlers = Effect.fn("makeKinFilesHandlers")(function* (
  session: AuthenticatedSession,
) {
  const kin = yield* Effect.serviceOption(KinServer);
  const resolve = Effect.fn("KinFiles.rpc.resolve")(function* (orgId: KinOrgId) {
    const services = Option.flatMap(kin, (entry) => entry.services);
    if (Option.isNone(services)) return yield* unavailable;
    const caller = (yield* Context.get(services.value, KinIdentity).resolve(session)).find(
      (person) => person.orgId === orgId,
    );
    if (caller === undefined) return yield* missing;
    const actor: FilesActor = {
      _tag: "person",
      personId: caller.personId,
      ownTap: yield* ownTapOf(session, orgId, caller.personId).pipe(
        Effect.provideContext(services.value),
      ),
    };
    return { services: services.value, files: Context.get(services.value, KinFiles), actor };
  });
  const call = <A, E, R>(
    orgId: KinOrgId,
    run: (files: KinFiles["Service"], actor: FilesActor) => Effect.Effect<A, E, R>,
  ) =>
    resolve(orgId).pipe(
      Effect.flatMap(({ services, files, actor }) =>
        run(files, actor).pipe(Effect.provideContext(services as Context.Context<Services | R>)),
      ),
      Effect.mapError(asKinError),
      Effect.catchDefect((cause) =>
        Effect.logWarning("Kin Files RPC defect.", cause).pipe(
          Effect.andThen(Effect.fail(unavailable)),
        ),
      ),
    ) as Effect.Effect<A, KinChatError>;
  return group.of({
    "kin.files.list": (input) =>
      call(input.orgId, (files, actor) => files.list(input.orgId, actor, input)),
    "kin.files.get": (input) =>
      call(input.orgId, (files, actor) =>
        files.get(input.orgId, actor, "id" in input ? { id: input.id } : { path: input.path }),
      ),
    "kin.files.search": (input) =>
      call(input.orgId, (files, actor) =>
        files.search(input.orgId, actor, input.query, input.limit),
      ),
    "kin.files.makeFolder": (input) =>
      call(input.orgId, (files, actor) =>
        files.makeFolder(input.orgId, actor, input.parentId, input.name),
      ),
    "kin.files.upload": (input) =>
      call(input.orgId, (files, actor) =>
        files.upload(
          input.orgId,
          actor,
          input.parentId,
          input.attachments,
          sessionUploadOwner(session),
        ),
      ),
    "kin.files.move": (input) =>
      call(input.orgId, (files, actor) =>
        files.move(input.orgId, actor, input.ids, input.toId, input.whenWider, input.plan),
      ),
    "kin.files.copy": (input) =>
      call(input.orgId, (files, actor) =>
        files.copy(input.orgId, actor, input.ids, input.toId, input.whenWider, input.plan),
      ),
    "kin.files.rename": (input) =>
      call(input.orgId, (files, actor) => files.rename(input.orgId, actor, input.id, input.name)),
    "kin.files.trash": (input) =>
      call(input.orgId, (files, actor) => files.trash(input.orgId, actor, input.ids)),
    "kin.files.restore": (input) =>
      call(input.orgId, (files, actor) => files.restore(input.orgId, actor, input.ids)),
    "kin.files.emptyTrash": (input) =>
      call(input.orgId, (files, actor) => files.emptyTrash(input.orgId, actor, input.count)),
    "kin.files.setAudience": (input) =>
      call(input.orgId, (files, actor) =>
        files.setAudience(input.orgId, actor, input.id, input.audience, input.plan),
      ),
    "kin.files.label": (input) =>
      call(input.orgId, (files, actor) =>
        files.label(input.orgId, actor, input.id, input.label, input.plan),
      ),
    "kin.files.undo": (input) =>
      call(input.orgId, (files, actor) =>
        files.undo(input.orgId, actor, input.batchId, input.plan),
      ),
    "kin.files.activity": (input) =>
      call(input.orgId, (files, actor) => files.activity(input.orgId, actor, input)),
    "kin.files.subscribe": (input) =>
      Stream.unwrap(
        resolve(input.orgId).pipe(
          Effect.map(({ services, files, actor }) =>
            files.changes(input.orgId, actor).pipe(Stream.provideContext(services)),
          ),
        ),
      ).pipe(Stream.mapError(asKinError)),
    "kin.files.chips": (input) =>
      call(input.orgId, (files, actor) =>
        files.chips(input.orgId, actor, input.ids).pipe(Effect.map((chips) => ({ chips }))),
      ),
    "kin.files.reach": (input) =>
      call(input.orgId, (files, actor) => files.reach(input.orgId, actor, input.chatId, input.ids)),
    "kin.files.check": (input) =>
      call(input.orgId, (files, actor) => files.check(input.orgId, actor)),
  });
});
