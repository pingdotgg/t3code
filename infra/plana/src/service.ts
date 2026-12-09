import { settingsHoldCredential } from "@t3tools/client-runtime/settings-credentials";
import { ManagedPolicyDocument } from "@t3tools/contracts";
import {
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { and, desc, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as PolicyCrypto from "./crypto.ts";
import type {
  AuditLogEntry,
  PutSecretPayload,
  SecretMetadata,
  StoredOrgPolicy,
} from "@t3tools/contracts/plana-policy";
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

export type PutSecretInput = PutSecretPayload & { readonly orgId: string; readonly actor: string };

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
      PolicyValidationError | PolicyConflictError | PolicyStoreError
    >;
    readonly listSecrets: (
      orgId: string,
    ) => Effect.Effect<ReadonlyArray<SecretMetadata>, PolicyStoreError>;
    readonly putSecret: (
      input: PutSecretInput,
    ) => Effect.Effect<
      SecretMetadata,
      PolicyValidationError | PolicyCrypto.SecretCryptoError | PolicyStoreError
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

const isPolicyConflictError = Schema.is(PolicyConflictError);

// Rows record which control-plane key encrypted them; there has only ever been one.
const SECRET_KEY_VERSION = 1;

// The empty slot was a user scope; stored ciphertexts stay bound to it.
const secretAad = (orgId: string, name: string) =>
  JSON.stringify(["plana:secret:v1", orgId, "", name]);

const decodePolicyStrict = Schema.decodeUnknownEffect(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

/** Strictly decode an org policy and run the managed-settings validators clients run. */
const validateOrgPolicyDocument = Effect.fn("PolicyControlPlane.validateOrgPolicyDocument")(
  function* (raw: unknown) {
    const document = yield* decodePolicyStrict(raw).pipe(
      Effect.mapError(
        (error) =>
          new PolicyValidationError({
            message: `Invalid ManagedPolicyDocument: ${error.message.replace(/\s*\n\s*/g, " ")}`,
          }),
      ),
    );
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

/** The organization's policy, created from `STARTING_ORG_POLICY` the first time it is read. */
export const getOrStartOrgPolicy = Effect.fn("PolicyControlPlane.getOrStartOrgPolicy")(function* (
  orgId: string,
  actor: string,
) {
  const plane = yield* PolicyControlPlane;
  const stored = yield* plane.getOrgPolicy(orgId);
  if (stored !== null) return stored;
  return yield* plane
    .putOrgPolicy({ orgId, document: STARTING_ORG_POLICY, actor, expectedEtag: null })
    .pipe(
      // A concurrent first read created it.
      Effect.catchTags({
        PolicyConflictError: () =>
          plane.getOrgPolicy(orgId).pipe(
            Effect.filterOrFail(
              (created): created is StoredOrgPolicy => created !== null,
              () =>
                new PolicyStoreError({
                  operation: "getOrStartOrgPolicy",
                  message: "The organization's policy vanished while it was created.",
                }),
            ),
          ),
      }),
    );
});

const validateSecretName = (name: string) =>
  /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(name)
    ? Effect.succeed(name)
    : Effect.fail(
        new PolicyValidationError({
          message: `Invalid secret name "${name}". Use letters, numbers, _, ., or -.`,
        }),
      );

const secretSummary = (input: PutSecretInput) =>
  input.kind === "encrypted"
    ? `Rotated encrypted secret "${input.name}" (key v${SECRET_KEY_VERSION}).`
    : `Linked secret "${input.name}" to provider "${input.providerRef.provider}".`;

const policyConflict = () =>
  new PolicyConflictError({ message: "Policy has changed since it was loaded; reload and retry." });

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const auditLimit = (limit = 50) => Math.max(1, Math.min(200, Math.trunc(limit)));

const toStoredPolicy = (row: typeof orgPolicies.$inferSelect): StoredOrgPolicy => ({
  orgId: row.orgId,
  version: row.version,
  etag: row.etag,
  document: row.documentJson,
  updatedBy: row.updatedBy,
  updatedAt: row.updatedAt,
});

const toSecretMetadata = (row: typeof scopedSecrets.$inferSelect): SecretMetadata => ({
  id: row.id,
  orgId: row.orgId,
  name: row.name,
  kind: row.kind,
  providerRef: row.providerRefJson ?? null,
  keyVersion: row.keyVersion,
  updatedBy: row.updatedBy,
  updatedAt: row.updatedAt,
});

/** Postgres (via Hyperdrive) is the single authoritative store for org policies and secrets. */
export const layerPostgres = Layer.effect(
  PolicyControlPlane,
  Effect.gen(function* () {
    const db = yield* PlanaDb;
    const crypto = yield* PolicyCrypto.PolicyCrypto;
    const newId = (yield* SecureRandom.SecureRandom).uuidV4();

    const queryErr = (operation: string) => (cause: unknown) =>
      new PolicyStoreError({
        operation,
        message: `Database error during ${operation}.`,
        cause,
      });

    const getOrgPolicy = Effect.fn("PolicyControlPlane.getOrgPolicy")(function* (orgId: string) {
      const rows = yield* db
        .select()
        .from(orgPolicies)
        .where(eq(orgPolicies.orgId, orgId))
        .limit(1)
        .pipe(Effect.mapError(queryErr("getOrgPolicy")));
      return rows[0] === undefined ? null : toStoredPolicy(rows[0]);
    });

    const putOrgPolicy = Effect.fn("PolicyControlPlane.putOrgPolicy")(function* (
      input: Parameters<PolicyControlPlane["Service"]["putOrgPolicy"]>[0],
    ) {
      const document = yield* validateOrgPolicyDocument(input.document);
      const etag = yield* crypto.policyEtag(document);
      const timestamp = yield* nowIso;
      const auditId = yield* newId;
      const created = {
        orgId: input.orgId,
        version: 1,
        etag,
        documentJson: document,
        updatedBy: input.actor,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const changes = {
        version: sql`${orgPolicies.version} + 1`,
        etag,
        documentJson: document,
        updatedBy: input.actor,
        updatedAt: timestamp,
      };

      const row = yield* db
        .transaction(
          Effect.fn("PolicyControlPlane.putOrgPolicy.tx")(function* (tx) {
            const { expectedEtag } = input;
            const [persisted] =
              expectedEtag === null
                ? yield* tx
                    .insert(orgPolicies)
                    .values(created)
                    .onConflictDoNothing({ target: orgPolicies.orgId })
                    .returning()
                : typeof expectedEtag === "string"
                  ? yield* tx
                      .update(orgPolicies)
                      .set(changes)
                      .where(
                        and(eq(orgPolicies.orgId, input.orgId), eq(orgPolicies.etag, expectedEtag)),
                      )
                      .returning()
                  : yield* tx
                      .insert(orgPolicies)
                      .values(created)
                      .onConflictDoUpdate({ target: orgPolicies.orgId, set: changes })
                      .returning();
            if (persisted === undefined) return yield* policyConflict();
            yield* tx.insert(configAuditLog).values({
              id: auditId,
              orgId: input.orgId,
              scope: "org_policy",
              action: persisted.version === 1 ? "create" : "update",
              key: "policy",
              actor: input.actor,
              summary: `Updated org policy to v${persisted.version} (${document.organization}).`,
              createdAt: timestamp,
            });
            return persisted;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            isPolicyConflictError(error) ? error : queryErr("putOrgPolicy")(error),
          ),
        );
      return toStoredPolicy(row);
    });

    const listSecrets = Effect.fn("PolicyControlPlane.listSecrets")(function* (orgId: string) {
      const rows = yield* db
        .select()
        .from(scopedSecrets)
        .where(eq(scopedSecrets.orgId, orgId))
        .pipe(Effect.mapError(queryErr("listSecrets")));
      return rows.map(toSecretMetadata);
    });

    const putSecret = Effect.fn("PolicyControlPlane.putSecret")(function* (input: PutSecretInput) {
      const name = yield* validateSecretName(input.name);
      const timestamp = yield* nowIso;
      const id = yield* newId;
      const encrypted =
        input.kind === "encrypted"
          ? yield* crypto.encryptSecret({
              plaintext: input.value,
              aad: secretAad(input.orgId, name),
            })
          : null;
      const fields = {
        kind: input.kind,
        ciphertext: encrypted?.ciphertext ?? null,
        iv: encrypted?.iv ?? null,
        keyVersion: SECRET_KEY_VERSION,
        providerRefJson: input.kind === "reference" ? input.providerRef : null,
        updatedBy: input.actor,
        updatedAt: timestamp,
      };

      const auditId = yield* newId;
      const persisted = yield* db
        .transaction(
          Effect.fn("PolicyControlPlane.putSecret.tx")(function* (tx) {
            const [returned] = yield* tx
              .insert(scopedSecrets)
              .values({ id, orgId: input.orgId, name, createdAt: timestamp, ...fields })
              .onConflictDoUpdate({
                target: [scopedSecrets.orgId, scopedSecrets.name],
                set: fields,
              })
              .returning();
            yield* tx.insert(configAuditLog).values({
              id: auditId,
              orgId: input.orgId,
              scope: "org_secret",
              action: "rotate",
              key: name,
              actor: input.actor,
              summary: secretSummary({ ...input, name }),
              createdAt: timestamp,
            });
            return returned!;
          }),
        )
        .pipe(Effect.mapError(queryErr("putSecret")));
      return toSecretMetadata(persisted);
    });

    const deleteSecret = Effect.fn("PolicyControlPlane.deleteSecret")(function* (
      input: Parameters<PolicyControlPlane["Service"]["deleteSecret"]>[0],
    ) {
      const timestamp = yield* nowIso;
      const auditId = yield* newId;
      return yield* db
        .transaction(
          Effect.fn("PolicyControlPlane.deleteSecret.tx")(function* (tx) {
            const deleted = yield* tx
              .delete(scopedSecrets)
              .where(and(eq(scopedSecrets.orgId, input.orgId), eq(scopedSecrets.name, input.name)))
              .returning({ id: scopedSecrets.id });
            if (deleted.length === 0) return false;
            yield* tx.insert(configAuditLog).values({
              id: auditId,
              orgId: input.orgId,
              scope: "org_secret",
              action: "delete",
              key: input.name,
              actor: input.actor,
              summary: `Removed secret "${input.name}".`,
              createdAt: timestamp,
            });
            return true;
          }),
        )
        .pipe(Effect.mapError(queryErr("deleteSecret")));
    });

    const listAuditLog = Effect.fn("PolicyControlPlane.listAuditLog")(function* (
      orgId: string,
      limit?: number,
    ) {
      return yield* db
        .select()
        .from(configAuditLog)
        .where(eq(configAuditLog.orgId, orgId))
        .orderBy(desc(configAuditLog.createdAt))
        .limit(auditLimit(limit))
        .pipe(Effect.mapError(queryErr("listAuditLog")));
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

/** In-memory implementation for deterministic tests. */
export const layerMemory = Layer.effect(
  PolicyControlPlane,
  Effect.gen(function* () {
    const crypto = yield* PolicyCrypto.PolicyCrypto;
    const newId = (yield* SecureRandom.SecureRandom).uuidV4();

    const policies = new Map<string, StoredOrgPolicy>();
    const secrets = new Map<string, SecretMetadata>();
    const audit: Array<AuditLogEntry> = [];

    const secretKey = (orgId: string, name: string) => `${orgId}::${name}`;

    const recordAudit = Effect.fn("PolicyControlPlane.memory.recordAudit")(function* (
      entry: Omit<AuditLogEntry, "id" | "createdAt">,
    ) {
      audit.unshift({ ...entry, id: yield* newId, createdAt: yield* nowIso });
    });

    return PolicyControlPlane.of({
      getOrgPolicy: Effect.fn("PolicyControlPlane.memory.getOrgPolicy")((orgId) =>
        Effect.succeed(policies.get(orgId) ?? null),
      ),
      putOrgPolicy: Effect.fn("PolicyControlPlane.memory.putOrgPolicy")(function* (input) {
        const document = yield* validateOrgPolicyDocument(input.document);
        const etag = yield* crypto.policyEtag(document);
        const previous = policies.get(input.orgId);
        if (input.expectedEtag !== undefined && (previous?.etag ?? null) !== input.expectedEtag) {
          return yield* policyConflict();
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
      listSecrets: Effect.fn("PolicyControlPlane.memory.listSecrets")((orgId) =>
        Effect.sync(() => [...secrets.values()].filter((entry) => entry.orgId === orgId)),
      ),
      putSecret: Effect.fn("PolicyControlPlane.memory.putSecret")(function* (input) {
        const name = yield* validateSecretName(input.name);
        const meta: SecretMetadata = {
          id: yield* newId,
          orgId: input.orgId,
          name,
          kind: input.kind,
          providerRef: input.kind === "reference" ? input.providerRef : null,
          keyVersion: SECRET_KEY_VERSION,
          updatedBy: input.actor,
          updatedAt: yield* nowIso,
        };
        secrets.set(secretKey(input.orgId, name), meta);
        yield* recordAudit({
          orgId: input.orgId,
          scope: "org_secret",
          action: "rotate",
          key: name,
          actor: input.actor,
          summary: secretSummary({ ...input, name }),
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
      listAuditLog: Effect.fn("PolicyControlPlane.memory.listAuditLog")((orgId, limit) =>
        Effect.sync(() =>
          audit.filter((entry) => entry.orgId === orgId).slice(0, auditLimit(limit)),
        ),
      ),
    });
  }),
);
