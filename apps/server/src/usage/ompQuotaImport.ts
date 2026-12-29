// oxlint-disable effecttsgo/node-builtin-import -- CLI boundary for OMP's external SQLite file and opaque account keys.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const drivers = new Map([
  ["anthropic", "claudeAgent"],
  ["openai-codex", "codex"],
  ["google-antigravity", "antigravity"],
  ["kimi-code", "kimi-code"],
]);
const windows = new Map<string, readonly [string, number]>([
  ["5 Hour", ["session", 300]],
  ["5 hours", ["session", 300]],
  ["5h limit", ["session", 300]],
  ["7 Day", ["weekly", 10080]],
  ["7 days", ["weekly", 10080]],
  ["Weekly", ["weekly", 10080]],
  ["Daily", ["other", 1440]],
  ["30 days", ["monthly", 43200]],
]);

function digest(...parts: string[]) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

interface Sample {
  readonly id: number;
  readonly scope_target_key: string;
  readonly account_scope_key: string;
  readonly driver: string;
  readonly window_id: string;
  readonly window_kind: string;
  readonly window_label: string;
  readonly window_duration_mins: number | null;
  readonly observed_at: string;
  readonly used_percent: number;
  readonly resets_at: string | null;
}

function instant(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 253402300800000
  );
}

function readOmpQuota(path: string) {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    const samples: Sample[] = [];
    let skipped = 0;
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON");
    const rows = db.prepare(`
      SELECT id, recorded_at, provider, account_key, limit_id, window_label,
             used_fraction, status, resets_at
      FROM usage_history ORDER BY id
    `);
    for (const row of rows.iterate()) {
      const {
        id,
        recorded_at,
        provider,
        account_key,
        limit_id,
        window_label,
        used_fraction,
        status,
        resets_at,
      } = row;
      const driver = typeof provider === "string" ? drivers.get(provider) : undefined;
      if (
        !driver ||
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        !instant(recorded_at) ||
        typeof account_key !== "string" ||
        !account_key.trim() ||
        typeof limit_id !== "string" ||
        !limit_id.trim() ||
        typeof window_label !== "string" ||
        typeof used_fraction !== "number" ||
        !(used_fraction >= 0 && used_fraction <= 1) ||
        (status !== "ok" && status !== "warning" && status !== "exhausted")
      ) {
        skipped++;
        continue;
      }
      const window = windows.get(window_label);
      const [kind, minutes] = window ?? ["other", null];
      const account = digest(driver, account_key);
      const reset =
        instant(resets_at) &&
        resets_at > recorded_at &&
        (minutes === null || resets_at - recorded_at <= (minutes + 5) * 60_000)
          ? DateTime.formatIso(DateTime.makeUnsafe(resets_at))
          : null;
      samples.push({
        // Native AUTOINCREMENT identifiers are positive. OMP edits an existing hourly row in place.
        id: -id,
        scope_target_key: `omp:${driver}:${account}`,
        account_scope_key: `omp:${account}`,
        driver,
        window_id: `omp:${digest(limit_id, window_label)}`,
        window_kind: kind,
        window_label: window ? window_label : "Usage window",
        window_duration_mins: minutes,
        observed_at: DateTime.formatIso(DateTime.makeUnsafe(recorded_at)),
        used_percent: used_fraction * 100,
        resets_at: reset,
      });
    }
    return { samples, skipped };
  } finally {
    db.close();
  }
}

type Policy = Pick<ServerSettings, "usageHistoryRetentionDays" | "providerInstances">;

function series(sample: Sample) {
  return sample.scope_target_key + ":" + sample.window_id;
}

