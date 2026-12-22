import { assert, describe, it } from "@effect/vitest";
import { IsoDateTime, SourceControlProviderKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "./Sqlite.ts";
import * as Repo from "./SourceControlRepositoryReviewers.ts";

const layerTest = Repo.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

const meituan = SourceControlProviderKind.make("meituan");
const github = SourceControlProviderKind.make("github");
const t1 = IsoDateTime.make("2026-12-20T10:00:00.000Z");
const t2 = IsoDateTime.make("2026-12-20T11:00:00.000Z");
const t3 = IsoDateTime.make("2026-12-20T12:00:00.000Z");

describe("SourceControlRepositoryReviewersRepository", () => {
  it.effect(
    "normalizes composite keys, preserves auto cache on sync failure, and keeps ignored checks when clearing manual overrides",
    () =>
      Effect.gen(function* () {
        const repo = yield* Repo.SourceControlRepositoryReviewersRepository;

        yield* repo.upsertSyncSuccess({
          provider: meituan,
          host: "GIT.SANKUAI.COM",
          repository: "SA/Web",
          autoReviewers: ["alice", "Bob", "alice", "  "],
          sourceKind: "repo_default",
          syncedAt: t1,
          updatedAt: t1,
        });

        const initial = yield* repo.get({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "sa/web",
        });
        assert.deepStrictEqual(initial, {
          provider: meituan,
          host: "git.sankuai.com",
          repository: "sa/web",
          autoReviewers: ["alice", "Bob"],
          sourceKind: "repo_default",
          syncedAt: t1,
          lastError: null,
          manualReviewers: null,
          ignoredChecks: [],
          updatedAt: t1,
        });

        // Sync failure preserves auto_reviewers_json, source_kind, synced_at.
        yield* repo.upsertSyncFailure({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "sa/web",
          lastError: "code-cli failed",
          updatedAt: t2,
        });
        const afterFailure = yield* repo.get({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "sa/web",
        });
        assert.deepStrictEqual(afterFailure?.autoReviewers, ["alice", "Bob"]);
        assert.strictEqual(afterFailure?.sourceKind, "repo_default");
        assert.strictEqual(afterFailure?.syncedAt, t1);
        assert.strictEqual(afterFailure?.lastError, "code-cli failed");

        // Manual override + ignored checks.
        yield* repo.upsertManualConfig({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "sa/web",
          manualReviewers: ["charlie"],
          ignoredChecks: ["Watt 代码质量检测"],
          updatedAt: t2,
        });
        const afterManual = yield* repo.get({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "sa/web",
        });
        assert.deepStrictEqual(afterManual?.manualReviewers, ["charlie"]);
        assert.deepStrictEqual(afterManual?.ignoredChecks, ["Watt 代码质量检测"]);

        // Clearing manual override (restore auto sync) must NOT clear ignoredChecks.
        yield* repo.upsertManualConfig({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "sa/web",
          manualReviewers: null,
          updatedAt: t3,
        });
        const afterRestore = yield* repo.get({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "sa/web",
        });
        assert.strictEqual(afterRestore?.manualReviewers, null);
        assert.deepStrictEqual(afterRestore?.ignoredChecks, ["Watt 代码质量检测"]);
        assert.deepStrictEqual(afterRestore?.autoReviewers, ["alice", "Bob"]);

        // Provider filtering and deletion.
        yield* repo.upsertManualConfig({
          provider: github,
          host: "github.com",
          repository: "acme/app",
          manualReviewers: ["octocat"],
          updatedAt: t3,
        });
        assert.strictEqual((yield* repo.list(meituan)).length, 1);
        assert.strictEqual((yield* repo.list()).length, 2);

        yield* repo.remove({ provider: github, host: "github.com", repository: "acme/app" });
        assert.strictEqual(
          yield* repo.get({ provider: github, host: "github.com", repository: "acme/app" }),
          null,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("persists and updates auto-assignment headSha dedup records", () =>
    Effect.gen(function* () {
      const repo = yield* Repo.SourceControlRepositoryReviewersRepository;
      const key = {
        provider: meituan,
        host: "GIT.SANKUAI.COM",
        repository: "SA/Web",
        number: 42,
      };
      assert.strictEqual(yield* repo.getAutoAssignment(key), null);

      yield* repo.recordAutoAssignment({
        ...key,
        headSha: "sha-1",
        assignedReviewers: ["alice", "bob"],
        assignedAt: t1,
      });
      assert.deepStrictEqual(yield* repo.getAutoAssignment(key), {
        provider: meituan,
        host: "git.sankuai.com",
        repository: "sa/web",
        number: 42,
        headSha: "sha-1",
        assignedReviewers: ["alice", "bob"],
        assignedAt: t1,
      });

      yield* repo.recordAutoAssignment({
        ...key,
        headSha: "sha-2",
        assignedReviewers: ["charlie"],
        assignedAt: t2,
      });
      assert.strictEqual((yield* repo.getAutoAssignment(key))?.headSha, "sha-2");
    }).pipe(Effect.provide(layerTest)),
  );
});
