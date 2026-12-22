import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  RepositoryReviewerSourceKind,
  SourceControlProviderKind,
  type IsoDateTime,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import {
  PersistenceDecodeError,
  PersistenceSqlError,
  type SourceControlRepositoryReviewersRepositoryError,
} from "./Errors.ts";

export interface RepositoryReviewersKey {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly repository: string;
}

export interface PullRequestAutoAssignmentKey extends RepositoryReviewersKey {
  readonly number: number;
}

export interface SourceControlRepositoryReviewersRecord {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly repository: string;
  readonly autoReviewers: ReadonlyArray<string>;
  readonly sourceKind: RepositoryReviewerSourceKind | null;
  readonly syncedAt: IsoDateTime | null;
  readonly lastError: string | null;
  readonly manualReviewers: ReadonlyArray<string> | null;
  readonly ignoredChecks: ReadonlyArray<string>;
  readonly updatedAt: IsoDateTime;
}

export interface PullRequestAutoAssignmentRecord {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly headSha: string;
  readonly assignedReviewers: ReadonlyArray<string>;
  readonly assignedAt: IsoDateTime;
}

const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeStringArray = Schema.encodeSync(StringArrayJson);
const decodeStringArray = Schema.decodeUnknownSync(StringArrayJson);

const RawRepositoryReviewersRow = Schema.Struct({
  provider: SourceControlProviderKind,
  host: Schema.String,
  repository: Schema.String,
  autoReviewersJson: Schema.String,
  sourceKind: Schema.NullOr(RepositoryReviewerSourceKind),
  syncedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  manualReviewersJson: Schema.NullOr(Schema.String),
  ignoredChecksJson: Schema.String,
  updatedAt: Schema.String,
});

const RawAutoAssignmentRow = Schema.Struct({
  provider: SourceControlProviderKind,
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  headSha: Schema.String,
  assignedReviewersJson: Schema.String,
  assignedAt: Schema.String,
});

const KeyRequest = Schema.Struct({
  provider: SourceControlProviderKind,
  host: Schema.String,
  repository: Schema.String,
});

const AutoAssignmentKeyRequest = Schema.Struct({
  provider: SourceControlProviderKind,
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
});

function normalizeRepositoryReviewersKey(key: RepositoryReviewersKey): RepositoryReviewersKey {
  return {
    provider: SourceControlProviderKind.make(key.provider.trim().toLowerCase()),
    host: key.host.trim().toLowerCase(),
    repository: key.repository.trim().toLowerCase(),
  };
}

function normalizeStringList(values: ReadonlyArray<string>): Array<string> {
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const lowered = trimmed.toLowerCase();
    if (seen.has(lowered)) continue;
    seen.add(lowered);
    normalized.push(trimmed);
  }
  return normalized;
}

function safeDecodeList(raw: string): ReadonlyArray<string> {
  try {
    return normalizeStringList(decodeStringArray(raw));
  } catch {
    return [];
  }
}

function toRecord(
  row: typeof RawRepositoryReviewersRow.Type,
): SourceControlRepositoryReviewersRecord {
  return {
    provider: row.provider,
    host: row.host,
    repository: row.repository,
    autoReviewers: safeDecodeList(row.autoReviewersJson),
    sourceKind: row.sourceKind,
    syncedAt: row.syncedAt as IsoDateTime | null,
    lastError: row.lastError,
    manualReviewers:
      row.manualReviewersJson === null ? null : safeDecodeList(row.manualReviewersJson),
    ignoredChecks: safeDecodeList(row.ignoredChecksJson),
    updatedAt: row.updatedAt as IsoDateTime,
  };
}

function toSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): SourceControlRepositoryReviewersRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause)
      : new PersistenceSqlError({ operation: sqlOperation, cause });
}

