import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageReportingKind } from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import { makeLagTracker } from "../observability/EventLoopMonitor.ts";
import { estimateThreadSpend, type SpendMeter, type SpendSession } from "../usage/threadSpend.ts";
import { canonicalUpstream, makeReconciler, type ImportedUsage } from "../usage/usageImports.ts";
import type { UsageAttributedRecord } from "../usage/UsageService.ts";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  gitVersionAtLeast,
  isNonRepositoryGitStderr,
  splitNullSeparatedGitStdoutPaths,
} from "../vcs/GitVcsDriverCore.ts";
import { parseIndex, restatIndex, type IndexEntryStat } from "../vcs/gitIndexStat.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "../workspace/WorkspaceSearchIndex.ts";

interface SeededRng {
  int(min: number, maxInclusive: number): number;
  pick<T>(items: ReadonlyArray<T>): T;
  shuffle<T>(items: ReadonlyArray<T>): T[];
}

function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const nextUint32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
  return {
    int(min: number, maxInclusive: number): number {
      return min + Math.floor(nextUint32() * (maxInclusive - min + 1));
    },
    pick<T>(items: ReadonlyArray<T>): T {
      return items[Math.floor(nextUint32() * items.length)]!;
    },
    shuffle<T>(items: ReadonlyArray<T>): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(nextUint32() * (i + 1));
        const tmp = copy[i]!;
        copy[i] = copy[j]!;
        copy[j] = tmp;
      }
      return copy;
    },
  };
}

