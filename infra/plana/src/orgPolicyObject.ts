import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  ManagedPolicyDocument,
  type AuditLogEntry,
  type StoredOrgPolicy,
} from "@t3tools/contracts";
import type * as Alchemy from "alchemy";
import * as AlchemyContext from "alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { PolicyStorage, PolicyStoreError } from "./service.ts";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

type PolicyRow = {
  readonly org_id: string;
  readonly version: number;
  readonly etag: string;
  readonly document_json: string;
  readonly updated_by: string;
  readonly updated_at: string;
};

type AuditRow = {
  readonly id: string;
  readonly org_id: string;
  readonly scope: string;
  readonly action: string;
  readonly key: string;
  readonly actor: string;
  readonly summary: string;
  readonly created_at: string;
};

const PolicyJson = Schema.fromJsonString(ManagedPolicyDocument);
const encodePolicyJson = Schema.encodeEffect(PolicyJson);
const decodePolicyJson = Schema.decodeUnknownEffect(PolicyJson);

export interface WritePolicyAndAuditInput {
  readonly orgId: string;
  readonly expectedEtag: string | null | undefined;
  readonly startingEtag: string;
  readonly etag: string;
  readonly document: ManagedPolicyDocument;
  readonly actor: string;
  readonly timestamp: string;
  readonly auditId: string;
}

export type WritePolicyAndAuditOutcome =
  | { readonly _tag: "ok"; readonly policy: StoredOrgPolicy }
  | { readonly _tag: "conflict" };

/** Per-organization SQLite Durable Object, pinned to the EU jurisdiction at call sites. */
export class OrgPolicyObject extends Cloudflare.DurableObject<
  OrgPolicyObject,
  {
    readonly getPolicy: () => Call<StoredOrgPolicy | null>;
    readonly writePolicyAndAudit: (
      input: WritePolicyAndAuditInput,
    ) => Call<WritePolicyAndAuditOutcome>;
    readonly listAuditLog: (limit: number) => Call<ReadonlyArray<AuditLogEntry>>;
  }
>()("PlanaOrgPolicyObject") {}

