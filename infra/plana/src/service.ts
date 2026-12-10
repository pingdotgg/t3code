import { settingsHoldCredential } from "@t3tools/client-runtime/settings-credentials";
import { ManagedPolicyDocument, type AuditLogEntry, type StoredOrgPolicy } from "@t3tools/contracts";
import {
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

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

export interface EffectiveOrgPolicy {
  readonly orgId: string;
  readonly version: number;
  readonly etag: string;
  readonly document: ManagedPolicyDocument;
}

export class PolicyStorage extends Context.Service<
  PolicyStorage,
  {
    readonly getPolicy: (orgId: string) => Effect.Effect<StoredOrgPolicy | null, PolicyStoreError>;
    readonly writePolicyAndAudit: (input: {
      readonly orgId: string;
      readonly expectedVersion: number | null;
      readonly policy: StoredOrgPolicy;
      readonly audit: AuditLogEntry;
    }) => Effect.Effect<"ok" | "conflict", PolicyStoreError>;
    readonly listAuditLog: (
      orgId: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, PolicyStoreError>;
  }
>()("t3code-plana-policy/service/PolicyStorage") {}

export class PolicyControlPlane extends Context.Service<
  PolicyControlPlane,
  {
    readonly getOrgPolicy: (
      orgId: string,
    ) => Effect.Effect<EffectiveOrgPolicy, PolicyStoreError>;
    readonly putOrgPolicy: (input: {
      readonly orgId: string;
      readonly document: unknown;
      readonly actor: string;
      /** Optional optimistic concurrency precondition: string ETag to match, `"*"` to require existing, or null to require absent. */
      readonly expectedEtag?: string | null | undefined;
    }) => Effect.Effect<
      StoredOrgPolicy,
      PolicyValidationError | PolicyConflictError | PolicyStoreError
    >;
    readonly listAuditLog: (
      orgId: string,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, PolicyStoreError>;
  }
>()("t3code-plana-policy/service/PolicyControlPlane") {}

const encoder = new TextEncoder();
const encodePolicyJson = Schema.encodeEffect(Schema.fromJsonString(ManagedPolicyDocument));

/** Computes a strong 24-hex-char ETag over the canonical JSON encoding of `document`. */
export const computePolicyEtag = Effect.fn("PolicyControlPlane.computePolicyEtag")(function* (
  document: ManagedPolicyDocument,
) {
  const json = yield* encodePolicyJson(document).pipe(Effect.orDie);
  const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", encoder.encode(json)));
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `"${hex.slice(0, 24)}"`;
});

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

const policyConflict = () =>
  new PolicyConflictError({ message: "Policy has changed since it was loaded; reload and retry." });

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const auditLimit = (limit = 50) => Math.max(1, Math.min(200, Math.trunc(limit)));

const make = Effect.gen(function* () {
  const storage = yield* PolicyStorage;

  const getOrgPolicy = Effect.fn("PolicyControlPlane.getOrgPolicy")(function* (orgId: string) {
    const stored = yield* storage.getPolicy(orgId);
    if (stored !== null) {
      return {
        orgId: stored.orgId,
        version: stored.version,
        etag: stored.etag,
        document: stored.document,
      };
    }
    return {
      orgId,
      version: 0,
      etag: yield* computePolicyEtag(STARTING_ORG_POLICY),
      document: STARTING_ORG_POLICY,
    };
  });

  const putOrgPolicy = Effect.fn("PolicyControlPlane.putOrgPolicy")(function* (
    input: Parameters<PolicyControlPlane["Service"]["putOrgPolicy"]>[0],
  ) {
    const document = yield* validateOrgPolicyDocument(input.document);
    const etag = yield* computePolicyEtag(document);
    const previous = yield* storage.getPolicy(input.orgId);

    const { expectedEtag } = input;
    if (expectedEtag === "*") {
      if (previous === null) return yield* policyConflict();
    } else if (expectedEtag === null) {
      if (previous !== null) return yield* policyConflict();
    } else if (typeof expectedEtag === "string") {
      const currentEtag =
        previous === null ? yield* computePolicyEtag(STARTING_ORG_POLICY) : previous.etag;
      if (currentEtag !== expectedEtag) return yield* policyConflict();
    }

    const timestamp = yield* nowIso;
    const nextPolicy: StoredOrgPolicy = {
      orgId: input.orgId,
      version: (previous?.version ?? 0) + 1,
      etag,
      document,
      updatedBy: input.actor,
      updatedAt: timestamp,
    };
    const audit: AuditLogEntry = {
      // @effect-diagnostics cryptoRandomUUIDInEffect:off -- Uses WebCrypto randomUUID directly without SecureRandom wrapper.
      id: crypto.randomUUID(),
      orgId: input.orgId,
      scope: "org_policy",
      action: previous === null ? "create" : "update",
      key: "policy",
      actor: input.actor,
      summary: `Updated org policy to v${nextPolicy.version} (${document.organization}).`,
      createdAt: timestamp,
    };

    const outcome = yield* storage.writePolicyAndAudit({
      orgId: input.orgId,
      expectedVersion: previous?.version ?? null,
      policy: nextPolicy,
      audit,
    });
    if (outcome === "conflict") return yield* policyConflict();
    return nextPolicy;
  });

  const listAuditLog = Effect.fn("PolicyControlPlane.listAuditLog")(function* (
    orgId: string,
    limit?: number,
  ) {
    return yield* storage.listAuditLog(orgId, auditLimit(limit));
  });

  return PolicyControlPlane.of({
    getOrgPolicy,
    putOrgPolicy,
    listAuditLog,
  });
});

export const layer = Layer.effect(PolicyControlPlane, make);
