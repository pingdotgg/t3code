import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  GitManagerError,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent,
} from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexUsageHistory from "../usage/CodexUsageHistory.ts";
import * as UsageQuotaHistoryService from "../usage/UsageQuotaHistoryService.ts";
import * as UsageService from "../usage/UsageService.ts";
import { readThreadSpend } from "../usage/quotaEfficiencyAttribution.ts";
import { purgeUsageImports, readUsageImports } from "../usage/usageImports.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "../vcs/VcsAutomaticFetchInterval.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "../workspace/WorkspaceSearchIndex.ts";

interface RootWorkflowState {
  local: VcsStatusLocalResult;
  remote: VcsStatusRemoteResult | null;
  remoteError?: GitManagerError | undefined;
}

const makeLocalStatus = (
  refName: string,
  overrides?: Partial<VcsStatusLocalResult>,
): VcsStatusLocalResult => ({
  isRepo: true,
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: "https://github.com",
  },
  hasPrimaryRemote: true,
  isDefaultRef: refName === "main",
  refName,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  ...overrides,
});

const makeRemoteStatus = (headRef: string, prNumber: number | null): VcsStatusRemoteResult => ({
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr:
    prNumber === null
      ? null
      : {
          number: prNumber,
          title: `PR ${prNumber}`,
          url: `https://github.com/pingdotgg/t3code/pull/${prNumber}`,
          baseRef: "main",
          headRef,
          state: "open",
        },
});

function makeTwoRootBroadcasterLayer(roots: Record<string, RootWorkflowState>) {
  const stateFor = (cwd: string) => {
    const entry = roots[cwd];
    if (entry === undefined) throw new Error(`Unexpected root cwd: ${cwd}`);
    return entry;
  };
  const workflowImpl: Partial<GitWorkflowService.GitWorkflowService["Service"]> = {
    repositoryRoot: (cwd) => Effect.sync(() => (stateFor(cwd).local.isRepo ? cwd : null)),
    localStatus: ({ cwd }) => Effect.sync(() => stateFor(cwd).local),
    currentBranch: (cwd) => Effect.sync(() => stateFor(cwd).local.refName),
    upstreamDivergence: () => Effect.succeed(null),
    remoteStatus: ({ cwd }) =>
      Effect.suspend(() => {
        const s = stateFor(cwd);
        return s.remoteError ? Effect.fail(s.remoteError) : Effect.succeed(s.remote);
      }),
    invalidateLocalStatus: () => Effect.void,
    invalidateRemoteStatus: () => Effect.void,
    invalidateStatus: () => Effect.void,
    readStatusRefreshRefs: (cwd) => Effect.sync(() => stateFor(cwd).local.refName ?? "none"),
    readStatusPoll: () => Effect.succeed(null),
    readRefSnapshot: (cwd, refs) =>
      Effect.sync(() => `${refs ?? stateFor(cwd).local.refName ?? "none"}\0`),
    headPath: () => Effect.succeed(null),
  };
  const workflowLayer = Layer.effect(
    GitWorkflowService.GitWorkflowService,
    Effect.map(GitWorkflowService.GitWorkflowService, (service) => ({
      ...service,
      ...workflowImpl,
    })),
  ).pipe(
    Layer.provide(GitWorkflowService.layerGitOnly),
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provide(gitLayer),
  );

  const backgroundLayer = BackgroundPolicy.layer.pipe(
    Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    Layer.provide(ServerSettings.layerTest({})),
  );

  return VcsStatusBroadcaster.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
        ),
        Path.layer,
      ),
    ),
    Layer.provide(backgroundLayer),
    Layer.provide(
      Layer.succeed(
        VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
        Effect.succeed(Duration.seconds(30)),
      ),
    ),
    Layer.provide(workflowLayer),
  );
}

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    const result = yield* process.run({
      operation: "invariant_proofs.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 15_000,
    });
    return result.stdout.trim();
  });

const makeLinkedWorktreesFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-inv-wt-" });
  const w1 = path.join(root, "w1");
  const w2 = path.join(root, "w2");
  yield* fs.makeDirectory(w1, { recursive: true });
  yield* runGit(w1, ["init", "-b", "branch-a"]);
  yield* runGit(w1, ["config", "user.name", "T3 Invariant"]);
  yield* runGit(w1, ["config", "user.email", "invariant@example.com"]);
  yield* fs.writeFileString(path.join(w1, "shared.txt"), "base-v1\n");
  yield* runGit(w1, ["add", "shared.txt"]);
  yield* runGit(w1, ["commit", "-m", "init"]);
  yield* runGit(w1, ["worktree", "add", "-b", "branch-b", w2]);
  return { root, w1, w2 };
});

