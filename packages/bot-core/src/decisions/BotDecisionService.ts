import {
  DEFAULT_BOT_PROTECTED_DOMAINS,
  type BotAutonomyPolicy,
  type BotAutonomyPolicyGetInput,
  type BotAutonomyPolicySetInput,
  type BotDecision,
  type BotDecisionId,
  type BotDecisionListInput,
  type BotDecisionListResult,
  type BotDecisionMutationResult,
  type BotDecisionProposeInput,
  type BotDecisionResolution,
  type BotDecisionResolveInput,
  type BotDecisionRisk,
  type BotDecisionState,
  type BotId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { ensureBotDecisionsSchema } from "./schema.ts";

export class BotDecisionStorageError extends Schema.TaggedError<BotDecisionStorageError>()(
  "BotDecisionStorageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `Decision storage is inconsistent: ${this.detail}.`;
  }
}

export class BotDecisionNotFoundError extends Schema.TaggedError<BotDecisionNotFoundError>()(
  "BotDecisionNotFoundError",
  { decisionId: Schema.String },
) {
  override get message(): string {
    return "The decision does not exist.";
  }
}

export class BotDecisionStateError extends Schema.TaggedError<BotDecisionStateError>()(
  "BotDecisionStateError",
  {
    decisionId: Schema.String,
    state: Schema.String,
  },
) {
  override get message(): string {
    return `The decision is no longer pending (state: ${this.state}).`;
  }
}

export class BotDecisionValidationError extends Schema.TaggedError<BotDecisionValidationError>()(
  "BotDecisionValidationError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `The decision input is invalid: ${this.detail}.`;
  }
}

export type BotDecisionServiceError =
  | BotDecisionStorageError
  | BotDecisionNotFoundError
  | BotDecisionStateError
  | BotDecisionValidationError
  | Schema.SchemaError
  | SqlError.SqlError;

export interface EvaluateAutonomyDecisionInput {
  readonly policy: BotAutonomyPolicy;
  readonly actionClass: string;
  readonly risk: BotDecisionRisk;
}

export interface EvaluateAutonomyDecisionResult {
  readonly autoExecute: boolean;
  readonly reason: string;
}

const GENERIC_ACTION_CLASSES: ReadonlySet<string> = new Set([
  "*",
  "all",
  "any",
  "default",
  "custom",
  "mcp_tool",
]);

const normalizeActionClass = (actionClass: string) => actionClass.trim().toLowerCase();

const normalizeDomainToken = (domain: string) =>
  domain
    .trim()
    .toLowerCase()
    .replace(/[.*]+$/, "");

const withProtectedDomainFloor = (domains: ReadonlyArray<string>): Array<string> => {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const domain of [...DEFAULT_BOT_PROTECTED_DOMAINS, ...domains]) {
    const normalized = domain.trim().toLowerCase();
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
};

export const matchesProtectedDomain = (
  actionClass: string,
  protectedDomains: ReadonlyArray<string>,
): boolean => {
  const normalized = normalizeActionClass(actionClass);
  for (const domain of withProtectedDomainFloor(protectedDomains)) {
    const token = normalizeDomainToken(domain);
    if (token.length === 0) continue;
    if (normalized === token || normalized.startsWith(`${token}.`) || normalized.includes(token)) {
      return true;
    }
  }
  return false;
};

const isAutoAllowedClass = (
  actionClass: string,
  autoAllowedClasses: ReadonlyArray<string>,
): boolean => {
  const normalized = normalizeActionClass(actionClass);
  return autoAllowedClasses.some((entry) => normalizeActionClass(entry) === normalized);
};

