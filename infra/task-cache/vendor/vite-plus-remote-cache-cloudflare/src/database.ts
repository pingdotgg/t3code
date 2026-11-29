// @effect-diagnostics cryptoRandomUUID:off globalConsole:off - vendored upstream protocol, not an Effect service.
import { HttpError, unavailable } from './errors.ts';
import { GRACE_SECONDS, LEASE_SECONDS } from './limits.ts';
import { measured, type Observations } from './observations.ts';

export interface Scope {
  scope_id: string;
  endpoint: string;
  repository_id: string;
  repository_owner_id: string;
  branch: string;
  policy_version: number;
  writes_enabled: number;
  // 1 when `pull_request` runs whose PR targets `branch` may also publish.
  pull_requests: number;
}
export interface Generation {
  generation_id: string;
  scope_id: string;
  value_object: string;
  blob_object: string;
  blob_id: string | null;
  value_size: number;
  blob_size: number;
}
export interface Selection extends Generation {
  kind: 'exact' | 'fallback';
  key: number[];
}
export type Entries =
  | { kind: 'exact'; entries: Generation[] }
  | { kind: 'fallback'; key: Uint8Array }
  | null;

// Preserve empty and non-UTF-8 keys as BLOBs, without text or hash conversions.
export function binary(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

export async function getScope(db: D1Database, id: string, stats?: Observations): Promise<Scope> {
  let scope: Scope | null;
  try {
    const { results } = await measured(
      db
        .prepare(`SELECT s.*, (s.writes_enabled AND d.writes_enabled) AS writes_enabled
      FROM scopes s, deployment d WHERE s.scope_id = ? AND s.enabled = 1 AND d.enabled = 1`)
        .bind(id)
        .all<Scope>(),
      stats,
    );
    scope = results[0] ?? null;
  } catch {
    unavailable();
  }
  if (!scope) throw new HttpError(404, 'unknown_scope');
  return scope;
}

export async function selectEntries(
  db: D1Database,
  scope: string,
  key: Uint8Array,
  secondary: Uint8Array,
  stats?: Observations,
): Promise<Entries> {
  // One statement reads the key's newest live entries and the association in one SQLite snapshot.
  // The association is used only when the key has no live entry.
  let results: Selection[];
  try {
    ({ results } = await measured(
      db
        .prepare(`
      SELECT * FROM (
        SELECT g.*, e.key, 'exact' AS kind, 0 AS priority, e.seq
        FROM entries e JOIN generations g ON g.generation_id = e.generation_id
        JOIN scopes s ON s.scope_id = e.scope_id CROSS JOIN deployment d
        WHERE e.scope_id = ?1 AND e.key = ?2 AND g.state = 'ready' AND g.expires_at > unixepoch()
          AND s.enabled = 1 AND d.enabled = 1
        ORDER BY e.seq DESC
        LIMIT (SELECT entries_per_key FROM scopes WHERE scope_id = ?1))
      UNION ALL
      SELECT * FROM (
        SELECT g.*, e.key, 'fallback' AS kind, 1 AS priority, e.seq
        FROM associations a JOIN entries e ON e.scope_id = a.scope_id AND e.key = a.target_key
        JOIN generations g ON g.generation_id = e.generation_id
        JOIN scopes s ON s.scope_id = e.scope_id CROSS JOIN deployment d
        WHERE a.scope_id = ?1 AND a.secondary_key = ?3 AND g.state = 'ready' AND g.expires_at > unixepoch()
          AND s.enabled = 1 AND d.enabled = 1
        LIMIT 1)
      ORDER BY priority, seq DESC`)
        .bind(scope, binary(key), binary(secondary))
        .all<Selection>(),
      stats,
    ));
  } catch {
    unavailable();
  }
  const exact = results.filter((row) => row.kind === 'exact');
  if (exact.length) return { kind: 'exact', entries: exact };
  const fallback = results[0];
  return fallback ? { kind: 'fallback', key: new Uint8Array(fallback.key) } : null;
}

export async function selectBlob(
  db: D1Database,
  scope: string,
  blob: string,
  stats?: Observations,
): Promise<Generation | null> {
  try {
    const { results } = await measured(
      db
        .prepare(`SELECT g.* FROM generations g JOIN scopes s ON s.scope_id = g.scope_id CROSS JOIN deployment d
      WHERE g.scope_id = ? AND g.blob_id = ? AND s.enabled = 1 AND d.enabled = 1
        AND ((g.state = 'ready' AND g.expires_at > unixepoch()) OR (g.state = 'retired' AND g.gc_after > unixepoch()))`)
        .bind(scope, blob)
        .all<Generation>(),
      stats,
    );
    return results[0] ?? null;
  } catch {
    unavailable();
  }
}

export async function reserve(
  db: D1Database,
  scope: Scope,
  tokenExp: number,
  bytes: number,
  stats?: Observations,
): Promise<Generation> {
  const id = crypto.randomUUID();
  const prefix = `${scope.scope_id}/${id}`;
  try {
    await measured(
      db
        .prepare(`INSERT INTO generations
      (generation_id, scope_id, state, policy_version, token_exp, lease_until, gc_after, value_object, blob_object, charged_bytes)
      VALUES (?, ?, 'uploading', ?, ?, unixepoch() + ?, unixepoch() + ?, ?, ?, ?)`)
        .bind(
          id,
          scope.scope_id,
          scope.policy_version,
          tokenExp,
          LEASE_SECONDS,
          LEASE_SECONDS + GRACE_SECONDS,
          `${prefix}/value`,
          `${prefix}/blob`,
          bytes,
        )
        .run(),
      stats,
    );
  } catch {
    unavailable();
  }
  return {
    generation_id: id,
    scope_id: scope.scope_id,
    value_object: `${prefix}/value`,
    blob_object: `${prefix}/blob`,
    blob_id: null,
    value_size: 0,
    blob_size: 0,
  };
}

export async function recordMultipart(
  db: D1Database,
  generation: Generation,
  uploadId: string,
  stats?: Observations,
): Promise<void> {
  const result = await measured(
    db
      .prepare(
        `UPDATE generations SET upload_id = ? WHERE generation_id = ? AND state = 'uploading' AND lease_until > unixepoch()`,
      )
      .bind(uploadId, generation.generation_id)
      .run(),
    stats,
  );
  if (result.meta.changes !== 1) unavailable();
}

export async function publish(
  db: D1Database,
  generation: Generation,
  key: Uint8Array,
  secondary: Uint8Array,
  stats?: Observations,
): Promise<void> {
  const actual = generation.value_size + generation.blob_size;
  let results: D1Result[];
  try {
    results = await measured(
      db.batch([
        db
          .prepare(`UPDATE generations SET state = 'ready', key = ?, secondary_key = ?, blob_id = ?,
      value_size = ?, blob_size = ?, charged_bytes = ?, upload_id = NULL,
      expires_at = unixepoch() + (SELECT retention_seconds FROM scopes WHERE scope_id = generations.scope_id),
      gc_after = unixepoch() + (SELECT retention_seconds FROM scopes WHERE scope_id = generations.scope_id)
      WHERE generation_id = ? AND state = 'uploading' AND lease_until > unixepoch() AND token_exp > unixepoch()
        AND charged_bytes >= ? AND EXISTS (
          SELECT 1 FROM scopes s, deployment d WHERE s.scope_id = generations.scope_id
            AND s.policy_version = generations.policy_version AND s.enabled = 1 AND s.writes_enabled = 1
            AND d.enabled = 1 AND d.writes_enabled = 1 AND s.charged_bytes <= s.byte_limit AND d.charged_bytes <= d.byte_limit
        ) RETURNING generation_id`)
          .bind(
            binary(key),
            binary(secondary),
            generation.blob_id,
            generation.value_size,
            generation.blob_size,
            actual,
            generation.generation_id,
            actual,
          ),
      ]),
      stats,
    );
  } catch {
    unavailable();
  }
  if (results[0]?.results.length !== 1) throw new HttpError(503, 'publication_guard');
}

export async function abandon(db: D1Database, id: string): Promise<void> {
  // Keep charges during the grace period for R2 operations that finish late.
  await db
    .prepare(`UPDATE generations SET lease_until = min(lease_until, unixepoch()), gc_after = min(gc_after, unixepoch() + ?)
    WHERE generation_id = ? AND state = 'uploading'`)
    .bind(GRACE_SECONDS, id)
    .run();
}

// R2 binding errors read "<operation>: <message> (<code>)". Code 10024 (NoSuchUpload) means the
// multipart upload no longer exists.
function uploadGone(error: unknown): boolean {
  return error instanceof Error && error.message.endsWith('(10024)');
}

export async function cleanup(env: Env): Promise<{ claimed: number; deleted: number }> {
  const limit = Number(env.GC_BATCH_SIZE);
  if (!Number.isInteger(limit) || limit < 1 || limit > 256)
    throw new Error('Invalid GC batch size');
  const claim = crypto.randomUUID();
  const claimed =
    await env.INDEX.prepare(`UPDATE generations SET state = 'deleting', gc_claim = ?, gc_after = unixepoch() + 600
    WHERE generation_id IN (SELECT generation_id FROM generations WHERE gc_after <= unixepoch() ORDER BY gc_after LIMIT ?)
    RETURNING generation_id, value_object, blob_object, upload_id`)
      .bind(claim, limit)
      .all<{
        generation_id: string;
        value_object: string;
        blob_object: string;
        upload_id: string | null;
      }>();
  const readyForDelete: typeof claimed.results = [];
  for (const generation of claimed.results) {
    if (!generation.upload_id) {
      readyForDelete.push(generation);
      continue;
    }
    try {
      // A recorded upload may already be complete, aborted, or gone: R2 doesn't check that a
      // resumed upload still exists. Only an error that confirms this lets deletion go on. Any
      // other failure keeps the generation, its charge, and its upload ID for the next retry.
      await env.ARTIFACTS.resumeMultipartUpload(generation.blob_object, generation.upload_id)
        .abort()
        .catch((error: unknown) => {
          if (!uploadGone(error)) throw error;
        });
      readyForDelete.push(generation);
    } catch {
      console.warn(
        JSON.stringify({
          operation: 'cleanup',
          error: 'deletion_failed',
          generation: generation.generation_id,
        }),
      );
    }
  }

  let deleted = 0;
  if (readyForDelete.length > 0) {
    // R2 accepts up to 1,000 keys per delete call (limit <= 256 => <= 512 keys) and D1 batch
    // collapses N round-trips into one; fall back per generation on error to keep fault isolation.
    const r2Deleted: typeof claimed.results = [];
    try {
      await env.ARTIFACTS.delete(
        readyForDelete.flatMap((generation) => [generation.value_object, generation.blob_object]),
      );
      r2Deleted.push(...readyForDelete);
    } catch {
      for (const generation of readyForDelete) {
        try {
          await env.ARTIFACTS.delete([generation.value_object, generation.blob_object]);
          r2Deleted.push(generation);
        } catch {
          console.warn(
            JSON.stringify({
              operation: 'cleanup',
              error: 'deletion_failed',
              generation: generation.generation_id,
            }),
          );
        }
      }
    }

    if (r2Deleted.length > 0) {
      try {
        // FK deletion only removes entries still selecting each generation.
        await env.INDEX.batch(
          r2Deleted.map((generation) =>
            env.INDEX.prepare(
              `DELETE FROM generations WHERE generation_id = ? AND state = 'deleting' AND gc_claim = ?`,
            ).bind(generation.generation_id, claim),
          ),
        );
        deleted = r2Deleted.length;
      } catch {
        for (const generation of r2Deleted) {
          try {
            await env.INDEX.prepare(
              `DELETE FROM generations WHERE generation_id = ? AND state = 'deleting' AND gc_claim = ?`,
            )
              .bind(generation.generation_id, claim)
              .run();
            deleted++;
          } catch {
            console.warn(
              JSON.stringify({
                operation: 'cleanup',
                error: 'deletion_failed',
                generation: generation.generation_id,
              }),
            );
          }
        }
      }
    }
  }

  await cleanAssociations(env.INDEX, limit);
  console.log(JSON.stringify({ operation: 'cleanup', claimed: claimed.results.length, deleted }));
  return { claimed: claimed.results.length, deleted };
}

async function cleanAssociations(db: D1Database, limit: number): Promise<void> {
  // Cursor bounds scanning as well as deletion, even when all associations are live.
  const batch = await db
    .prepare(`SELECT scope_id, secondary_key FROM associations
    WHERE (scope_id, secondary_key) > (SELECT scope_id, secondary_key FROM maintenance WHERE id = 1)
    ORDER BY scope_id, secondary_key LIMIT ?`)
    .bind(limit)
    .all<{ scope_id: string; secondary_key: number[] }>();
  const last = batch.results.at(-1);
  if (!last) {
    await db
      .prepare(
        `UPDATE maintenance SET scope_id = '', secondary_key = ? WHERE id = 1 AND (scope_id != '' OR length(secondary_key) > 0)`,
      )
      .bind(binary(new Uint8Array([])))
      .run();
    return;
  }
  await db.batch([
    db
      .prepare(`DELETE FROM associations WHERE (scope_id, secondary_key) IN (
      SELECT scope_id, secondary_key FROM associations
      WHERE (scope_id, secondary_key) > (SELECT scope_id, secondary_key FROM maintenance WHERE id = 1)
      ORDER BY scope_id, secondary_key LIMIT ?)
      AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.scope_id = associations.scope_id AND e.key = associations.target_key)`)
      .bind(limit),
    db
      .prepare('UPDATE maintenance SET scope_id = ?, secondary_key = ? WHERE id = 1')
      .bind(last.scope_id, binary(new Uint8Array(last.secondary_key))),
  ]);
}