function formatCodexTranscript(
  sessionId: string,
  timestamp: string,
  turnId: string,
  totalTokens: number,
): string {
  const inputTokens = Math.floor(totalTokens * 0.7);
  const outputTokens = totalTokens - inputTokens;
  return (
    [
      JSON.stringify({ type: "session_meta", timestamp, payload: { id: sessionId } }),
      JSON.stringify({
        type: "turn_context",
        timestamp,
        payload: { model: "gpt-5.3-codex", turn_id: turnId },
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp,
        payload: {
          response_id: `resp-${turnId}`,
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        },
      }),
    ].join("\n") + "\n"
  );
}

function setupUsageFixture(input: {
  readonly prefix: string;
  readonly instances: ReadonlyArray<{
    readonly id: ProviderInstanceId;
    readonly folder: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly totalTokens: number;
  }>;
  readonly ratesResponse?: () => Effect.Effect<Response>;
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: `t3-inv-usage-${input.prefix}-` });
    yield* TestClock.setTime(Date.parse("2026-12-10T10:00:00Z"));

    const managedById: Record<
      string,
      {
        readonly driver: ProviderDriverKind;
        readonly config: { readonly setupMode: "managed"; readonly homePath: string };
        readonly enabled: true;
        readonly usageAccess: "allowed";
      }
    > = {};

    for (const inst of input.instances) {
      const dir = path.join(home, inst.folder);
      const dayDir = path.join(dir, "sessions", "2026", "12", "10");
      yield* fs.makeDirectory(dayDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(dayDir, `${inst.folder}.jsonl`),
        formatCodexTranscript(
          inst.sessionId,
          "2026-12-10T08:00:00Z",
          inst.turnId,
          inst.totalTokens,
        ),
      );
      managedById[inst.id] = {
        driver: ProviderDriverKind.make("codex"),
        config: { setupMode: "managed", homePath: dir },
        enabled: true,
        usageAccess: "allowed",
      };
    }

    const envLayers = Layer.mergeAll(
      Sqlite.layerMemory,
      ServerSettings.layerTest({ providerInstances: managedById }),
      ServerConfig.layerTest(process.cwd(), path.join(home, `state-${input.prefix}`)),
      Layer.succeed(HostProcess.Platform, "linux"),
      Layer.succeed(HostProcess.Hostname, "invariant-usage-host"),
      Layer.succeed(HostProcess.HomeDirectory, home),
      Layer.succeed(HostProcess.Environment, {
        HOME: home,
        GROK_HOME: path.join(home, "grok"),
        PI_CODING_AGENT_DIR: path.join(home, "pi"),
        OPENCODE_DATA_DIR: path.join(home, "opencode"),
        ANTIGRAVITY_DATA_DIR: path.join(home, "antigravity"),
        XDG_CONFIG_HOME: path.join(home, "config"),
        APPDATA: path.join(home, "config"),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          (input.ratesResponse ? input.ratesResponse() : Effect.succeed(Response.json({}))).pipe(
            Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
          ),
        ),
      ),
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

    const coreDeps = Layer.fresh(CursorUsageAccounts.layer).pipe(
      Layer.provide(CursorAccountReader.layer),
      Layer.provideMerge(AntigravityUsage.layer),
      Layer.provideMerge(
        Layer.succeed(MuseUsageHome.MuseUsageHome, {
          resolve: () => Effect.succeedSome(undefined),
        }),
      ),
      Layer.provideMerge(ProviderHostLive.layer),
      Layer.provideMerge(CodexUsageHistory.layer),
      Layer.provideMerge(
        BackgroundPolicy.layer.pipe(
          Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
        ),
      ),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(envLayers),
    );
    const context = yield* Layer.build(
      Layer.provideMerge(UsageQuotaHistoryService.layer, coreDeps),
    );
    const usage = yield* UsageService.make.pipe(Effect.provideContext(context));

    return {
      usage,
      managedById,
      usageQuotaHistory: Context.get(context, UsageQuotaHistoryService.UsageQuotaHistoryService),
      serverSettings: Context.get(context, ServerSettings.ServerSettingsService),
      sql: Context.get(context, SqlClient.SqlClient),
    };
  });
}