export const makeOrgPolicyHandler = Effect.fn("OrgPolicyObject.makeHandler")(function* (
  state: Cloudflare.DurableObjectState["Service"],
) {
  yield* state.storage.sql
    .exec(`
      CREATE TABLE IF NOT EXISTS org_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        org_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        etag TEXT NOT NULL,
        document_json TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `)
    .pipe(Effect.asVoid);
  yield* state.storage.sql
    .exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        action TEXT NOT NULL,
        key TEXT NOT NULL,
        actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `)
    .pipe(Effect.asVoid);

  return {
    getPolicy: Effect.fn("OrgPolicyObject.getPolicy")(function* () {
      const rows = yield* state.storage.sql
        .exec<PolicyRow>(
          "SELECT org_id, version, etag, document_json, updated_by, updated_at FROM org_policy WHERE id = 1",
        )
        .pipe(Effect.flatMap((cursor) => cursor.toArray()));
      const row = rows[0];
      if (row === undefined) return null;
      return {
        orgId: row.org_id,
        version: row.version,
        etag: row.etag,
        document: yield* decodePolicyJson(row.document_json),
        updatedBy: row.updated_by,
        updatedAt: row.updated_at,
      };
    }, Effect.orDie),

    writePolicyAndAudit: Effect.fn("OrgPolicyObject.writePolicyAndAudit")(function* (
      input: WritePolicyAndAuditInput,
    ) {
      const documentJson = yield* encodePolicyJson(input.document);
      return yield* state.storage.transaction(
        Effect.gen(function* () {
          const current = yield* state.storage.sql
            .exec<{ readonly version: number; readonly etag: string }>(
              "SELECT version, etag FROM org_policy WHERE id = 1",
            )
            .pipe(Effect.flatMap((cursor) => cursor.toArray()));
          const existing = current[0] ?? null;

          const { expectedEtag } = input;
          if (expectedEtag === "*") {
            if (existing === null) return { _tag: "conflict" as const };
          } else if (expectedEtag === null) {
            if (existing !== null) return { _tag: "conflict" as const };
          } else if (typeof expectedEtag === "string") {
            const currentEtag = existing === null ? input.startingEtag : existing.etag;
            if (currentEtag !== expectedEtag) return { _tag: "conflict" as const };
          }

          const nextPolicy: StoredOrgPolicy = {
            orgId: input.orgId,
            version: (existing?.version ?? 0) + 1,
            etag: input.etag,
            document: input.document,
            updatedBy: input.actor,
            updatedAt: input.timestamp,
          };
          const audit: AuditLogEntry = {
            id: input.auditId,
            orgId: input.orgId,
            scope: "org_policy",
            action: existing === null ? "create" : "update",
            key: "policy",
            actor: input.actor,
            summary: `Updated org policy to v${nextPolicy.version} (${input.document.organization}).`,
            createdAt: input.timestamp,
          };

          yield* state.storage.sql
            .exec(
              `INSERT INTO org_policy (id, org_id, version, etag, document_json, updated_by, updated_at)
                     VALUES (1, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (id) DO UPDATE SET
                       org_id = excluded.org_id,
                       version = excluded.version,
                       etag = excluded.etag,
                       document_json = excluded.document_json,
                       updated_by = excluded.updated_by,
                       updated_at = excluded.updated_at`,
              nextPolicy.orgId,
              nextPolicy.version,
              nextPolicy.etag,
              documentJson,
              nextPolicy.updatedBy,
              nextPolicy.updatedAt,
            )
            .pipe(Effect.asVoid);
          yield* state.storage.sql
            .exec(
              `INSERT INTO audit_log (id, org_id, scope, action, key, actor, summary, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              audit.id,
              audit.orgId,
              audit.scope,
              audit.action,
              audit.key,
              audit.actor,
              audit.summary,
              audit.createdAt,
            )
            .pipe(Effect.asVoid);
          return { _tag: "ok" as const, policy: nextPolicy };
        }),
      );
    }, Effect.orDie),

    listAuditLog: Effect.fn("OrgPolicyObject.listAuditLog")(function* (limit: number) {
      const rows = yield* state.storage.sql
        .exec<AuditRow>(
          "SELECT id, org_id, scope, action, key, actor, summary, created_at FROM audit_log ORDER BY seq DESC LIMIT ?",
          limit,
        )
        .pipe(Effect.flatMap((cursor) => cursor.toArray()));
      return rows.map((row) => ({
        id: row.id,
        orgId: row.org_id,
        scope: row.scope,
        action: row.action,
        key: row.key,
        actor: row.actor,
        summary: row.summary,
        createdAt: row.created_at,
      }));
    }, Effect.orDie),
  };
});

export const layerObject = OrgPolicyObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return makeOrgPolicyHandler(state);
  }),
);

export const layerPolicyStorage = (
  objects: Effect.Success<typeof OrgPolicyObject>,
  runtimeContext: Alchemy.BaseRuntimeContext,
) => {
  const objectFor = (orgId: string) => objects.jurisdiction("eu").getByName(orgId);
  const run =
    <A>(operation: string) =>
    (effect: Call<A>): Effect.Effect<A, PolicyStoreError> =>
      effect.pipe(
        Effect.provideService(AlchemyContext.RuntimeContext, runtimeContext),
        Effect.catchCause((cause) =>
          Effect.fail(
            new PolicyStoreError({
              operation,
              message: `Durable Object storage error during ${operation}.`,
              cause: Cause.squash(cause),
            }),
          ),
        ),
      );

  return Layer.succeed(
    PolicyStorage,
    PolicyStorage.of({
      getPolicy: Effect.fn("PolicyStorage.getPolicy")(function* (orgId) {
        return yield* objectFor(orgId).getPolicy().pipe(run("getPolicy"));
      }),
      writePolicyAndAudit: Effect.fn("PolicyStorage.writePolicyAndAudit")(function* (input) {
        return yield* objectFor(input.orgId)
          .writePolicyAndAudit(input)
          .pipe(run("writePolicyAndAudit"));
      }),
      listAuditLog: Effect.fn("PolicyStorage.listAuditLog")(function* (orgId, limit) {
        return yield* objectFor(orgId).listAuditLog(limit).pipe(run("listAuditLog"));
      }),
    }),
  );
};