export class SourceControlRepositoryReviewersRepository extends Context.Service<
  SourceControlRepositoryReviewersRepository,
  {
    readonly list: (
      provider?: SourceControlProviderKind,
    ) => Effect.Effect<
      ReadonlyArray<SourceControlRepositoryReviewersRecord>,
      SourceControlRepositoryReviewersRepositoryError
    >;
    readonly get: (
      key: RepositoryReviewersKey,
    ) => Effect.Effect<
      SourceControlRepositoryReviewersRecord | null,
      SourceControlRepositoryReviewersRepositoryError
    >;
    readonly upsertSyncSuccess: (
      input: RepositoryReviewersKey & {
        readonly autoReviewers: ReadonlyArray<string>;
        readonly sourceKind: RepositoryReviewerSourceKind | null;
        readonly syncedAt: IsoDateTime;
        readonly updatedAt: IsoDateTime;
      },
    ) => Effect.Effect<void, SourceControlRepositoryReviewersRepositoryError>;
    readonly upsertSyncFailure: (
      input: RepositoryReviewersKey & {
        readonly lastError: string;
        readonly updatedAt: IsoDateTime;
      },
    ) => Effect.Effect<void, SourceControlRepositoryReviewersRepositoryError>;
    readonly upsertManualConfig: (
      input: RepositoryReviewersKey & {
        readonly manualReviewers?: ReadonlyArray<string> | null | undefined;
        readonly ignoredChecks?: ReadonlyArray<string> | undefined;
        readonly updatedAt: IsoDateTime;
      },
    ) => Effect.Effect<void, SourceControlRepositoryReviewersRepositoryError>;
    readonly remove: (
      key: RepositoryReviewersKey,
    ) => Effect.Effect<void, SourceControlRepositoryReviewersRepositoryError>;
    readonly getAutoAssignment: (
      key: PullRequestAutoAssignmentKey,
    ) => Effect.Effect<
      PullRequestAutoAssignmentRecord | null,
      SourceControlRepositoryReviewersRepositoryError
    >;
    readonly recordAutoAssignment: (
      input: PullRequestAutoAssignmentKey & {
        readonly headSha: string;
        readonly assignedReviewers: ReadonlyArray<string>;
        readonly assignedAt: IsoDateTime;
      },
    ) => Effect.Effect<void, SourceControlRepositoryReviewersRepositoryError>;
  }