describe("INV-N1 (bounded): VcsStatusBroadcaster two-worktree, two-subscriber orderings", () => {
  type FaultKind = "cancel-s1" | "refresh" | "remote-error";
  const orderedPairs: ReadonlyArray<{ readonly first: FaultKind; readonly second: FaultKind }> = [
    { first: "cancel-s1", second: "refresh" },
    { first: "cancel-s1", second: "remote-error" },
    { first: "refresh", second: "cancel-s1" },
    { first: "refresh", second: "remote-error" },
    { first: "remote-error", second: "cancel-s1" },
    { first: "remote-error", second: "refresh" },
  ];

  it.effect.each(orderedPairs)(
    "bounded ordering $first -> $second preserves two-worktree isolation, surviving subscriber, and branch/remote coherence",
    ({ first: firstFault, second: secondFault }) => {
      const w1 = "/wt-a";
      const w2 = "/wt-b";
      const roots: Record<string, RootWorkflowState> = {
        [w1]: { local: makeLocalStatus("feature/a1"), remote: makeRemoteStatus("feature/a1", 101) },
        [w2]: { local: makeLocalStatus("feature/b1"), remote: makeRemoteStatus("feature/b1", 202) },
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: w1 });
        yield* broadcaster.getStatus({ cwd: w2 });

        const s1Events: Array<VcsStatusStreamEvent> = [];
        const s2Events: Array<VcsStatusStreamEvent> = [];
        const w2Events: Array<VcsStatusStreamEvent> = [];
        const s1Ready = yield* Deferred.make<void>();
        const s2Ready = yield* Deferred.make<void>();
        const w2Ready = yield* Deferred.make<void>();

        const collect = (
          cwd: string,
          target: Array<VcsStatusStreamEvent>,
          ready: Deferred.Deferred<void>,
          includeRemote: boolean,
        ) =>
          broadcaster.streamStatus({ cwd, includeRemote }).pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                target.push(event);
              }).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
            ),
            Effect.forkScoped,
          );

        const s1Fiber = yield* collect(w1, s1Events, s1Ready, true);
        const s2Fiber = yield* collect(w1, s2Events, s2Ready, true);
        const w2Fiber = yield* collect(w2, w2Events, w2Ready, false);
        yield* Effect.all([
          Deferred.await(s1Ready),
          Deferred.await(s2Ready),
          Deferred.await(w2Ready),
        ]);

        const applyFault = (fault: FaultKind, step: number) =>
          Effect.gen(function* () {
            if (fault === "cancel-s1") {
              yield* Fiber.interrupt(s1Fiber);
              return;
            }
            if (fault === "refresh") {
              const nextBranch = `feature/a-next-${step}`;
              roots[w1]!.local = makeLocalStatus(nextBranch, { hasWorkingTreeChanges: true });
              roots[w1]!.remote = makeRemoteStatus(nextBranch, 100 + step);
              roots[w1]!.remoteError = undefined;
              yield* broadcaster.refreshStatus(w1);
              return;
            }
            roots[w1]!.local = makeLocalStatus(roots[w1]!.local.refName ?? "feature/a1", {
              hasWorkingTreeChanges: true,
              workingTree: { files: [], insertions: step, deletions: 0 },
            });
            roots[w1]!.remoteError = new GitManagerError({
              operation: "invariant.remoteError",
              cwd: w1,
              detail: "simulated remote failure",
            });
            const exit = yield* Effect.exit(broadcaster.refreshStatus(w1));
            assert.isTrue(Exit.isFailure(exit));
            roots[w1]!.remoteError = undefined;
          });

        yield* applyFault(firstFault, 1);
        yield* applyFault(secondFault, 2);

        roots[w1]!.local = makeLocalStatus("feature/a-final");
        roots[w1]!.remote = makeRemoteStatus("feature/a-final", 199);
        yield* broadcaster.refreshStatus(w1);
        yield* Effect.yieldNow;

        let reducedS2: VcsStatusResult | null = null;
        for (const event of s2Events) {
          reducedS2 = applyGitStatusStreamEvent(reducedS2, event);
          if (reducedS2.pr !== null) {
            assert.equal(reducedS2.pr.headRef, reducedS2.refName);
          }
        }
        assert.equal(reducedS2?.refName, "feature/a-final");
        assert.equal(reducedS2?.pr?.number, 199);

        assert.equal(w2Events.length, 1);
        const w2Status = yield* broadcaster.getStatus({ cwd: w2 });
        assert.equal(w2Status.refName, "feature/b1");
        assert.equal(w2Status.pr?.number, 202);

        yield* Fiber.interrupt(s2Fiber);
        yield* Fiber.interrupt(w2Fiber);
      }).pipe(Effect.scoped, Effect.provide(makeTwoRootBroadcasterLayer(roots)));
    },
  );

  it.effect(
    "CE-V1: active subscriber observes remote status populated by concurrent getStatus",
    () => {
      const w1 = "/wt-ce-v1";
      const roots: Record<string, RootWorkflowState> = {
        [w1]: {
          local: makeLocalStatus("feature/ce-v1"),
          remote: makeRemoteStatus("feature/ce-v1", 2978),
        },
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribed = yield* Deferred.make<void>();
        const events: Array<VcsStatusStreamEvent> = [];

        const s1Fiber = yield* broadcaster.streamStatus({ cwd: w1, includeRemote: false }).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }).pipe(Effect.andThen(Deferred.succeed(subscribed, undefined))),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(subscribed);

        // Direct getStatus writes cacheRef.remote before refreshStatus runs with the same fingerprint.
        const direct = yield* broadcaster.getStatus({ cwd: w1 });
        assert.equal(direct.pr?.number, 2978);

        yield* broadcaster.refreshStatus(w1);
        yield* Effect.yieldNow;

        let reduced: VcsStatusResult | null = null;
        for (const event of events) reduced = applyGitStatusStreamEvent(reduced, event);
        assert.equal(reduced?.pr?.number, 2978);
        yield* Fiber.interrupt(s1Fiber);
      }).pipe(Effect.scoped, Effect.provide(makeTwoRootBroadcasterLayer(roots)));
    },
  );
});

const gitLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-inv-git-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("INV-N2 (bounded): GitVcsDriver two-worktree read isolation, invalidation and cancellation", () => {
  it.live(
    "reads independent HEADs, invalidates shared listRefs across worktrees, and survives waiter cancellation",
    () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = yield* Path.Path;
        const { root, w1, w2 } = yield* makeLinkedWorktreesFixture;

        assert.equal(yield* driver.readCurrentBranch(w1), "branch-a");
        assert.equal(yield* driver.readCurrentBranch(w2), "branch-b");

        // Prime lastRefSnapshotDigestByCwd before warming listRefs so only the snapshot change invalidates.
        const beforeSnapW1 = yield* driver.readRefSnapshot(w1);
        assert.isNotNull(beforeSnapW1);
        const beforeRefsW2 = yield* driver.listRefs({ cwd: w2 });
        assert.isFalse(beforeRefsW2.refs.some((ref) => ref.name === "branch-c"));

        yield* runGit(w1, ["branch", "branch-c"]);
        // Cached listRefs remains warm until readRefSnapshot detects the ref change and invalidates it.
        assert.isFalse(
          (yield* driver.listRefs({ cwd: w2 })).refs.some((ref) => ref.name === "branch-c"),
        );
        const afterSnapW1 = yield* driver.readRefSnapshot(w1);
        assert.isNotNull(afterSnapW1);
        assert.notEqual(afterSnapW1, beforeSnapW1);
        assert.isTrue(
          (yield* driver.listRefs({ cwd: w2 })).refs.some((ref) => ref.name === "branch-c"),
        );

        yield* runGit(w2, ["checkout", "--detach"]);
        assert.isNull(yield* driver.readCurrentBranch(w2));
        assert.equal(yield* driver.readCurrentBranch(w1), "branch-a");

        const canceledWaiter = yield* driver
          .listRefs({ cwd: w1, refresh: true })
          .pipe(Effect.forkScoped);
        const survivingWaiter = yield* driver
          .listRefs({ cwd: w2, refresh: true })
          .pipe(Effect.forkScoped);
        yield* Fiber.interrupt(canceledWaiter);
        assert.isTrue(
          (yield* Fiber.join(survivingWaiter)).refs.some((ref) => ref.name === "branch-c"),
        );

        const missingCwd = path.join(root, "does-not-exist");
        const missingRefs = yield* driver.listRefs({ cwd: missingCwd });
        assert.isFalse(missingRefs.isRepo);
        assert.deepStrictEqual(missingRefs.refs, []);
        const missingRemoteExit = yield* Effect.exit(driver.resolvePrimaryRemoteName(missingCwd));
        assert.isTrue(Exit.isFailure(missingRemoteExit));
        assert.equal(yield* driver.readCurrentBranch(w1), "branch-a");
      }).pipe(Effect.scoped, Effect.provide(gitLayer)),
  );
});