function runSeeded(seeds: ReadonlyArray<number>, check: (seed: number, rng: SeededRng) => void) {
  for (const seed of seeds) {
    try {
      check(seed, createSeededRng(seed));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Minimal failing seed=${seed}: ${detail}`, { cause: error });
    }
  }
}

const PURE_SEEDS = [17, 42, 101, 202, 303, 404, 505, 707, 1337, 2026];
const FS_SEEDS = [17, 42, 101];
const FIXED_NOW_MS = Date.parse("2026-12-15T12:00:00.000Z");

const workspaceLayer = WorkspaceEntries.layer.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const vcsLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-bug-props-vcs-",
    }),
  ),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const result = yield* vcsProcess.run({
      operation: "bug_properties.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 15_000,
    });
    return result.stdout.trim();
  });

const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents = "",
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const absolutePath = path.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
    yield* fileSystem.writeFileString(absolutePath, contents);
  });

const initCommittedRepo = Effect.fn("bug_properties.initCommittedRepo")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
  yield* git(cwd, ["init", "-b", "main"]);
  yield* git(cwd, ["config", "user.name", "T3 Property Test"]);
  yield* git(cwd, ["config", "user.email", "props@t3code.local"]);
  yield* writeTextFile(cwd, "README.md", "seed\n");
  yield* git(cwd, ["add", "README.md"]);
  yield* git(cwd, ["commit", "-m", "initial"]);
  return cwd;
});

it.layer(workspaceLayer, { excludeTestServices: true })(
  "server.workspace.listIgnoredFiles.201st_and_filtering",
  (it) => {
    it.effect(
      "finds the 201st+ ignored file by query, caps unfiltered sorted matches at 200, and drops directories",
      () =>
        Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          for (const seed of FS_SEEDS) {
            const rng = createSeededRng(seed);
            const cwd = yield* initCommittedRepo(`t3-props-ignored-${seed}-`);
            yield* writeTextFile(cwd, ".gitignore", "*.log\ncollapsed_dir/\n");
            yield* writeTextFile(cwd, "collapsed_dir/hidden.txt", "collapsed");

            const needleSuffix = `needle_${seed}_${rng.int(100, 999)}`;
            const allIgnored: string[] = [];
            for (let i = 0; i < 205; i += 1) {
              const name =
                i === 204 ? `zzz_205_${needleSuffix}.log` : `aaa_${String(i).padStart(3, "0")}.log`;
              allIgnored.push(name);
            }
            for (const name of rng.shuffle(allIgnored)) {
              yield* writeTextFile(cwd, name, `payload-${name}`);
            }

            // Unfiltered list must return the lexicographically smallest 200 files and mark truncated.
            const full = yield* workspaceEntries.listIgnoredFiles({ cwd });
            const expectedSorted = allIgnored.toSorted();
            expect(full.truncated, `seed=${seed}`).toBe(true);
            expect(full.files.length, `seed=${seed}`).toBe(200);
            expect(
              full.files.map((file) => file.path),
              `seed=${seed}`,
            ).toEqual(expectedSorted.slice(0, 200));
            expect(
              full.files.some((file) => file.path.includes("collapsed_dir")),
              `seed=${seed}`,
            ).toBe(false);

            // Query matching only the 205th sorted file must find it before the 200-item cap.
            const targeted = yield* workspaceEntries.listIgnoredFiles({
              cwd,
              query: needleSuffix.toUpperCase(),
            });
            expect(targeted.truncated, `seed=${seed}`).toBe(false);
            expect(
              targeted.files.map((file) => file.path),
              `seed=${seed}`,
            ).toEqual([`zzz_205_${needleSuffix}.log`]);
          }
        }),
    );
  },
);

it.layer(workspaceLayer, { excludeTestServices: true })(
  "server.workspace.list.ignore_and_pathspec_parity",
  (it) => {
    it.effect(
      "preserves tracked-ignored exceptions, negation, bracketed paths, submodules, and omits ignored=false",
      () =>
        Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          for (const seed of FS_SEEDS) {
            const rng = createSeededRng(seed);
            const cwd = yield* initCommittedRepo(`t3-props-list-${seed}-`);
            const bracketDir = `[id-${rng.int(1, 9)}]`;
            yield* writeTextFile(cwd, "tracked.log", "tracked-before-ignore");
            yield* writeTextFile(cwd, "mixed/keep.ts", "export const ok = 1;");
            yield* writeTextFile(cwd, `${bracketDir}/keep.ts`, "export const b = 1;");
            yield* git(cwd, ["add", "tracked.log", "mixed/keep.ts", `${bracketDir}/keep.ts`]);
            yield* git(cwd, ["commit", "-m", "track baseline"]);

            yield* writeTextFile(
              cwd,
              ".gitignore",
              "*.log\n!important.log\nmixed/\nignored_only/\n",
            );
            yield* writeTextFile(cwd, "important.log", "negated");
            yield* writeTextFile(cwd, "drop.log", "ignored");
            yield* writeTextFile(cwd, "mixed/drop.log", "ignored child");
            yield* writeTextFile(cwd, "ignored_only/temp.txt", "ignored dir");
            yield* writeTextFile(cwd, `${bracketDir}/ignored.log`, "ignored in bracket dir");

            const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
            expect(root.truncated, `seed=${seed}`).toBe(false);
            expect(
              root.entries.some((entry) => entry.path === ".git"),
              `seed=${seed}`,
            ).toBe(false);

            const byPath = new Map(root.entries.map((entry) => [entry.path, entry]));
            expect(byPath.get("tracked.log"), `seed=${seed}`).toEqual({
              path: "tracked.log",
              kind: "file",
            });
            expect(byPath.get("important.log"), `seed=${seed}`).toEqual({
              path: "important.log",
              kind: "file",
            });
            expect(byPath.get("drop.log"), `seed=${seed}`).toEqual({
              path: "drop.log",
              kind: "file",
              ignored: true,
            });
            // A folder holding tracked descendants must never be classified as ignored.
            expect(byPath.get("mixed"), `seed=${seed}`).toEqual({
              path: "mixed",
              kind: "directory",
            });
            expect(byPath.get("ignored_only"), `seed=${seed}`).toEqual({
              path: "ignored_only",
              kind: "directory",
              ignored: true,
            });

            // Entries without ignored=true must omit the ignored property completely.
            for (const entry of root.entries) {
              if ("ignored" in entry) {
                expect(entry.ignored, `seed=${seed} path=${entry.path}`).toBe(true);
              }
            }

            const bracketList = yield* workspaceEntries.list({ cwd, directoryPath: bracketDir });
            const bracketMap = new Map(bracketList.entries.map((entry) => [entry.path, entry]));
            expect(bracketMap.get(`${bracketDir}/keep.ts`), `seed=${seed}`).toEqual({
              path: `${bracketDir}/keep.ts`,
              kind: "file",
            });
            expect(bracketMap.get(`${bracketDir}/ignored.log`), `seed=${seed}`).toEqual({
              path: `${bracketDir}/ignored.log`,
              kind: "file",
              ignored: true,
            });
          }
        }),
    );
  },
);

it.layer(workspaceLayer, { excludeTestServices: true })(
  "server.workspace.paths.containment_and_normalization",
  (it) => {
    it.effect("blocks path traversal escapes and preserves valid relative containment", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-props-paths-" });
        yield* writeTextFile(root, "plain-file.txt", "not a dir");

        const normalized = yield* workspacePaths.normalizeWorkspaceRoot(root);
        expect(normalized).toBe(path.resolve(root));

        const missingExit = yield* Effect.exit(
          workspacePaths.normalizeWorkspaceRoot(path.join(root, "does-not-exist")),
        );
        expect(Exit.isFailure(missingExit)).toBe(true);

        const notDirExit = yield* Effect.exit(
          workspacePaths.normalizeWorkspaceRoot(path.join(root, "plain-file.txt")),
        );
        expect(Exit.isFailure(notDirExit)).toBe(true);

        for (const seed of PURE_SEEDS) {
          const rng = createSeededRng(seed);
          const sub = `dir_${rng.int(1, 50)}/file_${rng.int(1, 50)}.ts`;
          const inside = yield* workspacePaths.resolveRelativePathWithinRoot({
            workspaceRoot: normalized,
            relativePath: sub,
          });
          expect(inside.relativePath, `seed=${seed}`).toBe(sub);
          expect(inside.absolutePath.startsWith(normalized), `seed=${seed}`).toBe(true);

          const escapeDepth = rng.int(1, 4);
          const escapePath = `${"../".repeat(escapeDepth)}outside_${seed}.txt`;
          const escapeExit = yield* Effect.exit(
            workspacePaths.resolveRelativePathWithinRoot({
              workspaceRoot: normalized,
              relativePath: escapePath,
            }),
          );
          expect(Exit.isFailure(escapeExit), `seed=${seed}`).toBe(true);
        }
      }),
    );
  },
);

describe("server.workspace.hostDrivePath.translation", () => {
  it.effect(
    "translates Git Bash drive paths on win32 and leaves NUL or darwin paths untouched",
    () =>
      Effect.gen(function* () {
        const drives = ["c", "d", "e", "g", "z"];
        for (const seed of PURE_SEEDS) {
          const rng = createSeededRng(seed);
          const drive = rng.pick(drives);
          const rest = `work/repo-${rng.int(1, 99)}/file.ts`;
          const winResult = yield* toHostDrivePath(`/${drive}/${rest}`).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(winResult, `seed=${seed}`).toBe(`${drive.toUpperCase()}:/${rest}`);

          const darwinResult = yield* toHostDrivePath(`/${drive}/${rest}`).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
          );
          expect(darwinResult, `seed=${seed}`).toBe(`/${drive}/${rest}`);

          const nulDrive = `${drive.toUpperCase()}:\\bad\0path`;
          const linuxNulResult = yield* toHostDrivePath(nulDrive).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          expect(linuxNulResult, `seed=${seed}`).toBe(nulDrive);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.layer(workspaceLayer, { excludeTestServices: true })(
  "server.workspace.search.filters_unicode_and_ignore",
  (it) => {
    it.effect(
      "honors .ignore re-inclusion, Unicode case folding, dotfile queries, and hides .git",
      () =>
        Effect.gen(function* () {
          const cwd = yield* initCommittedRepo("t3-props-search-");
          yield* writeTextFile(cwd, ".gitignore", "ignored.txt\nreinc/\n");
          yield* writeTextFile(cwd, ".ignore", "!reinc/\n");
          yield* writeTextFile(cwd, ".env.sample", "SAMPLE_KEY=1\n");
          yield* writeTextFile(cwd, ".git/.env.sample", "PRIVATE_KEY=1\n");
          yield* writeTextFile(cwd, "src/straße.ts", "export const GRUSS = 'Café';\n");
          yield* writeTextFile(cwd, "reinc/kept.ts", "export const needle = 42;\n");
          yield* writeTextFile(cwd, "ignored.txt", "needle\n");
          yield* writeTextFile(cwd, "other/noise.ts", "export const needle = 'café';\n");

          const paths = yield* WorkspaceSearchIndex.make(cwd, "paths");
          const dotResult = yield* paths.search(".env", 20);
          expect(dotResult.entries.some((entry) => entry.path === ".env.sample")).toBe(true);
          const gitResult = yield* paths.search(".git", 20);
          expect(gitResult.entries.some((entry) => entry.path === ".gitignore")).toBe(true);
          for (const result of [dotResult, gitResult]) {
            expect(result.entries.some(({ path }) => /(^|\/)\.git(\/|$)/u.test(path))).toBe(false);
          }

          const index = yield* WorkspaceSearchIndex.make(cwd, "content");
          const content = yield* index.searchContents({
            query: "src/ café",
            limit: 20,
            caseSensitive: false,
            wholeWord: false,
            useRegex: true,
          });
          expect(content.matches.map((match) => match.path)).toEqual(["src/straße.ts"]);

          const literal = { limit: 20, caseSensitive: false, wholeWord: false, useRegex: false };
          const folded = yield* index.searchContents({ ...literal, query: "CAFÉ" });
          expect(folded.matches.map((match) => match.path).toSorted()).toEqual([
            "other/noise.ts",
            "src/straße.ts",
          ]);
          const negated = yield* index.searchContents({ ...literal, query: "!other/ needle" });
          expect(negated.matches.map((match) => match.path)).toEqual(["reinc/kept.ts"]);
        }),
    );
  },
);

describe("server.usage.threadSpend.unowned_import_invariance", () => {
  it("produces identical thread spend regardless of unowned imports, record order, and keeps period monotonicity", () => {
    const instanceA = ProviderInstanceId.make("codex-primary");
    const instanceB = ProviderInstanceId.make("codex-secondary");
    const timeZones = ["UTC", "Asia/Jakarta", "America/New_York", "Pacific/Auckland"];
    const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

    runSeeded(PURE_SEEDS, (seed, rng) => {
      const tz = rng.pick(timeZones);
      const dayMs = 24 * 60 * 60 * 1000;
      const sessions: SpendSession[] = [
        {
          instanceId: instanceA,
          nativeId: `sess-${seed}`,
          startedAt: iso(FIXED_NOW_MS - 10 * dayMs),
          completedAt: iso(FIXED_NOW_MS),
        },
      ];
      const meters: SpendMeter[] = [
        {
          provider: "codex",
          instanceIds: [instanceA],
          window: "weekly",
          monthlyUsd: 200,
          partial: false,
          snapshots: [
            {
              observedAt: iso(FIXED_NOW_MS - 6 * dayMs),
              usedPercent: 10,
              cycleId: 1,
            },
            {
              observedAt: iso(FIXED_NOW_MS - dayMs),
              usedPercent: 35,
              cycleId: 1,
            },
            {
              observedAt: iso(FIXED_NOW_MS - 1_000),
              usedPercent: 55,
              cycleId: 1,
            },
          ],
        },
      ];

      const nativeRecords: UsageAttributedRecord[] = [
        {
          sessionId: `sess-${seed}`,
          provider: "codex",
          timestampMs: FIXED_NOW_MS - 2 * dayMs,
          model: "gpt-5.4",
          tokens: rng.int(10_000, 50_000),
          costUsd: rng.int(1, 20),
          instanceIds: [instanceA],
          sourceDir: "/native/codex",
        },
        {
          sessionId: "other-session",
          provider: "codex",
          timestampMs: FIXED_NOW_MS - 2 * dayMs + 5_000,
          model: "gpt-5.4",
          tokens: rng.int(10_000, 50_000),
          costUsd: rng.int(1, 20),
          instanceIds: [instanceA],
          sourceDir: "/native/codex",
        },
        {
          sessionId: `sess-${seed}`,
          provider: "codex",
          timestampMs: FIXED_NOW_MS - 60_000,
          model: "gpt-5.4",
          tokens: rng.int(5_000, 30_000),
          costUsd: rng.int(1, 15),
          instanceIds: [instanceA],
          sourceDir: "/native/codex",
        },
        {
          sessionId: "unrelated-account",
          provider: "codex",
          timestampMs: FIXED_NOW_MS - 30_000,
          model: "gpt-5.4",
          tokens: rng.int(5_000, 30_000),
          costUsd: rng.int(1, 15),
          instanceIds: [instanceB],
          sourceDir: "/native/codex-b",
        },
      ];

      // Imported OMP/9Router rows carry instanceIds: [] and must not alter ThreadSpend.
      const unownedImports: UsageAttributedRecord[] = Array.from({ length: 150 }, (_, idx) => ({
        sessionId: idx % 2 === 0 ? `sess-${seed}` : `omp-${idx}`,
        provider: "codex",
        timestampMs: FIXED_NOW_MS - rng.int(1_000, 5 * dayMs),
        model: "gpt-5.4",
        tokens: rng.int(1_000, 100_000),
        costUsd: rng.int(1, 50),
        instanceIds: [],
        sourceDir: idx % 2 === 0 ? "import:omp:codex" : "import:9router:codex",
      }));

      const baseline = estimateThreadSpend(FIXED_NOW_MS, tz, sessions, meters, nativeRecords);
      const withImports = estimateThreadSpend(
        FIXED_NOW_MS,
        tz,
        sessions,
        meters,
        rng.shuffle([...nativeRecords, ...unownedImports]),
      );
      expect(withImports).toEqual(baseline);

      const pct = (period: typeof baseline.total) =>
        period.shares.reduce((sum, share) => sum + share.percent, 0);
      expect(pct(baseline.today)).toBeLessThanOrEqual(pct(baseline.threeDays) + 1e-9);
      expect(pct(baseline.threeDays)).toBeLessThanOrEqual(pct(baseline.sevenDays) + 1e-9);
      expect(pct(baseline.sevenDays)).toBeLessThanOrEqual(pct(baseline.total) + 1e-9);
    });
  });
});

describe("server.usage.reconciler.order_and_overlap_invariance", () => {
  it("deduplicates cross-source matches and 9Router +2000 input buffer without collapsing same-source repeats", () => {
    runSeeded(PURE_SEEDS, (seed, rng) => {
      expect(canonicalUpstream("openai-codex")).toBe("codex");
      expect(canonicalUpstream("anthropic")).toBe("claude");
      const vendor = canonicalUpstream("custom-vendor");
      expect(vendor).toMatch(/^[0-9a-f]{64}$/u);
      expect(canonicalUpstream("  custom-vendor  ")).toBe(vendor);
      expect(canonicalUpstream("another-vendor")).not.toBe(vendor);

      const at = FIXED_NOW_MS - rng.int(10_000, 90_000);
      const input = rng.int(5_000, 20_000);
      const output = rng.int(200, 3_000);
      const makeRec = (
        provider: UsageReportingKind,
        model: string,
        uncachedInputTokens: number,
        ts: number,
      ): UsageRecord<UsageReportingKind> => ({
        provider,
        timestampMs: ts,
        model,
        sessionId: `s-${seed}`,
        totals: {
          uncachedInputTokens,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: output,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: null,
      });

      // Two identical rows within one source must both survive; a cross-source routed duplicate must suppress once.
      const rows: ImportedUsage[] = [
        {
          source: "omp",
          upstream: canonicalUpstream("9router"),
          record: makeRec("codex", "cx/gpt-5.4", input + 2_000, at),
        },
        {
          source: "9router",
          upstream: "codex",
          record: makeRec("codex", "gpt-5.4", input, at + 500),
        },
        {
          source: "9router",
          upstream: "claude",
          record: makeRec("claude", "claude-sonnet-4-6", input + 100, at + 20_000),
        },
        {
          source: "9router",
          upstream: "claude",
          record: makeRec("claude", "claude-sonnet-4-6", input + 100, at + 20_000),
        },
      ];

      for (const order of [rows, rng.shuffle(rows)]) {
        const result = makeReconciler().imports(order);
        expect(result.matched).toBe(1);
        expect(result.ambiguous).toBe(0);
        expect(result.groups).toEqual(
          new Map([
            ["import:9router:codex", [rows[1]!.record]],
            ["import:9router:claude", [rows[2]!.record, rows[3]!.record]],
          ]),
        );
      }
    });
  });
});

it.layer(workspaceLayer, { excludeTestServices: true })(
  "server.vcs.gitIndexStat.bom_and_extension_safety",
  (it) => {
    it.effect(
      "preserves leading U+FEFF filenames in real Git indexes and rejects corrupted checksums",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-props-index-" });
          yield* git(cwd, ["init", "--object-format=sha1"]);
          const config = [
            ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
            "-c",
            "index.version=2",
            "-c",
            "index.skipHash=false",
            "-c",
            "core.splitIndex=false",
            "-c",
            "core.sparseCheckout=false",
          ];
          const bomName = "\uFEFFleading-bom.txt";
          yield* writeTextFile(cwd, bomName, "bom payload\n");
          yield* writeTextFile(cwd, "README.md", "seed\n");
          yield* git(cwd, [...config, "add", "--", "README.md", bomName]);

          const indexPath = path.join(cwd, ".git", "index");
          const rawIndex = yield* fileSystem.readFile(indexPath);
          const parsed = parseIndex(rawIndex);
          assert.isNotNull(parsed);
          expect(parsed.entries.some((entry) => entry.path === bomName)).toBe(true);

          runSeeded(PURE_SEEDS, (_seed, rng) => {
            const corrupted = new Uint8Array(rawIndex);
            const flipPos = rng.int(0, corrupted.length - 1);
            corrupted[flipPos] = (corrupted[flipPos]! ^ 0xff) & 0xff;
            expect(parseIndex(corrupted)).toBeNull();
          });

          const mismatchedStats: Array<IndexEntryStat | undefined> = parsed.entries.map(() => ({
            ctimeSeconds: 1,
            ctimeNanoseconds: 0,
            mtimeSeconds: 1,
            mtimeNanoseconds: 0,
            dev: 1,
            ino: 1,
            uid: 0,
            gid: 0,
            size: 10,
            kind: "symlink",
          }));
          expect(restatIndex(parsed, mismatchedStats, { verify: false })).toBeNull();

          yield* git(cwd, [
            ...config,
            "-c",
            "core.untrackedCache=true",
            "update-index",
            "--force-untracked-cache",
          ]);
          const extended = yield* fileSystem.readFile(indexPath);
          const bytes = Buffer.from(extended.buffer, extended.byteOffset, extended.byteLength);
          expect(bytes.includes("UNTR")).toBe(true);
          expect(parseIndex(extended)).toBeNull();
        }),
    );
  },
);

describe("server.observability.lagTracker.boundary_stalls", () => {
  it("never drops stalls crossing sample boundaries and resets after each take", () => {
    runSeeded(PURE_SEEDS, (_seed, rng) => {
      const timerMs = 1_000;
      const tracker = makeLagTracker(timerMs, 0);
      let now = 0;
      const normalTicks = rng.int(3, 12);
      for (let i = 0; i < normalTicks; i += 1) {
        now += timerMs;
        tracker.tick(now);
      }
      expect(tracker.take(now)).toBe(0);

      // A stall beginning right after take must be reported on the next take.
      const stallDuration = rng.int(2_500, 20_000);
      now += stallDuration;
      const reported = tracker.take(now);
      expect(reported).toBe(stallDuration - timerMs);

      now += timerMs;
      tracker.tick(now);
      expect(tracker.take(now)).toBe(0);
    });
  });
});

describe("server.utils.graphemePrefix.cluster_integrity", () => {
  it("never splits surrogate pairs, flag pairs, ZWJ families, or trailing combining marks", () => {
    const atoms = ["a", "Z", "0", " ", "🇺🇸", "🇮🇩", "👨‍👩‍👧‍👦", "e\u0301", "ကါ", "👍🏽"];
    runSeeded(PURE_SEEDS, (_seed, rng) => {
      const length = rng.int(4, 24);
      const text = Array.from({ length }, () => rng.pick(atoms)).join("");
      expect(graphemePrefix(text, 0)).toBe("");
      expect(graphemePrefix(text, -5)).toBe("");
      expect(graphemePrefix(text, text.length + 10)).toBe(text);

      for (let trial = 0; trial < 8; trial += 1) {
        const limit = rng.int(1, text.length);
        const prefix = graphemePrefix(text, limit);
        expect(prefix.length).toBeLessThanOrEqual(limit);
        expect(text.startsWith(prefix)).toBe(true);
        if (prefix.length > 0) {
          const lastUnit = prefix.charCodeAt(prefix.length - 1);
          // High surrogate (0xD800-0xDBFF) cannot terminate a valid UTF-16 grapheme prefix.
          expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff).toBe(false);
        }
        if (prefix.length < text.length) {
          const nextSlice = text.slice(prefix.length, prefix.length + 2);
          expect(/^\p{M}/u.test(nextSlice)).toBe(false);
        }
      }
    });
  });
});

it.layer(vcsLayer, { excludeTestServices: true })(
  "server.vcs.driver.read_parity_and_edge_cases",
  (it) => {
    it.effect(
      "matches real Git state across branches, detached HEAD, unborn repos, ref snapshots, and pure helpers",
      () =>
        Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;

          // Pure helpers: NUL-separated path splitting, non-repo stderr detection, version compare.
          runSeeded(PURE_SEEDS, (_seed, rng) => {
            const count = rng.int(2, 12);
            const names = Array.from({ length: count }, (_, idx) => `dir/file_${idx}.ts`);
            const joined = `${names.join("\0")}\0`;
            expect(
              splitNullSeparatedGitStdoutPaths({ stdout: joined, stdoutTruncated: false }),
            ).toEqual(names);
            expect(
              splitNullSeparatedGitStdoutPaths({
                stdout: `${names.join("\0")}\0partial_tail`,
                stdoutTruncated: true,
              }),
            ).toEqual(names);
            expect(isNonRepositoryGitStderr("fatal: not a git repository")).toBe(true);
            expect(isNonRepositoryGitStderr("fatal: ambiguous argument 'HEAD'")).toBe(false);
            const minor = rng.int(20, 48);
            expect(gitVersionAtLeast(`git version 2.${minor}.1.windows.1`, minor)).toBe(true);
            expect(gitVersionAtLeast(`git version 2.${minor}.0`, minor + 1)).toBe(false);
          });

          // Unborn repo (fresh init with no commits).
          const unbornDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-props-unborn-",
          });
          yield* git(unbornDir, ["init", "-b", "main"]);
          const unbornStatus = yield* driver.statusDetails(unbornDir);
          expect(unbornStatus.isRepo).toBe(true);
          expect(unbornStatus.branch).toBe("main");

          // Committed repo with branch switch, detached HEAD, and ref snapshot stability.
          const cwd = yield* initCommittedRepo("t3-props-vcs-");
          expect(yield* driver.readCurrentBranch(cwd)).toBe("main");
          const snapMain1 = yield* driver.readRefSnapshot(cwd);
          const snapMain2 = yield* driver.readRefSnapshot(cwd);
          assert.isNotNull(snapMain1);
          expect(snapMain2).toBe(snapMain1);

          const headSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", "--detach", headSha]);
          expect(yield* driver.readCurrentBranch(cwd)).toBeNull();
          const detachedRefs = yield* driver.readStatusRefreshRefs(cwd);
          assert.isNotNull(detachedRefs);
          const snapDetached = yield* driver.readRefSnapshot(cwd, detachedRefs);
          assert.isNotNull(snapDetached);
          expect(snapDetached).not.toBe(snapMain1);

          yield* git(cwd, ["checkout", "main"]);
          expect(yield* driver.readCurrentBranch(cwd)).toBe("main");

          // Remote presence transitions cleanly once a remote is added and refs are invalidated.
          expect((yield* driver.statusDetails(cwd)).hasOriginRemote).toBe(false);
          yield* git(cwd, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
          yield* driver.invalidateRefs(cwd);
          expect((yield* driver.statusDetails(cwd)).hasOriginRemote).toBe(true);
        }),
    );
  },
);
