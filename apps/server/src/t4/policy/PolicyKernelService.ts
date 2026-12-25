import {
  BoundaryPolicyMode,
  type BoundaryPolicyRevokeInput,
  type BoundaryPolicyRule,
  BoundaryPolicyRuleId,
  type BoundaryPolicyScope,
  type BoundaryPolicySetInput,
  type BoundaryTargetKind,
  type DecisionClaimExecutionInput,
  type DecisionEnqueueInput,
  type DecisionItem,
  DecisionItemId,
  type DecisionQueueListInput,
  type DecisionResolveInput,
  DecisionStatus,
  type DecisionViewerRole,
  type PolicyEvaluateInput,
  type PolicyEvaluateResult,
} from "@t3tools/contracts/decisionQueue";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";

import { computePayloadHash } from "./canonicalJson.ts";
import * as DecisionQueueStore from "./DecisionQueueStore.ts";

const DEFAULT_LIST_LIMIT = 200;

export class PolicyValidationError extends Schema.TaggedError<PolicyValidationError>()(
  "PolicyValidationError",
  {
    field: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid policy input (${this.field}): ${this.reason}`;
  }
}

export class PolicyNotFoundError extends Schema.TaggedError<PolicyNotFoundError>()(
  "PolicyNotFoundError",
  {
    policyId: BoundaryPolicyRuleId,
  },
) {
  override get message(): string {
    return `Boundary policy ${this.policyId} was not found.`;
  }
}

export class PolicyBlockedError extends Schema.TaggedError<PolicyBlockedError>()(
  "PolicyBlockedError",
  {
    targetKind: Schema.String,
    targetId: Schema.String,
    mode: BoundaryPolicyMode,
  },
) {
  override get message(): string {
    return `Action on ${this.targetKind}:${this.targetId} is blocked by boundary policy mode '${this.mode}'.`;
  }
}

export class DecisionNotFoundError extends Schema.TaggedError<DecisionNotFoundError>()(
  "DecisionNotFoundError",
  {
    decisionId: DecisionItemId,
  },
) {
  override get message(): string {
    return `Decision ${this.decisionId} was not found.`;
  }
}

export class DecisionNotPendingError extends Schema.TaggedError<DecisionNotPendingError>()(
  "DecisionNotPendingError",
  {
    decisionId: DecisionItemId,
    currentStatus: DecisionStatus,
  },
) {
  override get message(): string {
    return `Decision ${this.decisionId} is '${this.currentStatus}' and can no longer be resolved.`;
  }
}

export class DecisionNotApprovedError extends Schema.TaggedError<DecisionNotApprovedError>()(
  "DecisionNotApprovedError",
  {
    decisionId: DecisionItemId,
    currentStatus: DecisionStatus,
  },
) {
  override get message(): string {
    return `Decision ${this.decisionId} is '${this.currentStatus}' and is not approved for execution.`;
  }
}

export class DecisionAlreadyExecutedError extends Schema.TaggedError<DecisionAlreadyExecutedError>()(
  "DecisionAlreadyExecutedError",
  {
    decisionId: DecisionItemId,
  },
) {
  override get message(): string {
    return `Decision ${this.decisionId} has already been claimed for execution.`;
  }
}

export class DecisionPayloadHashMismatchError extends Schema.TaggedError<DecisionPayloadHashMismatchError>()(
  "DecisionPayloadHashMismatchError",
  {
    decisionId: DecisionItemId,
  },
) {
  override get message(): string {
    return `Payload hash for decision ${this.decisionId} does not match the approved payload.`;
  }
}

export type PolicyKernelError =
  | DecisionQueueStore.DecisionQueueStoreError
  | PolicyValidationError
  | PolicyNotFoundError
  | PolicyBlockedError
  | DecisionNotFoundError
  | DecisionNotPendingError
  | DecisionNotApprovedError
  | DecisionAlreadyExecutedError
  | DecisionPayloadHashMismatchError;

export interface RevokePolicyResult {
  readonly rule: BoundaryPolicyRule;
  readonly quarantinedCount: number;
}

const normalizeScopeAndCompany = (
  scope: BoundaryPolicyScope,
  companyId: string | null | undefined,
): Effect.Effect<
  { readonly scope: BoundaryPolicyScope; readonly companyId: string | null },
  PolicyValidationError
> => {
  const normalizedCompanyId = companyId ?? null;
  if (scope === "company" && normalizedCompanyId === null) {
    return Effect.fail(
      new PolicyValidationError({
        field: "companyId",
        reason: "company scope requires a non-empty companyId",
      }),
    );
  }
  if (scope === "personal" && normalizedCompanyId !== null) {
    return Effect.fail(
      new PolicyValidationError({
        field: "companyId",
        reason: "personal scope must not specify a companyId",
      }),
    );
  }
  return Effect.succeed({ scope, companyId: normalizedCompanyId });
};

/**
 * Strips held private content from any decision not yet approved when queried
 * by a non-owner caller.
 */
const redactDecisionForViewer = (
  item: DecisionItem,
  viewerRole: DecisionViewerRole,
): DecisionItem => {
  if (viewerRole === "owner") return item;
  if (item.status === "approved" || item.status === "executed") return item;
  if (item.privateContent === undefined) return item;
  const { privateContent: _redacted, ...rest } = item;
  return rest;
};

const evaluateWithRule = (input: {
  readonly rule: Option.Option<BoundaryPolicyRule>;
  readonly targetKind: BoundaryTargetKind;
  readonly operation: "read" | "write";
  readonly involvesFileSharing: boolean;
}): PolicyEvaluateResult => {
  const fileSharing = input.involvesFileSharing || input.targetKind === "file-transfer";

  if (Option.isNone(input.rule)) {
    const defaultMode: BoundaryPolicyMode =
      input.targetKind === "agent-reply" ? "owner-review" : "ask-before-changes";
    if (input.operation === "read" && input.targetKind !== "agent-reply" && !fileSharing) {
      return {
        decision: "allow",
        matchedRuleId: null,
        effectiveMode: defaultMode,
        reason: "No boundary rule configured; read-only inspection is allowed by default.",
        requiresOwnerReview: false,
      };
    }
    return {
      decision: "require-decision",
      matchedRuleId: null,
      effectiveMode: defaultMode,
      reason:
        defaultMode === "owner-review"
          ? "Agent replies require owner review before release."
          : "No boundary rule configured; sensitive action requires owner decision.",
      requiresOwnerReview: defaultMode === "owner-review",
    };
  }

  const rule = input.rule.value;
  switch (rule.mode) {
    case "off":
      return {
        decision: "deny",
        matchedRuleId: rule.id,
        effectiveMode: "off",
        reason: "Boundary policy is off or revoked.",
        requiresOwnerReview: false,
      };
    case "read-only":
      if (input.operation === "write") {
        return {
          decision: "deny",
          matchedRuleId: rule.id,
          effectiveMode: "read-only",
          reason: "Boundary policy is read-only; mutations are denied.",
          requiresOwnerReview: false,
        };
      }
      if (fileSharing && !rule.allowFileSharing) {
        return {
          decision: "deny",
          matchedRuleId: rule.id,
          effectiveMode: "read-only",
          reason: "File sharing is disabled by the boundary policy.",
          requiresOwnerReview: false,
        };
      }
      return {
        decision: "allow",
        matchedRuleId: rule.id,
        effectiveMode: "read-only",
        reason: "Read operation is permitted under read-only policy.",
        requiresOwnerReview: false,
      };
    case "ask-before-changes":
      if (input.operation === "read" && !fileSharing) {
        return {
          decision: "allow",
          matchedRuleId: rule.id,
          effectiveMode: "ask-before-changes",
          reason: "Read operation is permitted under ask-before-changes policy.",
          requiresOwnerReview: false,
        };
      }
      return {
        decision: "require-decision",
        matchedRuleId: rule.id,
        effectiveMode: "ask-before-changes",
        reason: "Action requires owner approval under ask-before-changes policy.",
        requiresOwnerReview: false,
      };
    case "owner-review":
      if (input.operation === "read" && input.targetKind !== "agent-reply" && !fileSharing) {
        return {
          decision: "allow",
          matchedRuleId: rule.id,
          effectiveMode: "owner-review",
          reason: "Read operation is permitted under owner-review policy.",
          requiresOwnerReview: false,
        };
      }
      return {
        decision: "require-decision",
        matchedRuleId: rule.id,
        effectiveMode: "owner-review",
        reason: "Action is held under Owner Review until explicitly approved.",
        requiresOwnerReview: true,
      };
    case "full-access":
      if (fileSharing && !rule.allowFileSharing) {
        return {
          decision: "require-decision",
          matchedRuleId: rule.id,
          effectiveMode: "full-access",
          reason: "File sharing requires approval while allowFileSharing is disabled.",
          requiresOwnerReview: false,
        };
      }
      return {
        decision: "allow",
        matchedRuleId: rule.id,
        effectiveMode: "full-access",
        reason: "Action is allowed under full-access boundary policy.",
        requiresOwnerReview: false,
      };
  }
};

export class PolicyKernelService extends Context.Service<
  PolicyKernelService,
  {
    readonly setPolicy: (
      input: BoundaryPolicySetInput,
    ) => Effect.Effect<
      BoundaryPolicyRule,
      DecisionQueueStore.DecisionQueueStoreError | PolicyValidationError
    >;
    readonly listPolicies: (filter?: {
      readonly scope?: BoundaryPolicyScope | undefined;
      readonly companyId?: string | null | undefined;
      readonly targetKind?: BoundaryTargetKind | undefined;
    }) => Effect.Effect<
      ReadonlyArray<BoundaryPolicyRule>,
      DecisionQueueStore.DecisionQueueStoreError
    >;
    readonly revokePolicy: (
      input: BoundaryPolicyRevokeInput,
    ) => Effect.Effect<
      RevokePolicyResult,
      DecisionQueueStore.DecisionQueueStoreError | PolicyValidationError | PolicyNotFoundError
    >;
    readonly evaluateAction: (
      input: PolicyEvaluateInput,
    ) => Effect.Effect<
      PolicyEvaluateResult,
      DecisionQueueStore.DecisionQueueStoreError | PolicyValidationError
    >;
    readonly enqueueDecision: (
      input: DecisionEnqueueInput,
    ) => Effect.Effect<
      DecisionItem,
      | DecisionQueueStore.DecisionQueueStoreError
      | PolicyBlockedError
      | DecisionPayloadHashMismatchError
    >;
    readonly resolveDecision: (
      input: DecisionResolveInput,
    ) => Effect.Effect<
      DecisionItem,
      | DecisionQueueStore.DecisionQueueStoreError
      | DecisionNotFoundError
      | DecisionNotPendingError
      | DecisionPayloadHashMismatchError
    >;
    readonly claimApprovedExecution: (
      input: DecisionClaimExecutionInput,
    ) => Effect.Effect<
      DecisionItem,
      | DecisionQueueStore.DecisionQueueStoreError
      | DecisionNotFoundError
      | DecisionNotApprovedError
      | DecisionAlreadyExecutedError
      | DecisionPayloadHashMismatchError
    >;
    /** Says on a decision what became of it, where its agent and its owner look. */
    readonly noteOutcome: (input: {
      readonly decisionId: DecisionItemId;
      readonly note: string;
    }) => Effect.Effect<void, DecisionQueueStore.DecisionQueueStoreError>;
    readonly listDecisions: (
      input?: Partial<DecisionQueueListInput>,
    ) => Effect.Effect<ReadonlyArray<DecisionItem>, DecisionQueueStore.DecisionQueueStoreError>;
    readonly getDecision: (input: {
      readonly decisionId: DecisionItemId;
      readonly viewerRole?: DecisionViewerRole | undefined;
    }) => Effect.Effect<Option.Option<DecisionItem>, DecisionQueueStore.DecisionQueueStoreError>;
  }
>()("t3/t4/policy/PolicyKernelService") {}

const make = Effect.gen(function* () {
  const store = yield* DecisionQueueStore.DecisionQueueStore;
  const random = yield* SecureRandom.SecureRandom;
  const digester = yield* Digest.Digest;

  const randomHex = Effect.fn("PolicyKernelService.randomHex")(function* (bytes: number) {
    return Hex.encode(yield* random.randomBytes(bytes));
  });

  const nowIso = Effect.fn("PolicyKernelService.nowIso")(function* () {
    return DateTime.formatIso(yield* DateTime.now);
  });

  const setPolicy: PolicyKernelService["Service"]["setPolicy"] = Effect.fn(
    "PolicyKernelService.setPolicy",
  )(function* (input) {
    const normalized = yield* normalizeScopeAndCompany(input.scope, input.companyId);
    const id = input.id ?? BoundaryPolicyRuleId.make(`pol-${yield* randomHex(8)}`);
    const updatedAt = yield* nowIso();
    return yield* store.upsertPolicy({
      id,
      scope: normalized.scope,
      companyId: normalized.companyId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      mode: input.mode,
      allowFileSharing: input.allowFileSharing ?? false,
      updatedAt,
    });
  });

  const listPolicies: PolicyKernelService["Service"]["listPolicies"] = Effect.fn(
    "PolicyKernelService.listPolicies",
  )(function* (filter) {
    return yield* store.listPolicies(filter);
  });

  const revokePolicy: PolicyKernelService["Service"]["revokePolicy"] = Effect.fn(
    "PolicyKernelService.revokePolicy",
  )(function* (input) {
    const now = yield* nowIso();
    const reason = input.reason ?? "Policy revoked";

    if (input.id !== undefined) {
      const existing = yield* store.findPolicyById(input.id);
      if (Option.isNone(existing)) {
        return yield* new PolicyNotFoundError({ policyId: input.id });
      }
      return yield* store.revokePolicyAndQuarantine({
        rule: existing.value,
        reason,
        now,
      });
    }

    if (input.targetKind === undefined || input.targetId === undefined) {
      return yield* new PolicyValidationError({
        field: "targetKind/targetId",
        reason: "provide either policy id or (scope, targetKind, targetId) to revoke",
      });
    }
    const scope: BoundaryPolicyScope =
      input.scope ?? (input.companyId != null ? "company" : "personal");
    const normalized = yield* normalizeScopeAndCompany(scope, input.companyId);
    const id = BoundaryPolicyRuleId.make(`pol-${yield* randomHex(8)}`);

    return yield* store.revokePolicyAndQuarantine({
      rule: {
        id,
        scope: normalized.scope,
        companyId: normalized.companyId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        mode: "off",
        allowFileSharing: false,
        updatedAt: now,
      },
      reason,
      now,
    });
  });

  const evaluateAction: PolicyKernelService["Service"]["evaluateAction"] = Effect.fn(
    "PolicyKernelService.evaluateAction",
  )(function* (input) {
    const scope: BoundaryPolicyScope =
      input.scope ?? (input.companyId != null ? "company" : "personal");
    const normalized = yield* normalizeScopeAndCompany(scope, input.companyId);
    const rule = yield* store.findMatchingPolicy({
      scope: normalized.scope,
      companyId: normalized.companyId,
      targetKind: input.targetKind,
      targetId: input.targetId,
    });
    return evaluateWithRule({
      rule,
      targetKind: input.targetKind,
      operation: input.operation ?? "write",
      involvesFileSharing: input.involvesFileSharing ?? false,
    });
  });

  const enqueueDecision: PolicyKernelService["Service"]["enqueueDecision"] = Effect.fn(
    "PolicyKernelService.enqueueDecision",
  )(function* (input) {
    const companyId = input.companyId ?? null;
    const scope: BoundaryPolicyScope = companyId === null ? "personal" : "company";
    const matchedPolicy = yield* store.findMatchingPolicy({
      scope,
      companyId,
      targetKind: input.targetKind,
      targetId: input.targetId,
    });
    if (Option.isSome(matchedPolicy) && matchedPolicy.value.mode === "off") {
      return yield* new PolicyBlockedError({
        targetKind: input.targetKind,
        targetId: input.targetId,
        mode: matchedPolicy.value.mode,
      });
    }

    const payloadHash =
      input.payloadHash ??
      (yield* computePayloadHash(
        input.payload !== undefined
          ? input.payload
          : {
              kind: input.kind,
              companyId,
              targetKind: input.targetKind,
              targetId: input.targetId,
              proposedAction: input.proposedAction,
              payloadPreview: input.payloadPreview,
              privateContent: input.privateContent ?? null,
            },
      ).pipe(Effect.provideService(Digest.Digest, digester)));

    const createdAt = yield* nowIso();
    const id = DecisionItemId.make(`dec-${yield* randomHex(8)}`);
    const candidate: DecisionItem = {
      id,
      kind: input.kind,
      status: "pending",
      companyId,
      actorAgent: input.actorAgent,
      sourceThreadId: input.sourceThreadId ?? null,
      targetKind: input.targetKind,
      targetId: input.targetId,
      targetLabel: input.targetLabel,
      summary: input.summary,
      proposedAction: input.proposedAction,
      payloadPreview: input.payloadPreview,
      payloadHash,
      ...(input.privateContent === undefined ? {} : { privateContent: input.privateContent }),
      decisionNote: null,
      decidedBy: null,
      createdAt,
      decidedAt: null,
      executedAt: null,
    };

    const { item, inserted } = yield* store.insertDecisionIdempotent({
      item: candidate,
      idempotencyKey: input.idempotencyKey ?? null,
    });
    if (!inserted && item.payloadHash !== payloadHash) {
      return yield* new DecisionPayloadHashMismatchError({ decisionId: item.id });
    }
    return item;
  });

  const resolveDecision: PolicyKernelService["Service"]["resolveDecision"] = Effect.fn(
    "PolicyKernelService.resolveDecision",
  )(function* (input) {
    const decidedAt = yield* nowIso();
    const updated = yield* store.resolvePendingDecision({
      decisionId: input.decisionId,
      resolution: input.resolution,
      decidedBy: input.decidedBy,
      decisionNote: input.decisionNote ?? null,
      decidedAt,
      expectedPayloadHash: input.expectedPayloadHash,
    });
    if (Option.isSome(updated)) {
      return updated.value;
    }

    const existing = yield* store.findDecisionById(input.decisionId);
    if (Option.isNone(existing)) {
      return yield* new DecisionNotFoundError({ decisionId: input.decisionId });
    }
    if (existing.value.status !== "pending") {
      return yield* new DecisionNotPendingError({
        decisionId: input.decisionId,
        currentStatus: existing.value.status,
      });
    }
    if (
      input.expectedPayloadHash !== undefined &&
      existing.value.payloadHash !== input.expectedPayloadHash
    ) {
      return yield* new DecisionPayloadHashMismatchError({ decisionId: input.decisionId });
    }
    return yield* new DecisionNotPendingError({
      decisionId: input.decisionId,
      currentStatus: existing.value.status,
    });
  });

  const claimApprovedExecution: PolicyKernelService["Service"]["claimApprovedExecution"] =
    Effect.fn("PolicyKernelService.claimApprovedExecution")(function* (input) {
      const executedAt = yield* nowIso();
      const claimed = yield* store.claimApprovedExecution({
        decisionId: input.decisionId,
        expectedPayloadHash: input.expectedPayloadHash,
        executedAt,
      });
      if (Option.isSome(claimed)) {
        return claimed.value;
      }

      const existing = yield* store.findDecisionById(input.decisionId);
      if (Option.isNone(existing)) {
        return yield* new DecisionNotFoundError({ decisionId: input.decisionId });
      }
      if (existing.value.payloadHash !== input.expectedPayloadHash) {
        return yield* new DecisionPayloadHashMismatchError({ decisionId: input.decisionId });
      }
      if (existing.value.status === "executed" || existing.value.executedAt !== null) {
        return yield* new DecisionAlreadyExecutedError({ decisionId: input.decisionId });
      }
      return yield* new DecisionNotApprovedError({
        decisionId: input.decisionId,
        currentStatus: existing.value.status,
      });
    });

  const listDecisions: PolicyKernelService["Service"]["listDecisions"] = Effect.fn(
    "PolicyKernelService.listDecisions",
  )(function* (input) {
    const viewerRole: DecisionViewerRole = input?.viewerRole ?? "agent";
    const items = yield* store.listDecisions({
      companyId: input?.companyId,
      actorAgent: input?.actorAgent,
      kind: input?.kind,
      status: input?.status,
      statuses: input?.statuses,
      sourceThreadId: input?.sourceThreadId,
      excludeQuarantined: viewerRole !== "owner",
      limit: input?.limit ?? DEFAULT_LIST_LIMIT,
    });
    return items.map((item) => redactDecisionForViewer(item, viewerRole));
  });

  const getDecision: PolicyKernelService["Service"]["getDecision"] = Effect.fn(
    "PolicyKernelService.getDecision",
  )(function* ({ decisionId, viewerRole = "agent" }) {
    const found = yield* store.findDecisionById(decisionId);
    return Option.map(found, (item) => redactDecisionForViewer(item, viewerRole));
  });

  return PolicyKernelService.of({
    setPolicy,
    listPolicies,
    revokePolicy,
    evaluateAction,
    enqueueDecision,
    resolveDecision,
    claimApprovedExecution,
    noteOutcome: store.setDecisionNote,
    listDecisions,
    getDecision,
  });
});

export const layer = Layer.effect(PolicyKernelService, make);