const workspaceLayer = WorkspaceEntries.layer.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

describe("INV-N3 (bounded): WorkspaceEntries two-root path isolation, ignore rules, cap and fallback", () => {
  it.live(
    "enforces root isolation, traversal/.git/cycle guards, filter-before-200-cap, and surviving cancellation",
    () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const makeRepo = (prefix: string) =>
          Effect.gen(function* () {
            const dir = yield* fs.makeTempDirectoryScoped({ prefix });
            yield* runGit(dir, ["init"]);
            yield* runGit(dir, ["config", "user.name", "T3 Invariant"]);
            yield* runGit(dir, ["config", "user.email", "invariant@example.com"]);
            return dir;
          });

        const r1 = yield* makeRepo("t3-inv-ws-r1-");
        const r2 = yield* makeRepo("t3-inv-ws-r2-");

        yield* fs.writeFileString(path.join(r1, ".gitignore"), "*.log\n!keep.log\ntracked.log\n");
        yield* fs.writeFileString(path.join(r1, "tracked.log"), "tracked");
        yield* runGit(r1, ["add", "-f", "tracked.log"]);
        yield* fs.writeFileString(path.join(r1, "keep.log"), "negated");
        yield* fs.writeFileString(path.join(r1, "r1-only.txt"), "r1");
        yield* fs.writeFileString(path.join(r2, "r2-only.txt"), "r2");

        for (let i = 1; i <= 200; i += 1) {
          yield* fs.writeFileString(
            path.join(r1, `item-${String(i).padStart(3, "0")}.log`),
            "ignored",
          );
        }
        yield* fs.writeFileString(path.join(r1, "zz-tail-201.log"), "tail");
        if (symlinksSupported) yield* fs.symlink(r1, path.join(r1, "loop-to-root"));

        const listedR1 = yield* entries.list({ cwd: r1, directoryPath: "" });
        const listedR2 = yield* entries.list({ cwd: r2, directoryPath: "" });
        assert.isFalse(listedR1.truncated);
        assert.isTrue(listedR1.entries.some((e) => e.path === "r1-only.txt"));
        assert.isFalse(listedR1.entries.some((e) => e.path === "r2-only.txt"));
        assert.isTrue(listedR2.entries.some((e) => e.path === "r2-only.txt"));
        assert.isFalse(listedR2.entries.some((e) => e.path === "r1-only.txt"));

        assert.isUndefined(listedR1.entries.find((e) => e.path === "tracked.log")?.ignored);
        assert.isUndefined(listedR1.entries.find((e) => e.path === "keep.log")?.ignored);
        assert.isTrue(listedR1.entries.find((e) => e.path === "zz-tail-201.log")?.ignored);
        if (symlinksSupported) {
          assert.isUndefined(listedR1.entries.find((e) => e.path === "loop-to-root"));
        }

        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(entries.list({ cwd: r1, directoryPath: "../" }))),
        );
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(entries.list({ cwd: r1, directoryPath: ".git" }))),
        );

        const match201 = yield* entries.listIgnoredFiles({ cwd: r1, query: "ZZ-TAIL-201" });
        assert.isFalse(match201.truncated);
        assert.deepStrictEqual(
          match201.files.map((f) => f.path),
          ["zz-tail-201.log"],
        );

        const allIgnored = yield* entries.listIgnoredFiles({ cwd: r1, query: "" });
        assert.isTrue(allIgnored.truncated);
        assert.equal(allIgnored.files.length, 200);
        assert.equal(allIgnored.files[0]?.path, "item-001.log");
        assert.equal(allIgnored.files.at(-1)?.path, "item-200.log");

        const cancelR1 = yield* entries
          .listIgnoredFiles({ cwd: r1, query: "" })
          .pipe(Effect.forkScoped);
        const keepR2 = yield* entries.list({ cwd: r2, directoryPath: "" }).pipe(Effect.forkScoped);
        yield* Fiber.interrupt(cancelR1);
        yield* entries.refresh(r1);
        assert.isTrue((yield* Fiber.join(keepR2)).entries.some((e) => e.path === "r2-only.txt"));
      }).pipe(Effect.scoped, Effect.provide(workspaceLayer)),
  );

  it.live("falls back cleanly without throwing when git check-ignore or ls-files fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-inv-ws-fallback-" });
      yield* fs.writeFileString(path.join(cwd, "alpha.txt"), "hello");
      yield* fs.writeFileString(path.join(cwd, "beta.log"), "ignored-if-git-worked");

      const failingVcsProcess = Layer.succeed(
        VcsProcess.VcsProcess,
        VcsProcess.VcsProcess.of({
          run: () =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(128),
              stdout: "",
              stderr: "fatal: simulated vcs failure",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        }),
      );
      const fallbackLayer = Layer.effect(
        WorkspaceEntries.WorkspaceEntries,
        WorkspaceEntries.make,
      ).pipe(
        Layer.provide(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer),
        Layer.provide(failingVcsProcess),
        Layer.provide(WorkspacePaths.layer),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const listed = yield* entries.list({ cwd, directoryPath: "" });
        assert.isFalse(listed.truncated);
        assert.deepStrictEqual(listed.entries.map((e) => e.path).toSorted(), [
          "alpha.txt",
          "beta.log",
        ]);
        assert.isTrue(listed.entries.every((e) => e.ignored === undefined));
        assert.deepStrictEqual(yield* entries.listIgnoredFiles({ cwd, query: "" }), {
          files: [],
          truncated: false,
        });
      }).pipe(Effect.provide(fallbackLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("INV-N4 (bounded): UsageService auth revocation, retention persistence, and import isolation", () => {
  it.effect(
    "invalidates provider imports on purge and keeps peer transcripts after instance revocation",
    () =>
      Effect.gen(function* () {
        const codexA = ProviderInstanceId.make("codex-a");
        const codexB = ProviderInstanceId.make("codex-b");
        const { usage, managedById, serverSettings, sql } = yield* setupUsageFixture({
          prefix: "auth",
          instances: [
            {
              id: codexA,
              folder: "codex-a",
              sessionId: "sess-a",
              turnId: "turn-a",
              totalTokens: 1_000,
            },
            {
              id: codexB,
              folder: "codex-b",
              sessionId: "sess-b",
              turnId: "turn-b",
              totalTokens: 2_000,
            },
          ],
        });

        const oldTs = Date.parse("2026-01-01T00:00:00Z");
        const freshTs = Date.parse("2026-12-10T08:30:00Z");
        const importRow = (timestampMs: number) =>
          JSON.stringify({
            provider: "codex",
            sessionId: "imp-1",
            dedupeKey: null,
            timestampMs,
            model: "gpt-5.3-codex",
            totals: {
              uncachedInputTokens: 10,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 5,
              reasoningTokens: 0,
            },
          });
        yield* sql`INSERT INTO usage_imports VALUES('omp','old','fp-old','codex',${oldTs},15,${importRow(oldTs)})`;
        yield* sql`INSERT INTO usage_imports VALUES('omp','fresh','fp-fresh','codex',${freshTs},15,${importRow(freshTs)})`;

        const cutoff = Date.parse("2026-11-01T00:00:00Z");
        assert.equal(
          (yield* readUsageImports(sql, 0, freshTs + 1000, cutoff, new Set(), 30_000)).length,
          1,
        );
        const remainingOld = yield* sql<{
          n: number;
        }>`SELECT COUNT(*) AS n FROM usage_imports WHERE timestamp_ms < ${cutoff}`;
        assert.equal(remainingOld[0]?.n, 0);

        // Purge invalidates importReadCache even for stale-tolerant readers.
        yield* purgeUsageImports(sql, new Set(["codex"]));
        assert.equal(
          (yield* readUsageImports(sql, 0, freshTs + 1000, cutoff, new Set(), 30_000)).length,
          0,
        );

        yield* serverSettings.updateSettings({
          providerInstances: {
            [codexA]: { ...managedById[codexA]!, usageAccess: "denied" },
            [codexB]: managedById[codexB]!,
          },
        });
        const attr = yield* usage.queryTokenAttribution({
          minWindowStartMs: Date.parse("2026-12-10T00:00:00Z"),
          maxWindowEndMs: Date.parse("2026-12-10T11:00:00Z"),
          providers: ["codex"],
          awaitRefresh: true,
        });
        assert.isFalse(attr.records.some((r) => r.instanceIds.includes(codexA)));
        assert.isTrue(attr.records.some((r) => r.instanceIds.includes(codexB)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "CE-U1: intervening revocation during in-flight queryTokenAttribution fails closed",
    () =>
      Effect.gen(function* () {
        const codexRevoked = ProviderInstanceId.make("codex-mid-revoke");
        const codexPeer = ProviderInstanceId.make("codex-mid-peer");
        const ratesStarted = yield* Deferred.make<void>();
        const releaseRates = yield* Deferred.make<void>();
        const { usage, managedById, serverSettings } = yield* setupUsageFixture({
          prefix: "ceu1",
          instances: [
            {
              id: codexRevoked,
              folder: "codex-mid",
              sessionId: "sess-mid",
              turnId: "turn-mid",
              totalTokens: 5_000,
            },
            {
              id: codexPeer,
              folder: "codex-peer",
              sessionId: "sess-peer",
              turnId: "turn-peer",
              totalTokens: 3_000,
            },
          ],
          ratesResponse: () =>
            Deferred.succeed(ratesStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRates)),
              Effect.as(Response.json({})),
            ),
        });

        const scanFiber = yield* usage
          .queryTokenAttribution({
            minWindowStartMs: Date.parse("2026-12-10T00:00:00Z"),
            maxWindowEndMs: Date.parse("2026-12-10T11:00:00Z"),
            providers: ["codex"],
            awaitRefresh: true,
          })
          .pipe(Effect.result, Effect.forkScoped);

        // Pause inside ensureRates after initial readSettings succeeded, then revoke codexRevoked.
        yield* Deferred.await(ratesStarted);
        yield* serverSettings.updateSettings({
          providerInstances: {
            [codexRevoked]: { ...managedById[codexRevoked]!, usageAccess: "denied" },
            [codexPeer]: managedById[codexPeer]!,
          },
        });
        yield* Deferred.succeed(releaseRates, undefined);

        // Effect.result propagates defects/interrupts; only a typed UsageReadError or excluded success is accepted.
        const result = yield* Fiber.join(scanFiber);
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "UsageReadError");
          assert.equal(result.failure.reason, "scanFailed");
          assert.notMatch(result.failure.detail, /settings|imported usage/i);
        } else {
          assert.isFalse(result.success.records.some((r) => r.instanceIds.includes(codexRevoked)));
          assert.isFalse(result.success.dirsByInstanceId.has(codexRevoked));
        }

        // Confirm fixture health and durable revocation: peer remains attributed while revoked stays absent.
        const after = yield* usage.queryTokenAttribution({
          minWindowStartMs: Date.parse("2026-12-10T00:00:00Z"),
          maxWindowEndMs: Date.parse("2026-12-10T11:00:00Z"),
          providers: ["codex"],
          awaitRefresh: true,
        });
        assert.isFalse(after.records.some((r) => r.instanceIds.includes(codexRevoked)));
        assert.isTrue(after.records.some((r) => r.instanceIds.includes(codexPeer)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "CE-U2: malformed unrelated usage_imports row does not break readThreadSpend while global read fails",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex-spend");
        const { usage, usageQuotaHistory, serverSettings, sql } = yield* setupUsageFixture({
          prefix: "ceu2",
          instances: [
            {
              id: codexId,
              folder: "codex-spend",
              sessionId: "codex-session",
              turnId: "t1",
              totalTokens: 1_000_000,
            },
          ],
        });

        const started = "2026-12-10T06:00:00.000Z";
        const threadId = ThreadId.make("inv-spend-thread");
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES (${threadId},'project','test','codex','auto','default',${started},${started},'{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id,thread_id,provider_instance_id,provider,status,updated_at,payload_json)
          VALUES ('pt',${threadId},${codexId},'codex','ready',${started},'{"nativeThreadRef":{"nativeId":"codex-session"}}')`;

        const cliSnapshot = (checkedAt: string, usedPercent: number): UsageLimitSourceSnapshot => ({
          id: UsageLimitSourceId.make("codex-cli-"),
          kind: "codexCli",
          label: "CLI",
          checkedAt,
          accounts: [],
          quotaAccounts: [
            {
              id: "local",
              label: "Local",
              plan: "Pro",
              windows: [
                {
                  id: "weekly",
                  label: "Weekly",
                  kind: "weekly",
                  usedPercent,
                  resetsAt: "2026-12-15T12:00:00Z",
                },
              ],
            },
          ],
        });
        const latest = cliSnapshot("2026-12-10T09:50:00Z", 9);
        for (const snap of [cliSnapshot(started, 3), latest]) {
          yield* usageQuotaHistory.recordLimitSourceSnapshot(snap, {
            nowMs: Date.parse(snap.checkedAt),
          });
        }

        const spendDeps = {
          sql,
          usageQuotaHistory,
          usage,
          serverSettings,
          providerRegistry: { getProviders: Effect.succeed([]) },
          usageLimitSources: { current: Effect.succeed([latest]) },
        };
        const baselineSpend = yield* readThreadSpend({ threadId, timeZone: "UTC" }, spendDeps);
        assert.equal(baselineSpend.total.shares[0]?.percent, 6);

        const corruptTs = Date.parse("2026-12-10T08:15:00Z");
        yield* sql`INSERT INTO usage_imports VALUES('omp','corrupt','fp-bad','claude',${corruptTs},10,'{not-json')`;

        const globalExit = yield* Effect.exit(
          readUsageImports(
            sql,
            Date.parse(started),
            Date.parse("2026-12-10T10:00:01Z"),
            0,
            new Set(),
          ),
        );
        assert.isTrue(Exit.isFailure(globalExit));

        const spendWithCorruptImport = yield* readThreadSpend(
          { threadId, timeZone: "UTC" },
          spendDeps,
        );
        assert.deepStrictEqual(spendWithCorruptImport, baselineSpend);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const checkpointLayer = CheckpointStore.layer.pipe(
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-inv-cp-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("INV-N5 (bounded): CheckpointStore two-worktree persistence isolation and private-ref filtering", () => {
  it.live(
    "isolates capture/restore between linked worktrees, rejects missing refs cleanly, and keeps readRefSnapshot stable",
    () =>
      Effect.gen(function* () {
        const checkpoints = yield* CheckpointStore.CheckpointStore;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { w1, w2 } = yield* makeLinkedWorktreesFixture;

        const beforeSnapW1 = yield* driver.readRefSnapshot(w1);
        const beforeSnapW2 = yield* driver.readRefSnapshot(w2);

        const cpRef = CheckpointRef.make(
          `${CHECKPOINT_REFS_PREFIX}/${Base64Url.encode(ThreadId.make("inv-cp-thread"))}/turn/1`,
        );
        yield* checkpoints.captureCheckpoint({ cwd: w1, checkpointRef: cpRef });
        assert.isTrue(yield* checkpoints.hasCheckpointRef({ cwd: w1, checkpointRef: cpRef }));
        assert.equal(yield* driver.readRefSnapshot(w1), beforeSnapW1);
        assert.equal(yield* driver.readRefSnapshot(w2), beforeSnapW2);

        yield* fs.writeFileString(path.join(w1, "shared.txt"), "w1-dirty\n");
        yield* fs.writeFileString(path.join(w2, "shared.txt"), "w2-independent\n");
        assert.isTrue(yield* checkpoints.restoreCheckpoint({ cwd: w1, checkpointRef: cpRef }));
        assert.equal(yield* fs.readFileString(path.join(w1, "shared.txt")), "base-v1\n");
        assert.equal(yield* fs.readFileString(path.join(w2, "shared.txt")), "w2-independent\n");

        yield* fs.writeFileString(path.join(w1, "shared.txt"), "w1-after\n");
        const missingRef = CheckpointRef.make(`${CHECKPOINT_REFS_PREFIX}/nonexistent/turn/99`);
        assert.isFalse(
          yield* checkpoints.restoreCheckpoint({ cwd: w1, checkpointRef: missingRef }),
        );
        assert.equal(yield* fs.readFileString(path.join(w1, "shared.txt")), "w1-after\n");
      }).pipe(Effect.scoped, Effect.provide(checkpointLayer)),
  );
});
