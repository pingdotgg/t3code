import type { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import type { DesktopLevel, RiskClass } from "./classify.ts";
import { runVanatorMigrations } from "./vanatorMigrations.ts";

const GENESIS_PREV_HASH = "genesis";
const GLOBAL_POLICY_SCOPE = "global";

export type ConsentScope = "screenshots";
export type DesktopActionDecision = "allow" | "ask" | "refuse";
export type DesktopActionApprover = "policy" | "user" | "timeout" | "none";
export type DesktopActionOutcome = "approved" | "declined" | "timed_out" | "refused" | "allowed";

export interface DesktopPolicy {
  readonly allowlist: ReadonlyArray<string>;
  readonly sensitiveApps: ReadonlyArray<string>;
  readonly sensitiveOrigins: ReadonlyArray<string>;
}

export interface AppendDesktopActionInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId | null;
  readonly tool: string;
  readonly mode?: string | null;
  readonly riskClass: RiskClass;
  readonly args: Record<string, unknown>;
  readonly targetProcess?: string | null;
  readonly decision: DesktopActionDecision;
  readonly floorRule?: string | null;
  readonly approver: DesktopActionApprover;
  readonly outcome: DesktopActionOutcome;
}

export interface DesktopActionRow {
  readonly id: number;
  readonly occurredAt: string;
  readonly threadId: string;
  readonly providerInstanceId: string | null;
  readonly tool: string;
  readonly mode: string | null;
  readonly riskClass: string;
  readonly argsDigest: string;
  readonly targetProcess: string | null;
  readonly decision: DesktopActionDecision;
  readonly floorRule: string | null;
  readonly approver: DesktopActionApprover;
  readonly outcome: DesktopActionOutcome;
  readonly prevHash: string;
  readonly rowHash: string;
}

