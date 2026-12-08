import { settingsHoldCredential } from "@t3tools/client-runtime/settings-credentials";
import { ManagedPolicyDocument, type SecretReference } from "@t3tools/contracts";
import {
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import { and, desc, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { computePolicyEtag, encryptSecret, type SecretCryptoError } from "./crypto.ts";
import { configAuditLog, orgPolicies, scopedSecrets } from "./persistence/schema.ts";

export class PolicyValidationError extends Schema.TaggedError<PolicyValidationError>()(
  "PolicyValidationError",
  {
    message: Schema.String,
  },
) {}

export class PolicyStoreError extends Schema.TaggedError<PolicyStoreError>()("PolicyStoreError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class PolicyConflictError extends Schema.TaggedError<PolicyConflictError>()(
  "PolicyConflictError",
  {
    message: Schema.String,
  },
) {}

export interface StoredOrgPolicy {
  readonly orgId: string;
  readonly version: number;
  readonly etag: string;
  readonly document: ManagedPolicyDocument;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface SecretMetadata {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly kind: "encrypted" | "reference";
  readonly providerRef: SecretReference | null;
  readonly keyVersion: number;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface AuditLogEntry {
  readonly id: string;
  readonly orgId: string;
  readonly scope: "org_policy" | "org_secret";
  readonly action: string;
  readonly key: string;
  readonly actor: string;
  readonly summary: string;
  readonly createdAt: string;
}

export type PutSecretInput =
  | {
      readonly orgId: string;
      readonly name: string;
      readonly kind: "encrypted";
      readonly value: Redacted.Redacted<string>;
      readonly actor: string;
    }
  | {
      readonly orgId: string;
      readonly name: string;
      readonly kind: "reference";
      readonly providerRef: SecretReference;
      readonly actor: string;
    };

export class PolicyKek extends Context.Service<
  PolicyKek,
  { readonly kek: Redacted.Redacted<string>; readonly keyVersion: number }
>()("t3code-plana-policy/service/PolicyKek") {}

export class PlanaDb extends Context.Service<PlanaDb, EffectPgDatabase>()(
  "t3code-plana-policy/service/PlanaDb",
) {}

export class PolicyControlPlane extends Context.Service<
  PolicyControlPlane,
  {
    readonly getOrgPolicy: (
      orgId: string,
    ) => Effect.Effect<StoredOrgPolicy | null, PolicyStoreError>;
    readonly putOrgPolicy: (input: {
      readonly orgId: string;
      readonly document: unknown;
      readonly actor: string;
      /** Optional optimistic concurrency precondition: string ETag to match, or null to require absent. */
      readonly expectedEtag?: string | null | undefined;
    }) => Effect.Effect<
      StoredOrgPolicy,
      PolicyValidationError | PolicyConflictError | SecretCryptoError | PolicyStoreError
    >;
    readonly listSecrets: (
      orgId: string,
    ) => Effect.Effect<ReadonlyArray<SecretMetadata>, PolicyStoreError>;
    readonly putSecret: (
      input: PutSecretInput,
    ) => Effect.Effect<
      SecretMetadata,
      PolicyValidationError | SecretCryptoError | PolicyStoreError
    >;
    readonly deleteSecret: (input: {
      readonly orgId: string;
      readonly name: string;
      readonly actor: string;
    }) => Effect.Effect<boolean, PolicyStoreError>;
    readonly listAuditLog: (
      orgId: string,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, PolicyStoreError>;
  }
>()("t3code-plana-policy/service/PolicyControlPlane") {}

const encodePolicyJson = Schema.encodeEffect(Schema.fromJsonString(ManagedPolicyDocument));
const isPolicyConflictError = Schema.is(PolicyConflictError);
const isPolicyStoreError = Schema.is(PolicyStoreError);

// The empty slot was a user scope; stored ciphertexts stay bound to it.
const secretAad = (orgId: string, name: string) =>
  JSON.stringify(["plana:secret:v1", orgId, "", name]);

const decodePolicyStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

/** Strictly decode an org policy and run the managed-settings validators clients run. */
export const validateOrgPolicyDocument = Effect.fn("PolicyControlPlane.validateOrgPolicyDocument")(
  function* (raw: unknown) {
    const decoded = decodePolicyStrictExit(raw);
    if (Exit.isFailure(decoded)) {
      const err = Cause.squash(decoded.cause);
      const detail = Schema.isSchemaError(err)
        ? err.message.replace(/\s*\n\s*/g, " ")
        : String(err);
      return yield* new PolicyValidationError({
        message: `Invalid ManagedPolicyDocument: ${detail}`,
      });
    }
    const document = decoded.value;
    const serverValidation = validateManagedServerSettings(
      document.settings ?? {},
      document.limits?.maxRuntimeMode,
      { hasCredential: settingsHoldCredential },
    );
    if (serverValidation._tag === "Invalid") {
      return yield* new PolicyValidationError({ message: serverValidation.reason });
    }
    const clientValidation = validateManagedClientSettings(document.clientSettings ?? {});
    if (clientValidation._tag === "Invalid") {
      return yield* new PolicyValidationError({ message: clientValidation.reason });
    }
    return document;
  },
);

const validateSecretName = (name: string) =>
  /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(name)
    ? Effect.succeed(name)
    : Effect.fail(
        new PolicyValidationError({
          message: `Invalid secret name "${name}". Use letters, numbers, _, ., or -.`,
        }),
      );

const newId = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return yield* random.uuidV4();
}).pipe(Effect.orDie, Effect.provide(SecureRandom.layerWebCrypto));

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** Production Postgres + Drizzle + optional Cloudflare KV mirror implementation. */
export const layerPostgres = Layer.effect(
  PolicyControlPlane,
  Effect.gen(function* () {
    const db = yield* PlanaDb;
    const { kek, keyVersion } = yield* PolicyKek;

    const queryErr = (operation: string) => (cause: unknown) =>
      new PolicyStoreError({
        operation,
        message: `Database error during ${operation}.`,
        cause,
      });

    // Postgres (via Hyperdrive) is the single authoritative store for org policies.
    const getOrgPolicy = Effect.fn("PolicyControlPlane.getOrgPolicy")(function* (orgId: string) {
      const rows = yield* db
        .select()
        .from(orgPolicies)
        .where(eq(orgPolicies.orgId, orgId))
        .limit(1)
        .pipe(Effect.mapError(queryErr("getOrgPolicy")));
      const row = rows[0];
      if (row === undefined) return null;
      return {
        orgId: row.orgId,
        version: row.version,
        etag: row.etag,
        document: row.documentJson,
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt,
      } satisfies StoredOrgPolicy;
    });

    const putOrgPolicy = Effect.fn("PolicyControlPlane.putOrgPolicy")(function* (input: {
      readonly orgId: string;
      readonly document: unknown;
      readonly actor: string;
      readonly expectedEtag?: string | null | undefined;
    }) {
      const document = yield* validateOrgPolicyDocument(input.document);
      const serialized = yield* encodePolicyJson(document).pipe(
        Effect.mapError(queryErr("putOrgPolicy.encode")),
      );
      const etag = yield* computePolicyEtag(serialized);
      const timestamp = yield* nowIso;
      const auditId = yield* newId;

      const row = yield* db
        .transaction(
          Effect.fn("PolicyControlPlane.putOrgPolicy.tx")(function* (tx) {
            let persisted: typeof orgPolicies.$inferSelect | undefined;
            if (input.expectedEtag === null) {
              const returned = yield* tx
                .insert(orgPolicies)
                .values({
                  orgId: input.orgId,
                  version: 1,
                  etag,
                  documentJson: document,
                  updatedBy: input.actor,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                })
                .onConflictDoNothing({ target: orgPolicies.orgId })
                .returning()
                .pipe(Effect.mapError(queryErr("putOrgPolicy.create")));
              persisted = returned[0];
            } else if (typeof input.expectedEtag === "string") {
              const returned = yield* tx
                .update(orgPolicies)
                .set({
                  version: sql`${orgPolicies.version} + 1`,
                  etag,
                  documentJson: document,
                  updatedBy: input.actor,
                  updatedAt: timestamp,
                })
                .where(
                  and(eq(orgPolicies.orgId, input.orgId), eq(orgPolicies.etag, input.expectedEtag)),
                )
                .returning()
                .pipe(Effect.mapError(queryErr("putOrgPolicy.update")));
              persisted = returned[0];
            } else {
              const returned = yield* tx
                .insert(orgPolicies)
                .values({
                  orgId: input.orgId,
                  version: 1,
                  etag,
                  documentJson: document,
                  updatedBy: input.actor,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                })
                .onConflictDoUpdate({
                  target: orgPolicies.orgId,
                  set: {
                    version: sql`${orgPolicies.version} + 1`,
                    etag,
                    documentJson: document,
                    updatedBy: input.actor,
                    updatedAt: timestamp,
                  },
                })
                .returning()
                .pipe(Effect.mapError(queryErr("putOrgPolicy.upsert")));
              persisted = returned[0];
            }
            if (persisted === undefined) {
              return yield* new PolicyConflictError({
                message: "Policy has changed since it was loaded; reload and retry.",
              });
            }
            yield* tx
              .insert(configAuditLog)
              .values({
                id: auditId,
                orgId: input.orgId,
                scope: "org_policy",
                action: persisted.version === 1 ? "create" : "update",
                key: "policy",
                actor: input.actor,
                summary: `Updated org policy to v${persisted.version} (${document.organization}).`,
                createdAt: timestamp,
              })
              .pipe(Effect.mapError(queryErr("putOrgPolicy.audit")));
            return persisted;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            isPolicyConflictError(error) || isPolicyStoreError(error)
              ? error
              : queryErr("putOrgPolicy")(error),
          ),
        );

      const stored: StoredOrgPolicy = {
        orgId: row.orgId,
        version: row.version,
        etag: row.etag,
        document: row.documentJson,
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt,
      };
      return stored;
    });

    const listSecrets = Effect.fn("PolicyControlPlane.listSecrets")(function* (orgId: string) {
      const rows = yield* db
        .select()
        .from(scopedSecrets)
        .where(eq(scopedSecrets.orgId, orgId))
        .pipe(Effect.mapError(queryErr("listSecrets")));
      return rows.map((row): SecretMetadata => ({
        id: row.id,
        orgId: row.orgId,
        name: row.name,
        kind: row.kind,
        providerRef: row.providerRefJson ?? null,
        keyVersion: row.keyVersion,
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt,
      }));
    });

    const putSecret = Effect.fn("PolicyControlPlane.putSecret")(function* (input: PutSecretInput) {
      const name = yield* validateSecretName(input.name);
      const timestamp = yield* nowIso;
      const id = yield* newId;
      const encrypted =
        input.kind === "encrypted"
          ? yield* encryptSecret({
              kek,
              plaintext: input.value,
              aad: secretAad(input.orgId, name),
            })
          : null;
      const providerRef = input.kind === "reference" ? input.providerRef : null;

      const auditId = yield* newId;
      const persisted = yield* db
        .transaction(
          Effect.fn("PolicyControlPlane.putSecret.tx")(function* (tx) {
            const returned = yield* tx
              .insert(scopedSecrets)
              .values({
                id,
                orgId: input.orgId,
                name,
                kind: input.kind,
                ciphertext: encrypted?.ciphertext ?? null,
                iv: encrypted?.iv ?? null,
                keyVersion,
                providerRefJson: providerRef,
                updatedBy: input.actor,
                createdAt: timestamp,
                updatedAt: timestamp,
              })
              .onConflictDoUpdate({
                target: [scopedSecrets.orgId, scopedSecrets.name],
                set: {
                  kind: input.kind,
                  ciphertext: encrypted?.ciphertext ?? null,
                  iv: encrypted?.iv ?? null,
                  keyVersion,
                  providerRefJson: providerRef,
                  updatedBy: input.actor,
                  updatedAt: timestamp,
                },
              })
              .returning();
            yield* tx.insert(configAuditLog).values({
              id: auditId,
              orgId: input.orgId,
              scope: "org_secret",
              action: "rotate",
              key: name,
              actor: input.actor,
              summary:
                input.kind === "encrypted"
                  ? `Rotated encrypted secret "${name}" (key v${keyVersion}).`
                  : `Linked secret "${name}" to provider "${input.providerRef.provider}".`,
              createdAt: timestamp,
            });
            return returned[0]!;
          }),
        )
        .pipe(Effect.mapError(queryErr("putSecret")));

      return {
        id: persisted.id,
        orgId: persisted.orgId,
        name: persisted.name,
        kind: persisted.kind,
        providerRef: persisted.providerRefJson ?? null,
        keyVersion: persisted.keyVersion,
        updatedBy: input.actor,
        updatedAt: timestamp,
      } satisfies SecretMetadata;
    });

    const deleteSecret = Effect.fn("PolicyControlPlane.deleteSecret")(function* (input: {
      readonly orgId: string;
      readonly name: string;
      readonly actor: string;
    }) {
      const timestamp = yield* nowIso;
      const auditId = yield* newId;
      return yield* db
        .transaction(
          Effect.fn("PolicyControlPlane.deleteSecret.tx")(function* (tx) {
            const deleted = yield* tx
              .delete(scopedSecrets)
              .where(and(eq(scopedSecrets.orgId, input.orgId), eq(scopedSecrets.name, input.name)))
              .returning({ id: scopedSecrets.id })
              .pipe(Effect.mapError(queryErr("deleteSecret")));
            if (deleted.length === 0) return false;
            yield* tx
              .insert(configAuditLog)
              .values({
                id: auditId,
                orgId: input.orgId,
                scope: "org_secret",
                action: "delete",
                key: input.name,
                actor: input.actor,
                summary: `Removed secret "${input.name}".`,
                createdAt: timestamp,
              })
              .pipe(Effect.mapError(queryErr("deleteSecret.audit")));
            return true;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            isPolicyStoreError(error) ? error : queryErr("deleteSecret")(error),
          ),
        );
    });

    const listAuditLog = Effect.fn("PolicyControlPlane.listAuditLog")(function* (
      orgId: string,
      limit = 50,
    ) {
      const rows = yield* db
        .select()
        .from(configAuditLog)
        .where(eq(configAuditLog.orgId, orgId))
        .orderBy(desc(configAuditLog.createdAt))
        .limit(Math.max(1, Math.min(200, limit)))
        .pipe(Effect.mapError(queryErr("listAuditLog")));
      return rows;
    });

    return PolicyControlPlane.of({
      getOrgPolicy,
      putOrgPolicy,
      listSecrets,
      putSecret,
      deleteSecret,
      listAuditLog,
    });
  }),
);

/** In-memory implementation for deterministic tests and local standalone previewing. */
export const layerMemory = Layer.effect(
  PolicyControlPlane,
  Effect.gen(function* () {
    const { kek, keyVersion } = yield* PolicyKek;

    const policies = new Map<string, StoredOrgPolicy>();
    const secrets = new Map<
      string,
      SecretMetadata & { readonly ciphertext?: string; readonly iv?: string }
    >();
    const audit: Array<AuditLogEntry> = [];

    const secretKey = (orgId: string, name: string) => `${orgId}::${name}`;

    const recordAudit = Effect.fn("PolicyControlPlane.memory.recordAudit")(function* (
      entry: Omit<AuditLogEntry, "id" | "createdAt">,
    ) {
      audit.unshift({ ...entry, id: yield* newId, createdAt: yield* nowIso });
    });

    const getOrgPolicy = Effect.fn("PolicyControlPlane.memory.getOrgPolicy")((orgId: string) =>
      Effect.succeed(policies.get(orgId) ?? null),
    );

    return PolicyControlPlane.of({
      getOrgPolicy,
      putOrgPolicy: Effect.fn("PolicyControlPlane.memory.putOrgPolicy")(function* (input) {
        const document = yield* validateOrgPolicyDocument(input.document);
        const serialized = yield* encodePolicyJson(document).pipe(
          Effect.mapError(
            (cause) =>
              new PolicyStoreError({
                operation: "putOrgPolicy.encode",
                message: "Failed to encode policy document.",
                cause,
              }),
          ),
        );
        const etag = yield* computePolicyEtag(serialized);
        const previous = policies.get(input.orgId);
        if (input.expectedEtag !== undefined) {
          const currentEtag = previous?.etag ?? null;
          if (currentEtag !== input.expectedEtag) {
            return yield* new PolicyConflictError({
              message: "Policy has changed since it was loaded; reload and retry.",
            });
          }
        }
        const stored: StoredOrgPolicy = {
          orgId: input.orgId,
          version: (previous?.version ?? 0) + 1,
          etag,
          document,
          updatedBy: input.actor,
          updatedAt: yield* nowIso,
        };
        policies.set(input.orgId, stored);
        yield* recordAudit({
          orgId: input.orgId,
          scope: "org_policy",
          action: previous ? "update" : "create",
          key: "policy",
          actor: input.actor,
          summary: `Updated org policy to v${stored.version} (${document.organization}).`,
        });
        return stored;
      }),
      listSecrets: Effect.fn("PolicyControlPlane.memory.listSecrets")((orgId: string) =>
        Effect.sync(() =>
          [...secrets.values()]
            .filter((entry) => entry.orgId === orgId)
            .map(({ ciphertext: _c, iv: _iv, ...meta }) => meta),
        ),
      ),
      putSecret: Effect.fn("PolicyControlPlane.memory.putSecret")(function* (input) {
        const name = yield* validateSecretName(input.name);
        const encrypted =
          input.kind === "encrypted"
            ? yield* encryptSecret({
                kek,
                plaintext: input.value,
                aad: secretAad(input.orgId, name),
              })
            : null;
        const meta: SecretMetadata = {
          id: yield* newId,
          orgId: input.orgId,
          name,
          kind: input.kind,
          providerRef: input.kind === "reference" ? input.providerRef : null,
          keyVersion,
          updatedBy: input.actor,
          updatedAt: yield* nowIso,
        };
        secrets.set(secretKey(input.orgId, name), {
          ...meta,
          ...(encrypted ? { ciphertext: encrypted.ciphertext, iv: encrypted.iv } : {}),
        });
        yield* recordAudit({
          orgId: input.orgId,
          scope: "org_secret",
          action: "rotate",
          key: name,
          actor: input.actor,
          summary:
            input.kind === "encrypted"
              ? `Rotated encrypted secret "${name}" (key v${keyVersion}).`
              : `Linked secret "${name}" to provider "${input.providerRef.provider}".`,
        });
        return meta;
      }),
      deleteSecret: Effect.fn("PolicyControlPlane.memory.deleteSecret")(function* (input) {
        const removed = secrets.delete(secretKey(input.orgId, input.name));
        if (removed) {
          yield* recordAudit({
            orgId: input.orgId,
            scope: "org_secret",
            action: "delete",
            key: input.name,
            actor: input.actor,
            summary: `Removed secret "${input.name}".`,
          });
        }
        return removed;
      }),
      listAuditLog: Effect.fn("PolicyControlPlane.memory.listAuditLog")(
        (orgId: string, limit = 50) =>
          Effect.sync(() => audit.filter((entry) => entry.orgId === orgId).slice(0, limit)),
      ),
    });
  }),
);