export const evaluateAutonomyDecision = (
  input: EvaluateAutonomyDecisionInput,
): EvaluateAutonomyDecisionResult => {
  if (matchesProtectedDomain(input.actionClass, input.policy.protectedDomains)) {
    return {
      autoExecute: false,
      reason: "The action class sits inside a protected domain and always requires approval.",
    };
  }
  if (input.risk === "high") {
    return { autoExecute: false, reason: "High-risk actions always require approval." };
  }
  const allowed = isAutoAllowedClass(input.actionClass, input.policy.autoAllowedClasses);
  switch (input.policy.level) {
    case "co-build":
      return {
        autoExecute: false,
        reason: "Co-build posture requires human approval for every action.",
      };
    case "co-pilot":
      if (allowed && input.risk === "low") {
        return {
          autoExecute: true,
          reason: "Co-pilot auto-executes low-risk actions in auto-allowed classes.",
        };
      }
      return {
        autoExecute: false,
        reason: allowed
          ? "Co-pilot requires approval for medium-risk actions."
          : "The action class is not auto-allowed.",
      };
    case "autopilot":
      if (allowed || input.risk === "low") {
        return {
          autoExecute: true,
          reason: "Autopilot auto-executes low-risk actions and auto-allowed classes.",
        };
      }
      return {
        autoExecute: false,
        reason: "Autopilot requires approval for medium-risk actions outside auto-allowed classes.",
      };
  }
};

export class BotDecisionService extends Context.Service<
  BotDecisionService,
  {
    readonly getAutonomyPolicy: (
      input: BotAutonomyPolicyGetInput,
    ) => Effect.Effect<BotAutonomyPolicy, BotDecisionServiceError>;
    readonly setAutonomyPolicy: (
      input: BotAutonomyPolicySetInput,
    ) => Effect.Effect<BotAutonomyPolicy, BotDecisionServiceError>;
    readonly proposeDecision: (
      input: BotDecisionProposeInput,
    ) => Effect.Effect<BotDecision, BotDecisionServiceError>;
    readonly getDecision: (input: {
      readonly decisionId: BotDecisionId;
    }) => Effect.Effect<BotDecision, BotDecisionServiceError>;
    readonly listDecisions: (
      input: BotDecisionListInput,
    ) => Effect.Effect<BotDecisionListResult, BotDecisionServiceError>;
    readonly resolveDecision: (
      input: BotDecisionResolveInput,
    ) => Effect.Effect<BotDecisionMutationResult, BotDecisionServiceError>;
    readonly expireStaleDecisions: (
      nowIso: string,
    ) => Effect.Effect<number, BotDecisionServiceError>;
    readonly findPendingByActionClass: (input: {
      readonly botId: BotId;
      readonly actionClass: string;
    }) => Effect.Effect<Option.Option<BotDecision>, BotDecisionServiceError>;
    readonly consumeApprovedGrant: (input: {
      readonly botId: BotId;
      readonly actionClass: string;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<Option.Option<BotDecisionId>, BotDecisionServiceError>;
    readonly markExecuted: (input: {
      readonly decisionId: BotDecisionId;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<boolean, BotDecisionServiceError>;
  }
>()("@t3tools/bot-core/decisions/BotDecisionService") {}

interface PolicyRow {
  readonly bot_id: string;
  readonly level: BotAutonomyPolicy["level"];
  readonly auto_allowed_classes_json: string;
  readonly protected_domains_json: string;
  readonly max_runs_per_day: number;
  readonly require_verification_before_ship: number;
  readonly updated_at: string;
}

interface DecisionRow {
  readonly id: string;
  readonly bot_id: string;
  readonly thread_id: string | null;
  readonly action_class: string;
  readonly action_kind: BotDecision["actionKind"];
  readonly title: string;
  readonly summary: string;
  readonly evidence_json: string;
  readonly proposed_action_json: string;
  readonly risk: BotDecision["risk"];
  readonly state: BotDecision["state"];
  readonly resolution_note: string | null;
  readonly created_at: string;
  readonly expires_at: string | null;
  readonly resolved_at: string | null;
}

const isoFromMillis = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const currentIso = Effect.map(Clock.currentTimeMillis, isoFromMillis);
const decodeStringArray = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeStringArray = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeJsonUnknown = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const clampLimit = (limit: number | undefined, fallback: number) =>
  Math.min(Math.max(limit ?? fallback, 1), 200);

const DEFAULT_LIST_LIMIT = 50;
export const DEFAULT_MAX_RUNS_PER_DAY = 12;

const RESOLUTION_TO_STATE: Record<BotDecisionResolution, BotDecisionState> = {
  approve: "approved",
  approve_auto: "approved_auto",
  tweak: "tweaked",
  reject: "rejected",
};

const SECRET_KEY_FRAGMENTS = [
  "accesstoken",
  "refreshtoken",
  "pkceverifier",
  "password",
  "secret",
] as const;

const containsSecretKey = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(containsSecretKey);
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([key, entry]) => {
    const normalizedKey = key.toLowerCase().replace(/[-_\s]/g, "");
    if (SECRET_KEY_FRAGMENTS.some((fragment) => normalizedKey.includes(fragment))) return true;
    return containsSecretKey(entry);
  });
};

const normalizeListInput = Effect.fn("BotDecisionService.normalizeListInput")(function* (
  values: ReadonlyArray<string>,
  field: string,
) {
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return yield* new BotDecisionValidationError({
        detail: `${field} entries must be non-empty strings.`,
      });
    }
    const lowered = trimmed.toLowerCase();
    if (seen.has(lowered)) continue;
    seen.add(lowered);
    normalized.push(lowered);
  }
  return normalized;
});