export class VanatorStoreError extends Schema.TaggedError<VanatorStoreError>()(
  "VanatorStoreError",
  {
    operation: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Vanator store operation "${this.operation}" failed.`;
  }
}

const DesktopLevelSchema = Schema.Literals(["read", "write", "execute", "full"]);
const isDesktopLevel = Schema.is(DesktopLevelSchema);
const isVanatorStoreError = Schema.is(VanatorStoreError);
const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeStringArray = Schema.encodeEffect(StringArrayJson);
const decodeStringArray = Schema.decodeUnknownOption(StringArrayJson);
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const RowHashPayloadJson = Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String)));
const encodeRowHashPayload = Schema.encodeEffect(RowHashPayloadJson);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Produces a key-sorted JSON-safe structure so args hashing is deterministic. */
function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export class VanatorStore extends Context.Service<
  VanatorStore,
  {
    readonly getLevel: (threadId: ThreadId) => Effect.Effect<DesktopLevel, VanatorStoreError>;
    readonly setLevel: (
      threadId: ThreadId,
      level: DesktopLevel,
    ) => Effect.Effect<void, VanatorStoreError>;
    readonly getPolicy: Effect.Effect<DesktopPolicy, VanatorStoreError>;
    readonly setAllowlist: (
      allowlist: ReadonlyArray<string>,
    ) => Effect.Effect<void, VanatorStoreError>;
    readonly setSensitiveApps: (
      sensitiveApps: ReadonlyArray<string>,
    ) => Effect.Effect<void, VanatorStoreError>;
    readonly setSensitiveOrigins: (
      sensitiveOrigins: ReadonlyArray<string>,
    ) => Effect.Effect<void, VanatorStoreError>;
    readonly grantConsent: (
      threadId: ThreadId,
      scope: ConsentScope,
    ) => Effect.Effect<void, VanatorStoreError>;
    readonly revokeConsent: (
      threadId: ThreadId,
      scope: ConsentScope,
    ) => Effect.Effect<void, VanatorStoreError>;
    readonly hasConsent: (
      threadId: ThreadId,
      scope: ConsentScope,
    ) => Effect.Effect<boolean, VanatorStoreError>;
    readonly appendAction: (
      input: AppendDesktopActionInput,
    ) => Effect.Effect<DesktopActionRow, VanatorStoreError>;
    /** Returns the id of the first row whose prev_hash or row_hash fails verification, or none. */
    readonly verifyChain: Effect.Effect<Option.Option<number>, VanatorStoreError>;
  }
>()("t3/vanator/policy/VanatorStore") {}

const storeError = (operation: string) => (cause: unknown) =>
  new VanatorStoreError({ operation, cause });

interface RawActionRow {
  readonly id: number;
  readonly occurred_at: string;
  readonly thread_id: string;
  readonly provider_instance_id: string | null;
  readonly tool: string;
  readonly mode: string | null;
  readonly risk_class: string;
  readonly args_digest: string;
  readonly target_process: string | null;
  readonly decision: DesktopActionDecision;
  readonly floor_rule: string | null;
  readonly approver: DesktopActionApprover;
  readonly outcome: DesktopActionOutcome;
  readonly prev_hash: string;
  readonly row_hash: string;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const appendLock = yield* Semaphore.make(1);

  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA foreign_keys = ON;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* sql`PRAGMA synchronous = NORMAL;`;
  yield* runVanatorMigrations();

  const sha256Hex = (value: string) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(value)).pipe(Effect.orDie);

  const computeRowHash = (fields: {
    readonly prevHash: string;
    readonly occurredAt: string;
    readonly threadId: string;
    readonly providerInstanceId: string | null;
    readonly tool: string;
    readonly mode: string | null;
    readonly riskClass: string;
    readonly argsDigest: string;
    readonly targetProcess: string | null;
    readonly decision: string;
    readonly floorRule: string | null;
    readonly approver: string;
    readonly outcome: string;
  }) =>
    // `id` is left out because AUTOINCREMENT assigns it after hashing; prev_hash fixes the order.
    encodeRowHashPayload([
      fields.prevHash,
      fields.occurredAt,
      fields.threadId,
      fields.providerInstanceId,
      fields.tool,
      fields.mode,
      fields.riskClass,
      fields.argsDigest,
      fields.targetProcess,
      fields.decision,
      fields.floorRule,
      fields.approver,
      fields.outcome,
    ]).pipe(Effect.orDie, Effect.flatMap(sha256Hex));

  const getLevel: VanatorStore["Service"]["getLevel"] = Effect.fn("VanatorStore.getLevel")(
    function* (threadId) {
      const rows = yield* sql<{ readonly level: string }>`
        SELECT level FROM desktop_policy WHERE scope = ${threadId} LIMIT 1
      `.pipe(Effect.mapError(storeError("getLevel")));
      const raw = rows[0]?.level;
      return raw !== undefined && isDesktopLevel(raw) ? raw : "read";
    },
  );

  const setLevel: VanatorStore["Service"]["setLevel"] = Effect.fn("VanatorStore.setLevel")(
    function* (threadId, level) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO desktop_policy (scope, level, allowlist, sensitive_apps, updated_at)
        VALUES (${threadId}, ${level}, '[]', '[]', ${now})
        ON CONFLICT(scope) DO UPDATE SET
          level = excluded.level,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(storeError("setLevel")));
    },
  );

  const getPolicy: VanatorStore["Service"]["getPolicy"] = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly allowlist: string;
      readonly sensitive_apps: string;
      readonly sensitive_origins: string;
    }>`
      SELECT allowlist, sensitive_apps, sensitive_origins FROM desktop_policy WHERE scope = ${GLOBAL_POLICY_SCOPE} LIMIT 1
    `.pipe(Effect.mapError(storeError("getPolicy")));
    const row = rows[0];
    if (row === undefined) {
      return { allowlist: [], sensitiveApps: [], sensitiveOrigins: [] };
    }
    return {
      allowlist: Option.getOrElse(decodeStringArray(row.allowlist), () => []),
      sensitiveApps: Option.getOrElse(decodeStringArray(row.sensitive_apps), () => []),
      sensitiveOrigins: Option.getOrElse(decodeStringArray(row.sensitive_origins), () => []),
    };
  }).pipe(Effect.withSpan("VanatorStore.getPolicy"));

  const setAllowlist: VanatorStore["Service"]["setAllowlist"] = Effect.fn(
    "VanatorStore.setAllowlist",
  )(function* (allowlist) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const encoded = yield* encodeStringArray(allowlist).pipe(Effect.orDie);
    yield* sql`
      INSERT INTO desktop_policy (scope, level, allowlist, sensitive_apps, updated_at)
      VALUES (${GLOBAL_POLICY_SCOPE}, 'read', ${encoded}, '[]', ${now})
      ON CONFLICT(scope) DO UPDATE SET
        allowlist = excluded.allowlist,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(storeError("setAllowlist")));
  });

  const setSensitiveApps: VanatorStore["Service"]["setSensitiveApps"] = Effect.fn(
    "VanatorStore.setSensitiveApps",
  )(function* (sensitiveApps) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const encoded = yield* encodeStringArray(sensitiveApps).pipe(Effect.orDie);
    yield* sql`
      INSERT INTO desktop_policy (scope, level, allowlist, sensitive_apps, updated_at)
      VALUES (${GLOBAL_POLICY_SCOPE}, 'read', '[]', ${encoded}, ${now})
      ON CONFLICT(scope) DO UPDATE SET
        sensitive_apps = excluded.sensitive_apps,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(storeError("setSensitiveApps")));
  });

  const setSensitiveOrigins: VanatorStore["Service"]["setSensitiveOrigins"] = Effect.fn(
    "VanatorStore.setSensitiveOrigins",
  )(function* (sensitiveOrigins) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const encoded = yield* encodeStringArray(sensitiveOrigins).pipe(Effect.orDie);
    yield* sql`
      INSERT INTO desktop_policy (scope, level, allowlist, sensitive_apps, sensitive_origins, updated_at)
      VALUES (${GLOBAL_POLICY_SCOPE}, 'read', '[]', '[]', ${encoded}, ${now})
      ON CONFLICT(scope) DO UPDATE SET
        sensitive_origins = excluded.sensitive_origins,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(storeError("setSensitiveOrigins")));
  });

  const grantConsent: VanatorStore["Service"]["grantConsent"] = Effect.fn(
    "VanatorStore.grantConsent",
  )(function* (threadId, scope) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO consents (thread_id, scope, granted_at, revoked_at)
      VALUES (${threadId}, ${scope}, ${now}, NULL)
      ON CONFLICT(thread_id, scope) DO UPDATE SET
        granted_at = excluded.granted_at,
        revoked_at = NULL
    `.pipe(Effect.mapError(storeError("grantConsent")));
  });

  const revokeConsent: VanatorStore["Service"]["revokeConsent"] = Effect.fn(
    "VanatorStore.revokeConsent",
  )(function* (threadId, scope) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE consents
      SET revoked_at = ${now}
      WHERE thread_id = ${threadId} AND scope = ${scope}
    `.pipe(Effect.mapError(storeError("revokeConsent")));
  });

  const hasConsent: VanatorStore["Service"]["hasConsent"] = Effect.fn("VanatorStore.hasConsent")(
    function* (threadId, scope) {
      const rows = yield* sql<{ readonly ok: number }>`
        SELECT 1 AS ok FROM consents
        WHERE thread_id = ${threadId} AND scope = ${scope} AND revoked_at IS NULL
        LIMIT 1
      `.pipe(Effect.mapError(storeError("hasConsent")));
      return rows.length > 0;
    },
  );

  const appendAction: VanatorStore["Service"]["appendAction"] = Effect.fn(
    "VanatorStore.appendAction",
  )(function* (input) {
    const canonicalArgs = yield* encodeUnknownJson(canonicalizeValue(input.args)).pipe(
      Effect.mapError(storeError("appendAction")),
    );
    const argsDigest = yield* sha256Hex(canonicalArgs);
    const occurredAt = DateTime.formatIso(yield* DateTime.now);
    const providerInstanceId = input.providerInstanceId ?? null;
    const mode = input.mode ?? null;
    const targetProcess = input.targetProcess ?? null;
    const floorRule = input.floorRule ?? null;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const previous = yield* sql<{ readonly row_hash: string }>`
            SELECT row_hash FROM desktop_actions ORDER BY id DESC LIMIT 1
          `;
          const prevHash = previous[0]?.row_hash ?? GENESIS_PREV_HASH;
          const rowHash = yield* computeRowHash({
            prevHash,
            occurredAt,
            threadId: input.threadId,
            providerInstanceId,
            tool: input.tool,
            mode,
            riskClass: input.riskClass,
            argsDigest,
            targetProcess,
            decision: input.decision,
            floorRule,
            approver: input.approver,
            outcome: input.outcome,
          });
          const inserted = yield* sql<{ readonly id: number }>`
            INSERT INTO desktop_actions (
              occurred_at,
              thread_id,
              provider_instance_id,
              tool,
              mode,
              risk_class,
              args_digest,
              target_process,
              decision,
              floor_rule,
              approver,
              outcome,
              prev_hash,
              row_hash
            )
            VALUES (
              ${occurredAt},
              ${input.threadId},
              ${providerInstanceId},
              ${input.tool},
              ${mode},
              ${input.riskClass},
              ${argsDigest},
              ${targetProcess},
              ${input.decision},
              ${floorRule},
              ${input.approver},
              ${input.outcome},
              ${prevHash},
              ${rowHash}
            )
            RETURNING id
          `;
          const id = inserted[0]?.id;
          if (id === undefined) {
            return yield* new VanatorStoreError({ operation: "appendAction" });
          }
          return {
            id,
            occurredAt,
            threadId: input.threadId,
            providerInstanceId,
            tool: input.tool,
            mode,
            riskClass: input.riskClass,
            argsDigest,
            targetProcess,
            decision: input.decision,
            floorRule,
            approver: input.approver,
            outcome: input.outcome,
            prevHash,
            rowHash,
          } satisfies DesktopActionRow;
        }),
      )
      .pipe(
        appendLock.withPermits(1),
        Effect.mapError((cause) =>
          isVanatorStoreError(cause) ? cause : storeError("appendAction")(cause),
        ),
      );
  });

  const verifyChain: VanatorStore["Service"]["verifyChain"] = Effect.gen(function* () {
    const rows = yield* sql<RawActionRow>`
      SELECT
        id,
        occurred_at,
        thread_id,
        provider_instance_id,
        tool,
        mode,
        risk_class,
        args_digest,
        target_process,
        decision,
        floor_rule,
        approver,
        outcome,
        prev_hash,
        row_hash
      FROM desktop_actions
      ORDER BY id ASC
    `.pipe(Effect.mapError(storeError("verifyChain")));

    let expectedPrevHash = GENESIS_PREV_HASH;
    for (const row of rows) {
      if (row.prev_hash !== expectedPrevHash) {
        return Option.some(row.id);
      }
      const expectedRowHash = yield* computeRowHash({
        prevHash: row.prev_hash,
        occurredAt: row.occurred_at,
        threadId: row.thread_id,
        providerInstanceId: row.provider_instance_id,
        tool: row.tool,
        mode: row.mode,
        riskClass: row.risk_class,
        argsDigest: row.args_digest,
        targetProcess: row.target_process,
        decision: row.decision,
        floorRule: row.floor_rule,
        approver: row.approver,
        outcome: row.outcome,
      });
      if (row.row_hash !== expectedRowHash) {
        return Option.some(row.id);
      }
      expectedPrevHash = row.row_hash;
    }
    return Option.none();
  }).pipe(Effect.withSpan("VanatorStore.verifyChain"));

  return VanatorStore.of({
    getLevel,
    setLevel,
    getPolicy,
    setAllowlist,
    setSensitiveApps,
    setSensitiveOrigins,
    grantConsent,
    revokeConsent,
    hasConsent,
    appendAction,
    verifyChain,
  });
});

const layerFromPath = Effect.fn("VanatorStore.layerFromPath")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
  return Layer.effect(VanatorStore, make).pipe(
    Layer.provide(
      NodeSqliteClient.layer({
        filename: dbPath,
        readerWorker: true,
        writerWorker: true,
        spanAttributes: {
          "db.name": path.basename(dbPath),
          "service.name": "t3code-server",
        },
      }),
    ),
  );
}, Layer.unwrap);

export const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerFromPath(path.join(stateDir, "vanator.sqlite"));
  }),
);