export function runOmpQuotaImport(
  db: NodeSqlite.DatabaseSync,
  mode: "preview" | "apply" | "delete" | "preview-delete",
  options: { sourcePath?: string; settings?: Policy; nowMs?: number } = {},
) {
  if ((mode === "apply" || mode === "delete") && !db.isTransaction) {
    throw new Error("Quota changes require the caller's import transaction.");
  }
  const hasHistory =
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'usage_quota_snapshots'",
      )
      .get() !== undefined;
  if (mode === "delete" || mode === "preview-delete") {
    if (!hasHistory) return { added: 0, corrected: 0, skipped: 0, removed: 0, changedSeries: 0 };
    const removed = Number(
      db
        .prepare(
          "SELECT count(*) AS n FROM usage_quota_snapshots WHERE scope_target_key GLOB 'omp:*'",
        )
        .get()!.n,
    );
    if (mode === "delete") {
      db.exec(`DELETE FROM usage_quota_snapshots WHERE scope_target_key GLOB 'omp:*';
        DELETE FROM usage_quota_cycles WHERE scope_target_key GLOB 'omp:*';
        DELETE FROM usage_account_epochs WHERE scope_target_key GLOB 'omp:*';`);
    }
    return { added: 0, corrected: 0, skipped: 0, removed, changedSeries: 0 };
  }
  const { settings, nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()) } = options;
  if (!settings) throw new Error("Quota import requires T3 usage access and retention settings.");
  const days = settings.usageHistoryRetentionDays;
  if (!instant(nowMs) || (days !== "unlimited" && (!Number.isSafeInteger(days) || days <= 0))) {
    throw new Error("Invalid quota retention range.");
  }
  const source = readOmpQuota(
    options.sourcePath ?? NodePath.join(NodeOS.homedir(), ".omp", "agent", "agent.db"),
  );
  const denied = new Set<string>(
    Object.values(settings.providerInstances)
      .filter((instance) => instance.usageAccess === "denied")
      .map((instance) => instance.driver),
  );
  const cutoff = days === "unlimited" ? 0 : nowMs - days * 86_400_000;
  const existing =
    !hasHistory && mode === "preview"
      ? []
      : (db
          .prepare(`
    SELECT s.*, c.closed_at FROM usage_quota_snapshots s
    JOIN usage_quota_cycles c ON c.id = s.cycle_id
    WHERE s.scope_target_key GLOB 'omp:*'
  `)
          .all() as unknown as Array<Sample & { closed_at: string | null }>);
  const retained = new Map<number, Sample>();
  const dirty = new Map<string, Sample>();
  function invalidate(sample: Sample) {
    dirty.set(series(sample), sample);
  }
  let added = 0;
  let corrected = 0;
  let skipped = source.skipped;
  let removed = 0;
  const allowed = (s: Sample) => !denied.has(s.driver) && Date.parse(s.observed_at) >= cutoff;
  for (const sample of existing) {
    if (!allowed(sample)) {
      invalidate(sample);
      removed++;
      continue;
    }
    retained.set(sample.id, sample);
    if (sample.closed_at === null && sample.resets_at && Date.parse(sample.resets_at) <= nowMs) {
      invalidate(sample);
    }
  }
  for (const sample of source.samples) {
    if (!allowed(sample) || Date.parse(sample.observed_at) > nowMs) {
      skipped++;
      continue;
    }
    const prior = retained.get(sample.id);
    if (prior) {
      if (
        series(prior) === series(sample) &&
        prior.observed_at === sample.observed_at &&
        prior.used_percent === sample.used_percent &&
        prior.resets_at === sample.resets_at
      )
        continue;
      invalidate(prior);
      corrected++;
    } else {
      added++;
    }
    retained.set(sample.id, sample);
    invalidate(sample);
  }
  const report = { added, corrected, skipped, removed, changedSeries: dirty.size };
  if (mode !== "apply" || !dirty.size) return report;
  const groups = Map.groupBy(retained.values(), series);
  const scopes = new Set<string>();
  // A correction can move an id between series. Clear both before inserting either.
  for (const { scope_target_key: scope, window_id: windowId } of dirty.values()) {
    scopes.add(scope);
    db.prepare(
      "DELETE FROM usage_quota_snapshots WHERE scope_target_key = ? AND window_id = ?",
    ).run(scope, windowId);
    db.prepare("DELETE FROM usage_quota_cycles WHERE scope_target_key = ? AND window_id = ?").run(
      scope,
      windowId,
    );
  }
  const insertCycle = db.prepare(`INSERT INTO usage_quota_cycles (
    source_kind, scope_target_key, account_scope_key, driver, window_id, window_kind,
    window_label, window_duration_mins, resets_at, started_at, closed_at, peak_used_percent,
    last_used_percent, last_observed_at, sample_count, completeness
  ) VALUES ('provider', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertSnapshot = db.prepare(`INSERT INTO usage_quota_snapshots (
    source_kind, scope_target_key, account_scope_key, driver, window_id, window_kind,
    window_label, window_duration_mins, id, used_percent, observed_at, resets_at, cycle_id
  ) VALUES ('provider', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const key of dirty.keys()) {
    const samples = groups.get(key);
    if (!samples) continue;
    samples.sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at) || b.id - a.id);
    const first = samples[0]!;
    const identity = [
      first.scope_target_key,
      first.account_scope_key,
      first.driver,
      first.window_id,
      first.window_kind,
      first.window_label,
      first.window_duration_mins,
    ];
    for (const cycle of cyclesFor(samples, nowMs)) {
      const { lastInsertRowid } = insertCycle.run(
        ...identity,
        cycle.first.resets_at,
        cycle.first.observed_at,
        cycle.closed,
        cycle.peak,
        cycle.last.used_percent,
        cycle.last.observed_at,
        cycle.samples.length,
        cycle.complete ? "complete" : "partial",
      );
      for (const sample of cycle.samples) {
        insertSnapshot.run(
          ...identity,
          sample.id,
          sample.used_percent,
          sample.observed_at,
          sample.resets_at,
          lastInsertRowid,
        );
      }
    }
  }
  for (const scope of scopes) {
    db.prepare("DELETE FROM usage_account_epochs WHERE scope_target_key = ?").run(scope);
    db.prepare(`INSERT INTO usage_account_epochs (scope_target_key, epoch_id, updated_at)
      SELECT scope_target_key, account_scope_key, MAX(last_observed_at) FROM usage_quota_cycles
      WHERE scope_target_key = ? GROUP BY scope_target_key, account_scope_key`).run(scope);
  }
  return report;
}

