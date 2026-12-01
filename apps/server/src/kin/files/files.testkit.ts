// @effect-diagnostics nodeBuiltinImport:off -- the tests look at the real tree Kin writes, in a fresh temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import {
  KinAgentId,
  type KinAttachment,
  type KinChatError,
  type KinFilesChangeResult,
  KinOrgId,
  KinPersonId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { KinAttachmentStore } from "../chat/KinAttachmentStore.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { makeMigratedSqliteLayer } from "../persistence/migratedSqlite.testkit.ts";
import { type FilesActor, make } from "./KinFiles.ts";

// Invented company, people and files only; every tree lives in a fresh temp folder.
export const orgId = KinOrgId.make("tidewater");
export const rhea = KinPersonId.make("rhea");
export const ravi = KinPersonId.make("ravi");
export const meera = KinPersonId.make("meera");
export const kai = KinPersonId.make("kai");
export const finance = KinAgentId.make("finance");
export const owner: FilesActor = { _tag: "person", personId: rhea, ownTap: true };
export const ownerByApiKey: FilesActor = { _tag: "person", personId: rhea, ownTap: false };
export const coOwner: FilesActor = { _tag: "person", personId: ravi, ownTap: true };
export const member: FilesActor = { _tag: "person", personId: meera, ownTap: true };
export const noPlace: FilesActor = { _tag: "person", personId: kai, ownTap: true };
export const agent: FilesActor = {
  _tag: "agent",
  agentId: "finance",
  people: [rhea],
  wakeupId: "turn-1",
};
export const teamAgent: FilesActor = {
  _tag: "agent",
  agentId: "growth",
  people: [meera],
  wakeupId: "turn-2",
};
export const key: FilesActor = { _tag: "key", personId: rhea, keyId: "key-laptop" };
export const system: FilesActor = { _tag: "system" };
export const DAY = 24 * 60 * 60 * 1000;

const temp = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kin-files-test-"));
let stored = 0;
/** Claims a pending upload by moving it into the store under a fresh Kin id, as the real claim does. */
const fakeStore = (attachmentsDir: string, pendingDir: string) =>
  Layer.mock(KinAttachmentStore)({
    claim: (attachments) =>
      Effect.sync(() => ({
        claimed: { attachments: [], claimedPaths: [], moved: [] },
        attachments: attachments.map((attachment) => {
          stored += 1;
          const id = `kin-chat-00000000-0000-4000-8000-${String(stored).padStart(12, "0")}-txt`;
          NodeFS.mkdirSync(attachmentsDir, { recursive: true });
          NodeFS.renameSync(
            NodePath.join(pendingDir, attachment.id),
            NodePath.join(attachmentsDir, `${id}.txt`),
          );
          return { ...attachment, id };
        }),
      })),
    release: () => Effect.void,
    remove: (ids) =>
      Effect.sync(() => {
        for (const id of ids)
          NodeFS.rmSync(NodePath.join(attachmentsDir, `${id}.txt`), { force: true });
      }),
  });

export const itemOf = (result: KinFilesChangeResult) => {
  if (result._tag !== "changed") throw new Error(`expected a change, got ${result._tag}`);
  return result.items[0]!;
};
export const batchOf = (result: KinFilesChangeResult) => {
  if (result._tag !== "changed") throw new Error(`expected a change, got ${result._tag}`);
  return result.batchId;
};
/** A widening as a client makes it: asked first, then the tap naming only the plan it was shown. */
export const confirm = <E, R>(tap: (plan?: string) => Effect.Effect<KinFilesChangeResult, E, R>) =>
  Effect.gen(function* () {
    const asked = yield* tap();
    if (asked._tag === "changed") return asked;
    return yield* tap(asked.planId);
  });
/** A `wider` answer as a sheet shows it: who would gain, without the plan's id. */
export const shown = (result: KinFilesChangeResult) =>
  result._tag === "wider" ? { _tag: result._tag, gains: result.gains } : result;
export const planOf = (result: KinFilesChangeResult) => {
  if (result._tag !== "wider") throw new Error(`expected a plan, got ${result._tag}`);
  return result.planId;
};
export const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error as unknown as KinChatError));

export const setup = Effect.gen(function* () {
  const stateDir = temp();
  const attachmentsDir = NodePath.join(stateDir, "attachments");
  const pendingDir = NodePath.join(stateDir, "pending");
  NodeFS.mkdirSync(pendingDir, { recursive: true });
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_orgs (org_id, name, created_at) VALUES (${orgId}, 'Tidewater Freight', 1)`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access,
      sees_docs)
    VALUES (${rhea}, ${orgId}, 'rhea', 'Rhea', '2026-11-01T00:00:00Z', 'owner', 0),
      (${ravi}, ${orgId}, 'ravi', 'Ravi', '2026-11-01T00:00:00Z', 'co_owner', 0),
      (${meera}, ${orgId}, 'meera', 'Meera', '2026-11-01T00:00:00Z', 'member', 1),
      (${kai}, ${orgId}, 'kai', 'Kai', '2026-11-01T00:00:00Z', 'member', 0)`;
  const files = yield* make({ stateDir, attachmentsDir }).pipe(
    Effect.provide(fakeStore(attachmentsDir, pendingDir)),
  );
  let n = 0;
  const pending = (name: string, text: string): KinAttachment => {
    n += 1;
    const id = `pending-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    NodeFS.writeFileSync(NodePath.join(pendingDir, id), text);
    return { type: "file", id, name, mimeType: "text/plain", sizeBytes: Math.max(1, text.length) };
  };
  const upload = (actor: FilesActor, parentId: string, name: string, text: string) =>
    files
      .upload(orgId, actor, parentId, [pending(name, text)], "session:test")
      .pipe(Effect.map(itemOf));
  const roleOf = Effect.fn("test.roleOf")(function* (role: string) {
    yield* files.list(orgId, owner, {});
    const [row] = yield* sql<{ id: string }>`SELECT file_id AS id FROM kin_files
      WHERE org_id = ${orgId} AND role = ${role} AND trashed_at IS NULL`;
    return row!.id;
  });
  const onDisk = (...parts: Array<string>) => NodePath.join(files.rootDir(orgId), ...parts);
  const widen = (actor: FilesActor, ids: ReadonlyArray<string>, toId: string) =>
    confirm((plan) =>
      plan === undefined
        ? files.move(orgId, actor, ids, toId)
        : files.move(orgId, actor, ids, toId, "widen", plan),
    );
  return { sql, files, stateDir, upload, roleOf, onDisk, widen };
});

/** A fresh migrated database per test; call it at the top of a test file. */
export const filesTest = () => {
  const fresh = KinPersistence.layer.pipe(Layer.provideMerge(makeMigratedSqliteLayer()));
  return <E>(name: string, body: () => Effect.Effect<void, E, SqlClient.SqlClient>) =>
    it.effect(name, () => body().pipe(Effect.provide(fresh)));
};