const make = Effect.gen(function* () {
  yield* ensureBotDecisionsSchema();
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const decodeStoredArray = (json: string, detail: string) =>
    decodeStringArray(json).pipe(Effect.mapError(() => new BotDecisionStorageError({ detail })));

  const policyFromRow = Effect.fnUntraced(function* (row: PolicyRow) {
    const autoAllowedClasses = yield* decodeStoredArray(
      row.auto_allowed_classes_json,
      `autonomy policy for bot ${row.bot_id} has malformed auto_allowed_classes_json`,
    );
    const protectedDomains = withProtectedDomainFloor(
      yield* decodeStoredArray(
        row.protected_domains_json,
        `autonomy policy for bot ${row.bot_id} has malformed protected_domains_json`,
      ),
    );
    return {
      botId: row.bot_id as BotId,
      level: row.level,
      autoAllowedClasses: autoAllowedClasses as BotAutonomyPolicy["autoAllowedClasses"],
      protectedDomains: protectedDomains as BotAutonomyPolicy["protectedDomains"],
      maxRunsPerDay: row.max_runs_per_day,
      requireVerificationBeforeShip: row.require_verification_before_ship !== 0,
      updatedAt: row.updated_at,
    } satisfies BotAutonomyPolicy;
  });

  const rowToDecision = Effect.fnUntraced(function* (row: DecisionRow) {
    const evidence = yield* decodeStoredArray(
      row.evidence_json,
      `decision ${row.id} has malformed evidence_json`,
    );
    return {
      id: row.id as BotDecisionId,
      botId: row.bot_id as BotId,
      threadId: row.thread_id as ThreadId | null,
      actionClass: row.action_class as BotDecision["actionClass"],
      actionKind: row.action_kind,
      title: row.title as BotDecision["title"],
      summary: row.summary,
      evidence,
      proposedActionJson: row.proposed_action_json,
      risk: row.risk,
      state: row.state,
      resolutionNote: row.resolution_note,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      resolvedAt: row.resolved_at,
    } satisfies BotDecision;
  });

  const getAutonomyPolicy: BotDecisionService["Service"]["getAutonomyPolicy"] = Effect.fn(
    "BotDecisionService.getAutonomyPolicy",
  )(function* (input) {
    const rows = yield* sql<PolicyRow>`
      SELECT * FROM bot_autonomy_policies WHERE bot_id = ${input.botId} LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) {
      return {
        botId: input.botId,
        level: "co-build",
        autoAllowedClasses: [],
        protectedDomains: [...DEFAULT_BOT_PROTECTED_DOMAINS],
        maxRunsPerDay: DEFAULT_MAX_RUNS_PER_DAY,
        requireVerificationBeforeShip: true,
        updatedAt: yield* currentIso,
      } satisfies BotAutonomyPolicy;
    }
    return yield* policyFromRow(row);
  });

  const writePolicy = Effect.fnUntraced(function* (policy: BotAutonomyPolicy) {
    const autoAllowedClassesJson = yield* encodeStringArray([...policy.autoAllowedClasses]);
    const protectedDomainsJson = yield* encodeStringArray([...policy.protectedDomains]);
    yield* sql`
      INSERT INTO bot_autonomy_policies (
        bot_id, level, auto_allowed_classes_json, protected_domains_json,
        max_runs_per_day, require_verification_before_ship, updated_at
      ) VALUES (
        ${policy.botId}, ${policy.level}, ${autoAllowedClassesJson}, ${protectedDomainsJson},
        ${policy.maxRunsPerDay}, ${policy.requireVerificationBeforeShip ? 1 : 0}, ${policy.updatedAt}
      )
      ON CONFLICT(bot_id) DO UPDATE SET
        level = excluded.level,
        auto_allowed_classes_json = excluded.auto_allowed_classes_json,
        protected_domains_json = excluded.protected_domains_json,
        max_runs_per_day = excluded.max_runs_per_day,
        require_verification_before_ship = excluded.require_verification_before_ship,
        updated_at = excluded.updated_at
    `;
  });

  const setAutonomyPolicy: BotDecisionService["Service"]["setAutonomyPolicy"] = Effect.fn(
    "BotDecisionService.setAutonomyPolicy",
  )(function* (input) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* getAutonomyPolicy({ botId: input.botId });
        const autoAllowedClasses =
          input.autoAllowedClasses === undefined
            ? current.autoAllowedClasses
            : yield* normalizeListInput(input.autoAllowedClasses, "autoAllowedClasses");
        const protectedDomains = withProtectedDomainFloor(
          input.protectedDomains === undefined
            ? current.protectedDomains
            : yield* normalizeListInput(input.protectedDomains, "protectedDomains"),
        );
        const maxRunsPerDay = input.maxRunsPerDay ?? current.maxRunsPerDay;
        if (!Number.isInteger(maxRunsPerDay) || maxRunsPerDay < 1) {
          return yield* new BotDecisionValidationError({
            detail: "maxRunsPerDay must be a positive integer.",
          });
        }
        const next: BotAutonomyPolicy = {
          botId: input.botId,
          level: input.level ?? current.level,
          autoAllowedClasses,
          protectedDomains,
          maxRunsPerDay,
          requireVerificationBeforeShip:
            input.requireVerificationBeforeShip ?? current.requireVerificationBeforeShip,
          updatedAt: yield* currentIso,
        };
        yield* writePolicy(next);
        return next;
      }),
    );
  });

  const proposeDecision: BotDecisionService["Service"]["proposeDecision"] = Effect.fn(
    "BotDecisionService.proposeDecision",
  )(function* (input) {
    if (input.actionClass.trim().length === 0) {
      return yield* new BotDecisionValidationError({
        detail: "actionClass must be a non-empty string.",
      });
    }
    if (input.title.trim().length === 0) {
      return yield* new BotDecisionValidationError({
        detail: "title must be a non-empty string.",
      });
    }
    const proposed = yield* decodeJsonUnknown(input.proposedActionJson).pipe(
      Effect.mapError(
        () => new BotDecisionValidationError({ detail: "proposedActionJson must be valid JSON." }),
      ),
    );
    if (containsSecretKey(proposed)) {
      return yield* new BotDecisionValidationError({
        detail:
          "proposedActionJson must not contain access tokens, refresh tokens, PKCE verifiers, passwords, or secrets.",
      });
    }
    const now = yield* currentIso;
    const id = (yield* random.uuidV4()) as BotDecisionId;
    const evidence = input.evidence ?? [];
    const evidenceJson = yield* encodeStringArray([...evidence]);
    const decision: BotDecision = {
      id,
      botId: input.botId,
      threadId: input.threadId ?? null,
      actionClass: input.actionClass,
      actionKind: input.actionKind,
      title: input.title,
      summary: input.summary,
      evidence,
      proposedActionJson: input.proposedActionJson,
      risk: input.risk,
      state: "pending",
      resolutionNote: null,
      createdAt: now,
      expiresAt: input.expiresAt ?? null,
      resolvedAt: null,
    };
    yield* sql`
      INSERT INTO bot_decisions (
        id, bot_id, thread_id, action_class, action_kind, title, summary, evidence_json,
        proposed_action_json, risk, state, resolution_note, created_at, expires_at, resolved_at
      ) VALUES (
        ${decision.id}, ${decision.botId}, ${decision.threadId}, ${decision.actionClass},
        ${decision.actionKind}, ${decision.title}, ${decision.summary}, ${evidenceJson},
        ${decision.proposedActionJson}, ${decision.risk}, ${decision.state},
        ${decision.resolutionNote}, ${decision.createdAt}, ${decision.expiresAt},
        ${decision.resolvedAt}
      )
    `;
    return decision;
  });

  const getDecision: BotDecisionService["Service"]["getDecision"] = Effect.fn(
    "BotDecisionService.getDecision",
  )(function* (input) {
    const rows = yield* sql<DecisionRow>`
      SELECT * FROM bot_decisions WHERE id = ${input.decisionId} LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) {
      return yield* new BotDecisionNotFoundError({ decisionId: input.decisionId });
    }
    return yield* rowToDecision(row);
  });

  const listDecisions: BotDecisionService["Service"]["listDecisions"] = Effect.fn(
    "BotDecisionService.listDecisions",
  )(function* (input) {
    const limit = clampLimit(input.limit, DEFAULT_LIST_LIMIT);
    const clauses = [sql`1=1`];
    if (input.botId !== undefined) clauses.push(sql`bot_id = ${input.botId}`);
    if (input.state !== undefined) clauses.push(sql`state = ${input.state}`);
    const rows = yield* sql<DecisionRow>`
      SELECT * FROM bot_decisions
      WHERE ${sql.and(clauses)}
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}
    `;
    return { decisions: yield* Effect.forEach(rows, rowToDecision) };
  });

  const resolveDecision: BotDecisionService["Service"]["resolveDecision"] = Effect.fn(
    "BotDecisionService.resolveDecision",
  )(function* (input) {
    const now = yield* currentIso;
    const initial = yield* getDecision({ decisionId: input.decisionId });
    if (initial.state !== "pending") {
      return yield* new BotDecisionStateError({
        decisionId: initial.id,
        state: initial.state,
      });
    }
    // Committed outside the resolution transaction so the expiry persists even though resolution fails.
    if (initial.expiresAt !== null && initial.expiresAt <= now) {
      yield* sql`
        UPDATE bot_decisions SET state = 'expired' WHERE id = ${initial.id} AND state = 'pending'
      `;
      return yield* new BotDecisionStateError({
        decisionId: initial.id,
        state: "expired",
      });
    }
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const decision = yield* getDecision({ decisionId: input.decisionId });
        if (decision.state !== "pending") {
          return yield* new BotDecisionStateError({
            decisionId: decision.id,
            state: decision.state,
          });
        }

        const nextState = RESOLUTION_TO_STATE[input.resolution];
        const note = input.note ?? null;
        const claimed = yield* sql<{ readonly id: string }>`
          UPDATE bot_decisions
          SET state = ${nextState}, resolution_note = ${note}, resolved_at = ${now}
          WHERE id = ${decision.id}
            AND state = 'pending'
            AND (expires_at IS NULL OR expires_at > ${now})
          RETURNING id
        `;
        if (claimed.length !== 1) {
          const latest = yield* getDecision({ decisionId: input.decisionId });
          return yield* new BotDecisionStateError({
            decisionId: latest.id,
            state: latest.state === "pending" ? "expired" : latest.state,
          });
        }

        let promotedActionClass: string | null = null;
        if (input.resolution === "approve_auto") {
          const policy = yield* getAutonomyPolicy({ botId: decision.botId });
          const normalized = normalizeActionClass(decision.actionClass);
          if (
            decision.actionKind !== "custom" &&
            !GENERIC_ACTION_CLASSES.has(normalized) &&
            !matchesProtectedDomain(decision.actionClass, policy.protectedDomains) &&
            decision.risk !== "high"
          ) {
            if (!isAutoAllowedClass(decision.actionClass, policy.autoAllowedClasses)) {
              yield* writePolicy({
                ...policy,
                autoAllowedClasses: [
                  ...policy.autoAllowedClasses,
                  normalized,
                ] as BotAutonomyPolicy["autoAllowedClasses"],
                updatedAt: now,
              });
            }
            promotedActionClass = normalized;
          }
        }

        return {
          decision: {
            ...decision,
            state: nextState,
            resolutionNote: note,
            resolvedAt: now,
          },
          promotedActionClass:
            promotedActionClass as BotDecisionMutationResult["promotedActionClass"],
        };
      }),
    );
  });

  const expireStaleDecisions: BotDecisionService["Service"]["expireStaleDecisions"] = Effect.fn(
    "BotDecisionService.expireStaleDecisions",
  )(function* (nowIso) {
    const rows = yield* sql<{ readonly id: string }>`
      UPDATE bot_decisions
      SET state = 'expired'
      WHERE state = 'pending' AND expires_at IS NOT NULL AND expires_at <= ${nowIso}
      RETURNING id
    `;
    return rows.length;
  });

  const findPendingByActionClass: BotDecisionService["Service"]["findPendingByActionClass"] =
    Effect.fn("BotDecisionService.findPendingByActionClass")(function* (input) {
      const normalized = normalizeActionClass(input.actionClass);
      if (normalized.length === 0) return Option.none();
      const now = yield* currentIso;
      const rows = yield* sql<DecisionRow>`
        SELECT * FROM bot_decisions
        WHERE bot_id = ${input.botId}
          AND state = 'pending'
          AND lower(trim(action_class)) = ${normalized}
          AND (expires_at IS NULL OR expires_at > ${now})
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `;
      const row = rows[0];
      return row === undefined ? Option.none() : Option.some(yield* rowToDecision(row));
    });

  const consumeApprovedGrant: BotDecisionService["Service"]["consumeApprovedGrant"] = Effect.fn(
    "BotDecisionService.consumeApprovedGrant",
  )(function* (input) {
    const normalized = normalizeActionClass(input.actionClass);
    if (normalized.length === 0) return Option.none();
    const now = input.nowIso ?? (yield* currentIso);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const candidates = yield* sql<{ readonly id: string }>`
          SELECT id FROM bot_decisions
          WHERE bot_id = ${input.botId}
            AND state IN ('approved', 'approved_auto')
            AND executed_at IS NULL
            AND lower(trim(action_class)) = ${normalized}
          ORDER BY resolved_at DESC, id DESC
          LIMIT 1
        `;
        const candidate = candidates[0];
        if (candidate === undefined) return Option.none();
        const claimed = yield* sql<{ readonly id: string }>`
          UPDATE bot_decisions
          SET executed_at = ${now}
          WHERE id = ${candidate.id} AND executed_at IS NULL
          RETURNING id
        `;
        return claimed[0] === undefined
          ? Option.none()
          : Option.some(claimed[0].id as BotDecisionId);
      }),
    );
  });

  const markExecuted: BotDecisionService["Service"]["markExecuted"] = Effect.fn(
    "BotDecisionService.markExecuted",
  )(function* (input) {
    const now = input.nowIso ?? (yield* currentIso);
    const claimed = yield* sql<{ readonly id: string }>`
      UPDATE bot_decisions
      SET executed_at = ${now}
      WHERE id = ${input.decisionId}
        AND state IN ('approved', 'approved_auto')
        AND executed_at IS NULL
      RETURNING id
    `;
    return claimed.length === 1;
  });

  return BotDecisionService.of({
    getAutonomyPolicy,
    setAutonomyPolicy,
    proposeDecision,
    getDecision,
    listDecisions,
    resolveDecision,
    expireStaleDecisions,
    findPendingByActionClass,
    consumeApprovedGrant,
    markExecuted,
  });
});

export const layer: Layer.Layer<BotDecisionService, SqlError.SqlError, SqlClient.SqlClient> =
  Layer.effect(BotDecisionService, make).pipe(Layer.provide(SecureRandom.layerWebCrypto));