function* cyclesFor(samples: Sample[], nowMs: number) {
  for (let i = 0; i < samples.length;) {
    const first = samples[i]!;
    const reset = first.resets_at ? Date.parse(first.resets_at) : null;
    let peak = first.used_percent;
    let end = i + 1;
    while (end < samples.length) {
      const next = samples[end]!;
      // Unused 0% windows with rolling resetAt drift must not split into phantom 1-sample cycles.
      if (peak === 0 && next.used_percent === 0) {
        end++;
        continue;
      }
      if (
        reset === null ||
        !next.resets_at ||
        Date.parse(next.observed_at) >= reset ||
        Math.abs(Date.parse(next.resets_at) - reset) > 300_000
      )
        break;
      peak = Math.max(peak, next.used_percent);
      end++;
    }
    const last = samples[end - 1]!;
    const nextAt = samples[end]?.observed_at;
    const closed =
      reset === null
        ? last.observed_at
        : nextAt && Date.parse(nextAt) < reset
          ? nextAt
          : reset <= nowMs
            ? first.resets_at
            : null;
    const duration = first.window_duration_mins;
    const complete =
      reset !== null &&
      duration !== null &&
      end > i + 1 &&
      closed === first.resets_at &&
      reset - Date.parse(last.observed_at) <= 900_000 &&
      (first.used_percent === 0 ||
        Date.parse(first.observed_at) <= reset - duration * 60_000 + 900_000);
    yield { first, last, closed, peak, complete, samples: samples.slice(i, end) };
    i = end;
  }
}