>()("t3/persistence/SourceControlRepositoryReviewers/SourceControlRepositoryReviewersRepository") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const listAllRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RawRepositoryReviewersRow,
    execute: () => sql`
      SELECT
        provider AS "provider",
        host AS "host",
        repository AS "repository",
        auto_reviewers_json AS "autoReviewersJson",
        source_kind AS "sourceKind",
        synced_at AS "syncedAt",
        last_error AS "lastError",
        manual_reviewers_json AS "manualReviewersJson",
        ignored_checks_json AS "ignoredChecksJson",
        updated_at AS "updatedAt"
      FROM source_control_repository_reviewers
      ORDER BY provider, host, repository
    `,
  });

  const listByProviderRows = SqlSchema.findAll({
    Request: SourceControlProviderKind,
    Result: RawRepositoryReviewersRow,
    execute: (provider) => sql`
      SELECT
        provider AS "provider",
        host AS "host",
        repository AS "repository",
        auto_reviewers_json AS "autoReviewersJson",
        source_kind AS "sourceKind",
        synced_at AS "syncedAt",
        last_error AS "lastError",
        manual_reviewers_json AS "manualReviewersJson",
        ignored_checks_json AS "ignoredChecksJson",
        updated_at AS "updatedAt"
      FROM source_control_repository_reviewers
      WHERE provider = ${provider}
      ORDER BY host, repository
    `,
  });

  const getRow = SqlSchema.findOneOption({
    Request: KeyRequest,
    Result: RawRepositoryReviewersRow,
    execute: ({ provider, host, repository }) => sql`
      SELECT
        provider AS "provider",
        host AS "host",
        repository AS "repository",
        auto_reviewers_json AS "autoReviewersJson",
        source_kind AS "sourceKind",
        synced_at AS "syncedAt",
        last_error AS "lastError",
        manual_reviewers_json AS "manualReviewersJson",
        ignored_checks_json AS "ignoredChecksJson",
        updated_at AS "updatedAt"
      FROM source_control_repository_reviewers
      WHERE provider = ${provider}
        AND host = ${host}
        AND repository = ${repository}
    `,
  });

  const getAutoAssignmentRow = SqlSchema.findOneOption({
    Request: AutoAssignmentKeyRequest,
    Result: RawAutoAssignmentRow,
    execute: ({ provider, host, repository, number }) => sql`
      SELECT
        provider AS "provider",
        host AS "host",
        repository AS "repository",
        number AS "number",
        head_sha AS "headSha",
        assigned_reviewers_json AS "assignedReviewersJson",
        assigned_at AS "assignedAt"
      FROM pull_request_reviewer_auto_assignments
      WHERE provider = ${provider}
        AND host = ${host}
        AND repository = ${repository}
        AND number = ${number}
    `,
  });

  return SourceControlRepositoryReviewersRepository.of({
    list: Effect.fn("SourceControlRepositoryReviewersRepository.list")(function (provider) {
      const normalized =
        provider === undefined
          ? undefined
          : SourceControlProviderKind.make(provider.trim().toLowerCase());
      const query =
        normalized === undefined ? listAllRows(undefined) : listByProviderRows(normalized);
      return query.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.map(toRecord)),
        Effect.mapError(
          toSqlOrDecodeError(
            "listSourceControlRepositoryReviewers",
            "SourceControlRepositoryReviewers",
          ),
        ),
      );
    }),

    get: Effect.fn("SourceControlRepositoryReviewersRepository.get")(function (key) {
      return getRow(normalizeRepositoryReviewersKey(key)).pipe(
        NodeSqliteClient.readOnly,
        Effect.map((option) => (option._tag === "Some" ? toRecord(option.value) : null)),
        Effect.mapError(
          toSqlOrDecodeError(
            "getSourceControlRepositoryReviewers",
            "SourceControlRepositoryReviewers",
          ),
        ),
      );
    }),

    upsertSyncSuccess: Effect.fn("SourceControlRepositoryReviewersRepository.upsertSyncSuccess")(
      function (input) {
        const key = normalizeRepositoryReviewersKey(input);
        const autoJson = encodeStringArray(normalizeStringList(input.autoReviewers));
        return sql`
          INSERT INTO source_control_repository_reviewers (
            provider,
            host,
            repository,
            auto_reviewers_json,
            source_kind,
            synced_at,
            last_error,
            manual_reviewers_json,
            ignored_checks_json,
            updated_at
          )
          VALUES (
            ${key.provider},
            ${key.host},
            ${key.repository},
            ${autoJson},
            ${input.sourceKind},
            ${input.syncedAt},
            NULL,
            NULL,
            '[]',
            ${input.updatedAt}
          )
          ON CONFLICT (provider, host, repository)
          DO UPDATE SET
            auto_reviewers_json = excluded.auto_reviewers_json,
            source_kind = excluded.source_kind,
            synced_at = excluded.synced_at,
            last_error = NULL,
            updated_at = excluded.updated_at
        `.pipe(
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new PersistenceSqlError({
                operation: "upsertSyncSuccessSourceControlRepositoryReviewers",
                cause,
              }),
          ),
        );
      },
    ),

    upsertSyncFailure: Effect.fn("SourceControlRepositoryReviewersRepository.upsertSyncFailure")(
      function (input) {
        const key = normalizeRepositoryReviewersKey(input);
        return sql`
          INSERT INTO source_control_repository_reviewers (
            provider,
            host,
            repository,
            auto_reviewers_json,
            source_kind,
            synced_at,
            last_error,
            manual_reviewers_json,
            ignored_checks_json,
            updated_at
          )
          VALUES (
            ${key.provider},
            ${key.host},
            ${key.repository},
            '[]',
            NULL,
            NULL,
            ${input.lastError},
            NULL,
            '[]',
            ${input.updatedAt}
          )
          ON CONFLICT (provider, host, repository)
          DO UPDATE SET
            last_error = excluded.last_error,
            updated_at = excluded.updated_at
        `.pipe(
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new PersistenceSqlError({
                operation: "upsertSyncFailureSourceControlRepositoryReviewers",
                cause,
              }),
          ),
        );
      },
    ),

    upsertManualConfig: Effect.fn("SourceControlRepositoryReviewersRepository.upsertManualConfig")(
      function (input) {
        const key = normalizeRepositoryReviewersKey(input);
        const hasManual = input.manualReviewers !== undefined;
        const normalizedManual =
          input.manualReviewers === undefined || input.manualReviewers === null
            ? null
            : normalizeStringList(input.manualReviewers);
        // Empty manual override reverts to NULL (follow automatic sync cache).
        const manualJson =
          normalizedManual === null || normalizedManual.length === 0
            ? null
            : encodeStringArray(normalizedManual);
        const hasIgnored = input.ignoredChecks !== undefined;
        const ignoredJson =
          input.ignoredChecks === undefined
            ? "[]"
            : encodeStringArray(normalizeStringList(input.ignoredChecks));

        return sql
          .withTransaction(
            Effect.asVoid(
              sql`
                INSERT INTO source_control_repository_reviewers (
                  provider,
                  host,
                  repository,
                  auto_reviewers_json,
                  source_kind,
                  synced_at,
                  last_error,
                  manual_reviewers_json,
                  ignored_checks_json,
                  updated_at
                )
                VALUES (
                  ${key.provider},
                  ${key.host},
                  ${key.repository},
                  '[]',
                  NULL,
                  NULL,
                  NULL,
                  ${manualJson},
                  ${ignoredJson},
                  ${input.updatedAt}
                )
                ON CONFLICT (provider, host, repository)
                DO UPDATE SET
                  manual_reviewers_json = CASE
                    WHEN ${hasManual ? 1 : 0} = 1 THEN excluded.manual_reviewers_json
                    ELSE source_control_repository_reviewers.manual_reviewers_json
                  END,
                  ignored_checks_json = CASE
                    WHEN ${hasIgnored ? 1 : 0} = 1 THEN excluded.ignored_checks_json
                    ELSE source_control_repository_reviewers.ignored_checks_json
                  END,
                  updated_at = excluded.updated_at
              `,
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new PersistenceSqlError({
                  operation: "upsertManualConfigSourceControlRepositoryReviewers",
                  cause,
                }),
            ),
          );
      },
    ),

    remove: Effect.fn("SourceControlRepositoryReviewersRepository.remove")(function (key) {
      const normalized = normalizeRepositoryReviewersKey(key);
      return sql`
        DELETE FROM source_control_repository_reviewers
        WHERE provider = ${normalized.provider}
          AND host = ${normalized.host}
          AND repository = ${normalized.repository}
      `.pipe(
        Effect.asVoid,
        Effect.mapError(
          (cause) =>
            new PersistenceSqlError({
              operation: "removeSourceControlRepositoryReviewers",
              cause,
            }),
        ),
      );
    }),

    getAutoAssignment: Effect.fn("SourceControlRepositoryReviewersRepository.getAutoAssignment")(
      function (key) {
        const normalized = normalizeRepositoryReviewersKey(key);
        return getAutoAssignmentRow({ ...normalized, number: key.number }).pipe(
          NodeSqliteClient.readOnly,
          Effect.map((option) =>
            option._tag === "Some"
              ? {
                  provider: option.value.provider,
                  host: option.value.host,
                  repository: option.value.repository,
                  number: option.value.number,
                  headSha: option.value.headSha,
                  assignedReviewers: safeDecodeList(option.value.assignedReviewersJson),
                  assignedAt: option.value.assignedAt as IsoDateTime,
                }
              : null,
          ),
          Effect.mapError(
            toSqlOrDecodeError("getPullRequestAutoAssignment", "PullRequestReviewerAutoAssignment"),
          ),
        );
      },
    ),

    recordAutoAssignment: Effect.fn(
      "SourceControlRepositoryReviewersRepository.recordAutoAssignment",
    )(function (input) {
      const normalized = normalizeRepositoryReviewersKey(input);
      const reviewersJson = encodeStringArray(normalizeStringList(input.assignedReviewers));
      return sql`
        INSERT INTO pull_request_reviewer_auto_assignments (
          provider,
          host,
          repository,
          number,
          head_sha,
          assigned_reviewers_json,
          assigned_at
        )
        VALUES (
          ${normalized.provider},
          ${normalized.host},
          ${normalized.repository},
          ${input.number},
          ${input.headSha},
          ${reviewersJson},
          ${input.assignedAt}
        )
        ON CONFLICT (provider, host, repository, number)
        DO UPDATE SET
          head_sha = excluded.head_sha,
          assigned_reviewers_json = excluded.assigned_reviewers_json,
          assigned_at = excluded.assigned_at
      `.pipe(
        Effect.asVoid,
        Effect.mapError(
          (cause) =>
            new PersistenceSqlError({
              operation: "recordPullRequestAutoAssignment",
              cause,
            }),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(SourceControlRepositoryReviewersRepository, make);
