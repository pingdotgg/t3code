import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import {
  makeThread,
  makeRun,
  threadCreatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as Automation from "./IssueAutoFixService.ts";
import {
  fixture,
  projectId,
  rule,
  issue,
  scope,
  selection,
} from "./IssueAutoFixService.testkit.ts";

it.effect(
  "gates the host, rechecks edits at debounce and uses the device tier for a linked worktree",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const initial = yield* service.upsertRule({ ...rule, allowedEnvironmentIds: ["elsewhere"] });
      yield* service.sweep();
      expect((yield* service.listRuns({})).runs).toHaveLength(0);
      const ruleId = initial.id;
      yield* service.upsertRule({ ...rule, id: ruleId, allowedEnvironmentIds: ["env-local"] });
      expect((yield* service.listRules({ projectId })).rules).toHaveLength(1);
      f.entries.push(issue("8", "[BUG] Pending edit"));
      yield* service.sweep();
      yield* TestClock.adjust("14 seconds");
      yield* service.sweep();
      expect(f.launches).toHaveLength(0);
      f.entries[1] = issue("8", "Question");
      yield* TestClock.adjust("1 second");
      yield* service.sweep();
      expect(f.launches).toHaveLength(1);
      expect(f.launches[0]).toMatchObject({
        workspaceStrategy: {
          type: "worktree",
          baseRef: "main",
          branch: "autofix/issue-7-crash-on-login",
        },
        runtimeMode: "auto",
        modelSelection: selection,
        initialMessage: { fallbackDeviceId: "laptop", useProviderFallback: true },
      });
      expect(f.linked[0]?.ref.key).toBe("7");
      const [run] = (yield* service.listRuns({ ruleId })).runs.filter(
        (run) => run.status === "running",
      );
      expect((yield* service.cancelRun({ runId: run!.id })).status).toBe("cancelled");
      expect((yield* service.retryRun({ runId: run!.id })).status).toBe("running");
      expect(f.launches[1]?.threadId).not.toBe(f.launches[0]?.threadId);
      expect(f.launches[1]?.workspaceStrategy.branch).not.toBe(
        f.launches[0]?.workspaceStrategy.branch,
      );
      expect((yield* service.setRuleEnabled({ ruleId, enabled: false })).enabled).toBe(false);
      expect(yield* service.deleteRule({ ruleId })).toEqual({ deleted: true });
      expect((yield* service.listRules({})).rules).toHaveLength(0);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect(
  "previews duplicates without writes, comments only by opt in and respects existing links",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      f.entries.push(issue("9"), issue("11", "Another bug"));
      f.linked.push({
        threadId: ThreadId.make("prior"),
        ref: { ...scope, key: "11" },
        source: "manual",
        title: "Another bug",
        url: "https://github.com/acme/app/issues/11",
        displayKey: "#11",
      });
      const input = { projectId, issueKeys: ["#9", 11], skipDebounce: true };
      const preview = yield* service.testMatch(input);
      expect(preview.matches[0]?.duplicateOfIssueKey).toBe("7");
      expect((yield* service.listRuns({})).runs).toHaveLength(0);
      const result = yield* service.enqueueIssues(input);
      expect(result.runs.map((run) => run.status)).toEqual(["duplicate", "duplicate"]);
      expect(result.runs[1]?.duplicateOfThreadId).toBe("prior");
      expect(f.comments).toEqual([]);
      yield* service.enqueueIssues({ ...input, options: { dedupe: { commentOnDuplicate: true } } });
      expect(f.comments).toEqual(["Duplicate of #7"]);
      expect(f.launches).toHaveLength(0);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect(
  "arms CI repair once, pins the passing head and closes the issue only on confirmed merge",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const { id: ruleId } = yield* service.upsertRule({
        ...rule,
        workflow: { autoMergeOnCiPass: true },
      });
      yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
      const advance = TestClock.adjust("15 seconds").pipe(Effect.andThen(service.sweep()));
      yield* advance;
      yield* advance;
      expect(f.watching).toEqual([true]);
      expect(f.actions).toEqual([]);
      Object.assign(f.pr, { checks: [{ status: "success" }] });
      yield* advance;
      expect(f.actions[0]).toMatchObject({
        action: "merge",
        mergeMethod: "squash",
        expectedHeadSha: f.pr.headSha,
      });
      expect(f.changes).toEqual([]);
      Object.assign(f.pr, { state: "merged" });
      yield* advance;
      expect(f.changes).toEqual(["Done"]);
      expect(f.actions[1]?.action).toBe("delete-branch");
      expect(f.removedWorktrees).toEqual([
        { cwd: "/tmp/repo", path: "/tmp/worktrees/issue-7", force: false },
      ]);
      expect((yield* service.listRuns({})).runs[0]?.status).toBe("merged");
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect("queues excess work and does not repoll completed issues during cooldown", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    f.entries.push(issue("9", "[BUG] Broken search"));
    const { id: ruleId } = yield* service.upsertRule({
      ...rule,
      dedupe: { maxConcurrentRuns: 1, checkOpenThreads: false },
      workflow: { openPr: false },
    });
    const batch = yield* service.enqueueIssues({ ruleId, issueKeys: [7, 9], skipDebounce: true });
    expect(batch.runs.map((run) => run.status)).toEqual(["running", "queued"]);
    expect(f.launches).toHaveLength(1);
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    yield* TestClock.adjust("5 seconds");
    yield* service.sweep();
    expect(f.launches).toHaveLength(2);
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect((yield* service.listRuns({ ruleId })).runs.map((run) => run.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect((yield* service.triggerRuleNow({ ruleId })).runs).toHaveLength(0);
  }).pipe(Effect.provide(f.layer));
});

it.effect("requires a clean non-draft pull request when no CI checks exist", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    const { id: ruleId } = yield* service.upsertRule({
      ...rule,
      workflow: { autoMergeOnCiPass: true, enablePrAutoFixCi: false },
    });
    yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
    Object.assign(f.pr, { checks: [] });
    const advance = TestClock.adjust("15 seconds").pipe(Effect.andThen(service.sweep()));
    yield* advance;
    expect(f.actions).toEqual([]);
    Object.assign(f.pr.viewerPermissions, { cleanMergeState: true });
    Object.assign(f.pr, { isDraft: true });
    yield* advance;
    expect(f.actions).toEqual([]);
    Object.assign(f.pr, { isDraft: false });
    yield* advance;
    expect(f.actions[0]?.action).toBe("merge");
    expect(f.watching).toEqual([]);
  }).pipe(Effect.provide(f.layer));
});

it.effect("retries a transient issue link failure without starting a second thread", () => {
  const f = fixture({ failFirstLink: true });
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    const { id: ruleId } = yield* service.upsertRule(rule);
    const { runs } = yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
    expect(runs[0]?.status).toBe("linking");
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.launches).toHaveLength(1);
    expect(f.linked[0]?.threadId).toBe(runs[0]?.threadId);
    expect((yield* service.listRuns({ ruleId })).runs[0]).toMatchObject({
      status: "running",
      error: null,
    });
  }).pipe(Effect.provide(f.layer));
});

const deliveryScenarios = [
  "clean",
  "dirty",
  "shared",
  "running",
  "pushed",
  "remote-base",
  "unpushed",
] as const;
it.effect.each(deliveryScenarios)(
  "checks delivery and protects bindings and files in a %s Git worktree",
  (scenario) => {
    const f = fixture({ realWorkspace: true });
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projects = yield* Projects.ProjectService;
      const folders = yield* TaskFolders.TaskFolders;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-autofix-" }));
      const cwd = path.join(root, "repo");
      const checkout = path.join(root, "checkout");
      yield* fs.makeDirectory(cwd);
      const runGit = (...args: string[]) => git.execute({ operation: "autofix-test", cwd, args });
      yield* runGit("init", "-b", "main");
      yield* runGit(
        "-c",
        "user.email=test@example.org",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      );
      yield* projects.create({
        projectId,
        commandId: CommandId.make("create-project"),
        title: "App",
        workspaceRoot: cwd,
      });
      const pushed = scenario === "pushed" || scenario === "remote-base";
      const direct = pushed || scenario === "unpushed";
      if (direct) {
        const remote = path.join(root, "remote.git");
        yield* runGit("init", "--bare", remote);
        yield* runGit("remote", "add", "origin", remote);
        yield* runGit("push", "origin", "main");
      }
      const { id: ruleId } = yield* service.upsertRule({
        ...rule,
        workflow: {
          openPr: !direct,
          yoloMode: direct,
          baseBranch: scenario === "remote-base" ? "origin/main" : "main",
        },
      });
      const { runs } = yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
      const threadId = runs[0]!.threadId!;
      const branch = runs[0]!.branch;
      yield* runGit("worktree", "add", "-b", branch, checkout);
      if (direct) {
        yield* runGit(
          "-C",
          checkout,
          "-c",
          "user.email=test@example.org",
          "-c",
          "user.name=Test",
          "commit",
          "--allow-empty",
          "-m",
          "fix",
        );
        if (pushed) yield* runGit("-C", checkout, "push", "origin", branch);
      }
      const now = yield* DateTime.now;
      yield* store.apply(
        threadCreatedEvent(
          "created",
          makeThread(threadId, now, {
            projectId,
            branch,
            worktreePath: checkout,
            branchPullRequest: f.pr,
          }),
        ),
      );
      yield* store.apply(
        runEvent(
          "run",
          "run.created",
          makeRun(threadId, RunId.make("run"), now, {
            status: scenario === "running" ? "running" : "completed",
          }),
        ),
      );
      const other = ThreadId.make("other");
      if (scenario === "shared")
        yield* store.apply(
          threadCreatedEvent(
            "shared",
            makeThread(other, now, {
              projectId,
              branch,
              worktreePath: checkout,
              archivedAt: now,
            }),
          ),
        );
      const file = path.join(checkout, "uncommitted");
      if (scenario === "dirty") yield* fs.writeFileString(file, "keep me");
      expect(yield* folders.worktreeThreadIds(checkout)).toContain(threadId);
      Object.assign(f.pr, { state: "merged" });
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      const [run] = (yield* service.listRuns({ ruleId })).runs;
      expect(run?.status).toBe(direct ? (pushed ? "completed" : "failed") : "merged");
      const clean = scenario === "clean" || pushed;
      if (direct) {
        expect(f.changes).toEqual(clean ? ["Done"] : []);
        expect((yield* store.getThreadShell(threadId))?.settledOverride).toBe(
          clean ? "settled" : null,
        );
      }
      expect(run?.error === null).toBe(clean);
      expect(yield* fs.exists(checkout)).toBe(!clean);
      expect((yield* store.getThreadShell(threadId))?.worktreePath).toBe(clean ? null : checkout);
      if (clean) expect(yield* folders.worktreeThreadIds(checkout)).toEqual([]);
      if (scenario === "dirty") expect(yield* fs.readFileString(file)).toBe("keep me");
      if (scenario === "shared")
        expect((yield* store.getThreadShell(other))?.worktreePath).toBe(checkout);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect.each(["fork/app", null, "", undefined])(
  "refuses GitLab repair and merge without positive source identity (%s)",
  (source) => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const { id: ruleId } = yield* service.upsertRule({
        ...rule,
        workflow: { autoMergeOnCiPass: true },
      });
      Object.assign(f.pr, {
        provider: "gitlab",
        url: "https://gitlab.com/acme/app/-/merge_requests/8",
        headRepositoryNameWithOwner: source,
        checks: [{ status: "success" }],
      });
      yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      expect((yield* service.listRuns({ ruleId })).runs[0]?.status).toBe("failed");
      expect(f.watching).toEqual([]);
      expect(f.actions).toEqual([]);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect(
  "rejects missing GitLab source identity even after merge before deleting the branch",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      Object.assign(f.pr, {
        provider: "gitlab",
        headRepositoryNameWithOwner: null,
        state: "merged",
      });
      yield* service.enqueueIssues({ projectId, issueKeys: [7], skipDebounce: true });
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      expect(f.actions).toEqual([]);
      expect(f.removedWorktrees).toEqual([]);
      expect(f.changes).toEqual([]);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect(
  "revalidates GitHub head, source, blockers and checks from uncached detail before merge",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const { id: ruleId } = yield* service.upsertRule({
        ...rule,
        workflow: { autoMergeOnCiPass: true, enablePrAutoFixCi: false },
      });
      yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
      Object.assign(f.pr, { checks: [{ status: "success" }] });
      const advance = TestClock.adjust("15 seconds").pipe(Effect.andThen(service.sweep()));
      for (const change of [
        { headSha: "b".repeat(40) },
        { checks: [] },
        { checks: [], viewerPermissions: { ...f.pr.viewerPermissions, cleanMergeState: true } },
        { checks: [{ status: "failure" }] },
        { headRepositoryNameWithOwner: null },
        { headRepositoryNameWithOwner: "other/app" },
        { baseBranch: "other" },
        { headBranch: "other" },
        { isDraft: true },
        { state: "closed" },
        { mergeability: "unknown" },
        { mergeQueue: {} },
        { reviewDecision: "changes-requested" },
        { reviewDecision: "review-required" },
        { rebaseRequired: true },
        { unresolvedThreadsBlockMerge: true },
        { viewerPermissions: { actions: [] } },
        { mergeCapabilities: { squash: false } },
      ]) {
        Object.assign(f.fresh, change);
        yield* advance;
        expect(f.actions).toEqual([]);
        for (const key of Object.keys(change)) Reflect.deleteProperty(f.fresh, key);
      }
      yield* advance;
      expect(f.actions).toMatchObject([{ action: "merge", expectedHeadSha: f.pr.headSha }]);
      Object.assign(f.fresh, { state: "merged" });
      yield* advance;
      expect((yield* service.listRuns({ ruleId })).runs[0]?.status).toBe("merged");
      expect(f.actions.map((action) => action.action)).toEqual(["merge", "delete-branch"]);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect.each(["bitbucket", "azure-devops", "gitlab"])(
  "skips unattended merges that cannot pin the reviewed SHA on %s",
  (provider) => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const { id: ruleId } = yield* service.upsertRule({
        ...rule,
        workflow: {
          autoMergeOnCiPass: true,
          enablePrAutoFixCi: false,
          mergeMethod: provider === "gitlab" ? "rebase" : "squash",
        },
      });
      Object.assign(f.pr, {
        provider,
        checks: [{ status: "success" }],
        mergeCapabilities: { squash: true, rebase: true },
      });
      yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      expect(f.actions).toEqual([]);
      expect((yield* service.listRuns({ ruleId })).runs[0]).toMatchObject({
        status: "pr_open",
        error: expect.stringContaining("cannot pin"),
      });
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect("cancels queued and watching runs before a different project reuses the rule ID", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    f.entries.push(issue("9", "[BUG] Broken search"));
    const { id: ruleId } = yield* service.upsertRule({
      ...rule,
      workflow: { autoMergeOnCiPass: true },
      dedupe: { maxConcurrentRuns: 1 },
    });
    const { runs } = yield* service.enqueueIssues({
      ruleId,
      issueKeys: [7, 9],
      skipDebounce: true,
    });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.watching).toEqual([true]);
    yield* service.deleteRule({ ruleId });
    expect(f.watching).toEqual([true, false]);
    yield* service.upsertRule({
      ...rule,
      id: ruleId,
      projectId: ProjectId.make("another"),
      matcher: { titlePrefixes: ["other"] },
      workflow: { autoMergeOnCiPass: true },
    });
    Object.assign(f.pr, { checks: [{ status: "success" }] });
    yield* TestClock.adjust("30 seconds");
    yield* service.sweep();
    expect((yield* service.listRuns({ ruleId })).runs.map((r) => r.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    for (const run of runs)
      expect((yield* Effect.result(service.retryRun({ runId: run.id })))._tag).toBe("Failure");
    expect(f.actions).toEqual([]);
    expect(f.launches).toHaveLength(1);
  }).pipe(Effect.provide(f.layer));
});

it.effect.each(["disable", "delete", "revoke"])(
  "revokes merge and new repair authority on rule %s",
  (change) => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const { id: ruleId } = yield* service.upsertRule({
        ...rule,
        workflow: { autoMergeOnCiPass: true },
      });
      yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
      if (change === "disable") yield* service.setRuleEnabled({ ruleId, enabled: false });
      if (change === "delete") yield* service.deleteRule({ ruleId });
      if (change === "revoke")
        yield* service.upsertRule({ ...rule, id: ruleId, workflow: { autoMergeOnCiPass: false } });
      Object.assign(f.pr, { checks: [{ status: "success" }] });
      const advance = TestClock.adjust("15 seconds").pipe(Effect.andThen(service.sweep()));
      yield* advance;
      yield* advance;
      expect(f.actions).toEqual([]);
      expect(f.watching).toEqual([]);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect("disarms existing repair immediately when the live merge permission is removed", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    const { id: ruleId } = yield* service.upsertRule({
      ...rule,
      workflow: { autoMergeOnCiPass: true },
    });
    yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.watching).toEqual([true]);
    yield* service.upsertRule({ ...rule, id: ruleId, workflow: { autoMergeOnCiPass: false } });
    expect(f.watching).toEqual([true, false]);
    Object.assign(f.pr, { checks: [{ status: "success" }] });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.actions).toEqual([]);
    expect(f.watching).toEqual([true, false]);
  }).pipe(Effect.provide(f.layer));
});

it.effect("records a tracker warning, continues cleanup and frees the merged run's slot", () => {
  const f = fixture({ failClose: true });
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    f.entries.push(issue("9", "[BUG] Broken search"));
    const { id: ruleId } = yield* service.upsertRule({ ...rule, dedupe: { maxConcurrentRuns: 1 } });
    yield* service.enqueueIssues({ ruleId, issueKeys: [7, 9], skipDebounce: true });
    Object.assign(f.pr, { state: "merged" });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(
      (yield* service.listRuns({ ruleId })).runs.find((run) => run.issue.key === "7"),
    ).toMatchObject({
      status: "merged",
      error: expect.stringContaining("issue could not be closed"),
    });
    expect(f.actions).toMatchObject([{ action: "delete-branch" }]);
    expect(f.removedWorktrees).toHaveLength(1);
    yield* TestClock.adjust("5 seconds");
    yield* service.sweep();
    expect(f.launches).toHaveLength(2);
  }).pipe(Effect.provide(f.layer));
});

it.effect("rechecks an unchanged duplicate after cooldown when its original has closed", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    f.entries[0] = issue("7", "Crash on login");
    f.entries.push(issue("9"));
    const { id: ruleId } = yield* service.upsertRule({ ...rule, dedupe: { cooldownMinutes: 1 } });
    yield* service.sweep();
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect((yield* service.listRuns({ ruleId })).runs[0]?.status).toBe("duplicate");
    f.entries.shift();
    expect((yield* service.triggerRuleNow({ ruleId })).runs).toEqual([]);
    yield* TestClock.adjust("1 minute");
    yield* service.sweep();
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.linked.map((link) => link.ref.key)).toEqual(["9"]);
  }).pipe(Effect.provide(f.layer));
});

it.effect("rejects an issue that became read-only during debounce", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    const { id: ruleId } = yield* service.upsertRule(rule);
    yield* service.sweep();
    f.entries[0] = { ...issue("7"), writable: false };
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect((yield* service.listRuns({ ruleId })).runs[0]).toMatchObject({
      status: "failed",
      error: expect.stringContaining("read-only"),
    });
    expect(f.launches).toEqual([]);
  }).pipe(Effect.provide(f.layer));
});

it.effect("refuses auto-merge across subsequent sweeps when previously seen checks vanish", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    const { id: ruleId } = yield* service.upsertRule({
      ...rule,
      workflow: { autoMergeOnCiPass: true },
    });
    yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
    Object.assign(f.pr, {
      checks: [{ status: "success" }],
      viewerPermissions: { actions: ["merge", "delete-branch"], cleanMergeState: true },
    });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    // Simulate CI checks disappearing across subsequent sweeps for the exact same headSha.
    Object.assign(f.pr, { checks: [] });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    // Moving to a draft SHA B with checks, returning to SHA A with empty checks must still block merge.
    const shaA = f.pr.headSha;
    Object.assign(f.pr, {
      headSha: "b".repeat(40),
      isDraft: true,
      checks: [{ status: "pending" }],
    });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    Object.assign(f.pr, { headSha: shaA, isDraft: false, checks: [] });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    // Returning to SHA B now ready but with vanished checks must also block merge.
    Object.assign(f.pr, { headSha: "b".repeat(40), isDraft: false, checks: [] });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    // Observing >20 distinct checked SHAs must not evict SHA A.
    for (let i = 1; i <= 22; i++) {
      Object.assign(f.pr, {
        headSha: i.toString(16).padStart(40, "0"),
        isDraft: true,
        checks: [{ status: "pending" }],
      });
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
    }
    Object.assign(f.pr, { headSha: shaA, isDraft: false, checks: [] });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.actions).toEqual([]);
  }).pipe(Effect.provide(f.layer));
});

it.effect("preserves observed CI checks across transient watch and merge failures", () => {
  const f = fixture();
  return Effect.gen(function* () {
    const service = yield* Automation.IssueAutoFixService;
    const { id: ruleId } = yield* service.upsertRule({
      ...rule,
      workflow: { autoMergeOnCiPass: true },
    });
    yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
    // Transient watch failure while PR has checks must still persist observedChecksHeadShas.
    f.faults.failWatchOnce = true;
    Object.assign(f.pr, {
      checks: [{ status: "pending" }],
      viewerPermissions: { actions: ["merge", "delete-branch"], cleanMergeState: true },
    });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    Object.assign(f.pr, { checks: [] });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.actions).toEqual([]);
    // Fresh-only passing checks on a new SHA followed by a transient merge failure must persist too.
    const shaFresh = "f".repeat(40);
    Object.assign(f.pr, { headSha: shaFresh, checks: [] });
    Object.assign(f.fresh, { headSha: shaFresh, checks: [{ status: "success" }] });
    f.faults.failMergeOnce = true;
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    Object.assign(f.fresh, { checks: [] });
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.actions).toEqual([]);
  }).pipe(Effect.provide(f.layer));
});

it.effect(
  "normalizes legacy persisted observedChecksHeadSha snapshots to block empty-check merge",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const sql = yield* SqlClient.SqlClient;
      const { id: ruleId } = yield* service.upsertRule({
        ...rule,
        workflow: { autoMergeOnCiPass: true },
      });
      const { runs } = yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
      const runId = runs[0]!.id;
      const [row] = yield* sql<{
        snapshot: string;
      }>`SELECT snapshot FROM issue_autofix_runs WHERE id=${runId}`;
      const parsed = JSON.parse(row!.snapshot) as Record<string, unknown>;
      delete parsed.observedChecksHeadShas;
      parsed.observedChecksHeadSha = f.pr.headSha;
      yield* sql`UPDATE issue_autofix_runs SET snapshot=${JSON.stringify(parsed)} WHERE id=${runId}`;
      Object.assign(f.pr, {
        checks: [],
        viewerPermissions: { actions: ["merge", "delete-branch"], cleanMergeState: true },
      });
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      expect(f.actions).toEqual([]);
      expect((yield* service.listRuns({ ruleId })).runs[0]?.observedChecksHeadShas).toEqual([
        f.pr.headSha,
      ]);
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect(
  "decodes old SQLite rules and run snapshots and preserves opt-ins on partial updates",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const sql = yield* SqlClient.SqlClient;
      const { id } = yield* service.upsertRule(rule);
      yield* sql`UPDATE issue_autofix_rules SET snapshot=json_remove(snapshot,'$.defaultEnvironmentId','$.fallbackEnvironmentIds','$.workflow.goalMode','$.workflow.yoloMode','$.workflow.settleThreadOnDone')`;
      const [legacy] = (yield* service.listRules({})).rules;
      expect(legacy).toMatchObject({
        defaultEnvironmentId: null,
        fallbackEnvironmentIds: [],
        workflow: { goalMode: true, yoloMode: false, settleThreadOnDone: false },
      });
      yield* service.enqueueIssues({ ruleId: id, issueKeys: [7], skipDebounce: true });
      yield* sql`UPDATE issue_autofix_runs SET rule=(SELECT snapshot FROM issue_autofix_rules LIMIT 1)`;
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      expect(f.launches[0]?.initialMessage?.text).toMatch(/^\/goal /);
      yield* service.upsertRule({
        ...rule,
        id,
        workflow: { goalMode: false, yoloMode: true, settleThreadOnDone: false },
      });
      expect(
        (yield* service.upsertRule({ ...rule, id, workflow: { baseBranch: "stable" } })).workflow,
      ).toMatchObject({ goalMode: false, yoloMode: true, settleThreadOnDone: true });
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect.each(["missing", "shared", "existing", "offline"] as const)(
  "arbitrates isolated hosts before launching YOLO (%s)",
  (scenario) => {
    const a = fixture({ realWorkspace: true, local: "A", remote: "B" });
    const b = fixture({ realWorkspace: true, local: "B", remote: "A" });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "autofix-peers-" }),
      );
      const git = yield* GitVcsDriver.GitVcsDriver;
      const runGit = (...args: string[]) =>
        git.execute({ operation: "autofix-peers", cwd: root, args });
      yield* runGit("init", "-b", "main", "A");
      yield* runGit(
        "-C",
        "A",
        "-c",
        "user.email=test@example.org",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      );
      yield* runGit("clone", "A", "B");
      yield* runGit("-C", "B", "remote", "remove", "origin");
      if (scenario !== "missing") {
        const origin = path.join(root, "shared.git");
        yield* runGit("init", "--bare", origin);
        for (const id of ["A", "B"]) yield* runGit("-C", id, "remote", "add", "origin", origin);
        if (scenario === "existing")
          yield* runGit("-C", "A", "push", "origin", "HEAD:refs/heads/autofix/claims/7");
      }
      const start = Effect.fnUntraced(function* (id: string) {
        const service = yield* Automation.IssueAutoFixService;
        const projects = yield* Projects.ProjectService;
        yield* projects.create({
          projectId,
          commandId: CommandId.make("create-project"),
          title: "App",
          workspaceRoot: path.join(root, id),
        });
        const { id: ruleId } = yield* service.upsertRule({
          ...rule,
          defaultEnvironmentId: "A",
          fallbackEnvironmentIds: ["B"],
          workflow: { yoloMode: true },
        });
        return service
          .enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true })
          .pipe(Effect.map(({ runs }) => runs[0]!));
      });
      const runA = yield* start("A");
      const second = yield* Layer.build(Layer.fresh(b.layer));
      const runB = yield* start("B").pipe(Effect.provide(second));
      if (scenario === "offline") {
        expect((yield* runB).status).toBe("running");
        expect(b.launches).toHaveLength(1);
        return;
      }
      const runs = yield* Effect.all([runA, runB], { concurrency: 2 });
      const launches = [...a.launches, ...b.launches];
      expect(launches).toHaveLength(scenario === "shared" ? 1 : 0);
      expect(runs.map((run) => run.status).sort()).toEqual(
        scenario === "missing"
          ? ["failed", "failed"]
          : ["duplicate", scenario === "shared" ? "running" : "duplicate"],
      );
      for (const run of runs) {
        if (run.status === "duplicate" || run.status === "failed") {
          expect(run.threadId).toBeNull();
          expect(run.error).toContain("cross-host ownership");
        }
      }
      if (scenario === "shared") expect(launches[0]?.runtimeMode).toBe("full-access");
    }).pipe(Effect.provide(a.layer));
  },
);

it.effect(
  "takes a busy host's place once and keeps ownership through a verified YOLO merge",
  () => {
    const f = fixture();
    return Effect.gen(function* () {
      const service = yield* Automation.IssueAutoFixService;
      const { id: ruleId } = yield* service.upsertRule({
        ...rule,
        defaultEnvironmentId: "away",
        fallbackEnvironmentIds: ["env-local"],
        allowedEnvironmentIds: ["legacy"],
        workflow: {
          yoloMode: true,
          enablePrAutoFixCi: false,
          deleteWorktreeOnMerge: false,
          closeIssueOnMerge: false,
        },
        dedupe: { maxConcurrentRuns: 1 },
        modelPolicy: {
          ...rule.modelPolicy,
          interactionMode: "plan",
          runtimeMode: "approval-required",
        },
      });
      f.peer.reachable = true;
      f.peer.busy = true;
      yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
      yield* service.triggerRuleNow({ ruleId });
      expect(f.launches).toHaveLength(1);
      expect(f.launches[0]).toMatchObject({
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      f.peer.busy = false;
      expect(yield* service.peerStatus({ name: rule.name, issue: issue("7") })).toMatchObject({
        busy: true,
        claimed: true,
      });
      Object.assign(f.pr, { checks: [{ status: "success" }] });
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      expect(f.actions[0]).toMatchObject({ action: "merge", expectedHeadSha: f.pr.headSha });
      expect(f.changes).toEqual([]);
      Object.assign(f.pr, { state: "merged" });
      yield* TestClock.adjust("15 seconds");
      yield* service.sweep();
      expect(f.changes).toEqual(["Done"]);
      expect(f.removedWorktrees[0]).toMatchObject({ force: false });
    }).pipe(Effect.provide(f.layer));
  },
);

it.effect("yields to the default host and rechecks a busy peer's claims at dispatch", () => {
  const f = fixture({ realWorkspace: true });
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "autofix-yield-" }),
    );
    const git = yield* GitVcsDriver.GitVcsDriver;
    const runGit = (...args: string[]) =>
      git.execute({ operation: "autofix-yield", cwd: root, args });
    yield* runGit("init", "-b", "main", "repo");
    yield* runGit(
      "-C",
      "repo",
      "-c",
      "user.email=test@example.org",
      "-c",
      "user.name=Test",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    const origin = path.join(root, "origin.git");
    yield* runGit("init", "--bare", origin);
    yield* runGit("-C", "repo", "remote", "add", "origin", origin);
    const projects = yield* Projects.ProjectService;
    yield* projects.create({
      projectId,
      commandId: CommandId.make("create-project"),
      title: "App",
      workspaceRoot: path.join(root, "repo"),
    });
    const service = yield* Automation.IssueAutoFixService;
    const { id: ruleId } = yield* service.upsertRule({
      ...rule,
      defaultEnvironmentId: "away",
      fallbackEnvironmentIds: ["env-local"],
    });
    f.peer.reachable = true;
    expect((yield* service.testMatch({ ruleId })).environmentAllowed).toBe(false);
    expect((yield* service.triggerRuleNow({ ruleId })).runs).toHaveLength(0);
    f.peer.busy = true;
    expect((yield* service.triggerRuleNow({ ruleId })).runs).toHaveLength(1);
    f.peer.claimed = true;
    yield* TestClock.adjust("15 seconds");
    yield* service.sweep();
    expect(f.launches).toHaveLength(0);
    expect((yield* service.listRuns({ ruleId })).runs[0]?.status).toBe("duplicate");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE issue_autofix_runs SET status='launching', next_check=0,
      snapshot=json_set(snapshot,'$.status','launching','$.threadId','autofix:' || id) WHERE rule_id=${ruleId}`;
    yield* service.sweep();
    expect((yield* service.listRuns({ ruleId })).runs[0]?.status).toBe("duplicate");
    expect(f.launches).toHaveLength(0);
    f.peer.claimed = false;
    yield* service.enqueueIssues({ ruleId, issueKeys: [7], skipDebounce: true });
    expect(f.launches).toHaveLength(1);
  }).pipe(Effect.provide(f.layer));
});

it.effect(
  "prevents late-partition duplicate launches, title-drift duplicate claims, and orphaned pre-launch claims",
  () => {
    const a = fixture({ realWorkspace: true, local: "A", remote: "B" });
    const b = fixture({ realWorkspace: true, local: "B", remote: "A" });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "autofix-claims-" }),
      );
      const git = yield* GitVcsDriver.GitVcsDriver;
      const runGit = (...args: string[]) =>
        git.execute({ operation: "autofix-claims", cwd: root, args });
      yield* runGit("init", "-b", "main", "A");
      yield* runGit(
        "-C",
        "A",
        "-c",
        "user.email=test@example.org",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      );
      yield* runGit("clone", "A", "B");
      yield* runGit("-C", "B", "remote", "remove", "origin");
      const origin = path.join(root, "origin.git");
      yield* runGit("init", "--bare", origin);
      for (const id of ["A", "B"]) yield* runGit("-C", id, "remote", "add", "origin", origin);

      const projectsA = yield* Projects.ProjectService;
      yield* projectsA.create({
        projectId,
        commandId: CommandId.make("create-project-a"),
        title: "App",
        workspaceRoot: path.join(root, "A"),
      });
      const serviceA = yield* Automation.IssueAutoFixService;

      // 1. Default host A launches while B is reachable; B later loses connectivity & sees a
      // different cached title for issue #7. B must still hit the same stable claim ref.
      a.peer.reachable = true;
      const { id: ruleA } = yield* serviceA.upsertRule({
        ...rule,
        defaultEnvironmentId: "A",
        fallbackEnvironmentIds: ["B"],
        workflow: { yoloMode: true },
      });
      const firstA = (yield* serviceA.enqueueIssues({
        ruleId: ruleA,
        issueKeys: [7],
        skipDebounce: true,
      })).runs[0]!;
      expect(firstA.status).toBe("running");
      expect(a.launches).toHaveLength(1);

      // Now simulate partition + title drift on B for issue #7.
      b.peer.reachable = false;
      b.entries[0] = issue("7", "[BUG] Completely renamed title");
      const second = yield* Layer.build(Layer.fresh(b.layer));
      const firstB = yield* Effect.gen(function* () {
        const projectsB = yield* Projects.ProjectService;
        yield* projectsB.create({
          projectId,
          commandId: CommandId.make("create-project-b"),
          title: "App",
          workspaceRoot: path.join(root, "B"),
        });
        const serviceB = yield* Automation.IssueAutoFixService;
        const { id: ruleB } = yield* serviceB.upsertRule({
          ...rule,
          defaultEnvironmentId: "A",
          fallbackEnvironmentIds: ["B"],
          workflow: { yoloMode: true },
        });
        return (yield* serviceB.enqueueIssues({
          ruleId: ruleB,
          issueKeys: [7],
          skipDebounce: true,
        })).runs[0]!;
      }).pipe(Effect.provide(second));
      expect(firstB.status).toBe("duplicate");
      expect(b.launches).toHaveLength(0);

      // 2. If launch fails before creating a thread (goal exceeds 4,000 chars), release claim
      // so the next retry for issue #8 succeeds instead of being stuck as duplicate.
      a.entries.push(issue("8", "[BUG] Goal retry"));
      const { id: goalRule } = yield* serviceA.upsertRule({
        ...rule,
        name: "GoalRule",
        defaultEnvironmentId: "A",
        fallbackEnvironmentIds: ["B"],
        workflow: { goalMode: true, extraInstructions: "x".repeat(3900) },
      });
      const failedRun = (yield* serviceA.enqueueIssues({
        ruleId: goalRule,
        issueKeys: [8],
        skipDebounce: true,
      })).runs[0]!;
      expect(failedRun.status).toBe("failed");
      // Remote claim ref for issue #8 must have been released.
      const remainingClaim = yield* runGit(
        "-C",
        "A",
        "ls-remote",
        "--heads",
        "origin",
        "refs/heads/autofix/claims/8",
      );
      expect(remainingClaim.stdout.trim()).toBe("");
      // Fixing the rule (disable goalMode) and retrying succeeds cleanly!
      yield* serviceA.upsertRule({
        ...rule,
        id: goalRule,
        name: "GoalRule",
        defaultEnvironmentId: "A",
        fallbackEnvironmentIds: ["B"],
        workflow: { goalMode: false },
      });
      const retriedRun = (yield* serviceA.enqueueIssues({
        ruleId: goalRule,
        issueKeys: [8],
        skipDebounce: true,
      })).runs[0]!;
      expect(retriedRun.status).toBe("running");

      // 3. Cancelling a running multi-host run releases its owned claim so retryRun succeeds.
      const cancelled = yield* serviceA.cancelRun({ runId: retriedRun.id });
      expect(cancelled.status).toBe("cancelled");
      const afterCancelClaim = yield* runGit(
        "-C",
        "A",
        "ls-remote",
        "--heads",
        "origin",
        "refs/heads/autofix/claims/8",
      );
      expect(afterCancelClaim.stdout.trim()).toBe("");
      const retriedAfterCancel = yield* serviceA.retryRun({ runId: retriedRun.id });
      expect(retriedAfterCancel.status).toBe("running");

      // 4. If remote is temporarily unavailable during cancel, ownership metadata stays intact
      // so retryRun cleans up our orphaned claim once origin is reachable again.
      yield* runGit("-C", "A", "remote", "set-url", "origin", path.join(root, "offline.git"));
      const cancelledOffline = yield* serviceA.cancelRun({ runId: retriedAfterCancel.id });
      expect(cancelledOffline.status).toBe("cancelled");
      expect(cancelledOffline.claimRef).toBe("refs/heads/autofix/claims/8");
      expect(cancelledOffline.claimCommitSha).toBeTruthy();

      // Restore origin and verify retryRun releases the orphaned claim and starts cleanly.
      yield* runGit("-C", "A", "remote", "set-url", "origin", origin);
      const retriedAfterOutage = yield* serviceA.retryRun({ runId: retriedAfterCancel.id });
      expect(retriedAfterOutage.status).toBe("running");

      // 5. If another host replaces the claim from the exact same base branch, our old lease
      // must NOT delete the replacement claim (unique per-acquisition commit SHAs).
      const replacementSha = retriedAfterOutage.claimCommitSha!;
      expect(replacementSha).not.toBe(cancelledOffline.claimCommitSha);
      // Force-push our stale cancel claim release attempt via sweep on a synthetic stale record:
      yield* runGit(
        "-C",
        "A",
        "push",
        "--force-with-lease=refs/heads/autofix/claims/8:" + cancelledOffline.claimCommitSha!,
        "origin",
        ":refs/heads/autofix/claims/8",
      ).pipe(Effect.ignore);
      const stillOwned = yield* runGit(
        "-C",
        "A",
        "ls-remote",
        "--heads",
        "origin",
        "refs/heads/autofix/claims/8",
      );
      expect(stillOwned.stdout.trim()).toContain(replacementSha);

      // 6. Pending claim cleanup must not consume concurrency slots, must survive rule deletion,
      // and must verify against pushurl when fetch and push URLs differ.
      a.entries.push(issue("9", "[BUG] Concurrency check"));
      yield* serviceA.upsertRule({
        ...rule,
        id: goalRule,
        name: "GoalRule",
        defaultEnvironmentId: "A",
        fallbackEnvironmentIds: ["B"],
        dedupe: { maxConcurrentRuns: 1 },
        workflow: { goalMode: false },
      });
      // Point pushurl to an unreachable path while keeping fetch URL reachable.
      yield* runGit(
        "-C",
        "A",
        "remote",
        "set-url",
        "--push",
        "origin",
        path.join(root, "offline-push.git"),
      );
      const cancelledSplitUrl = yield* serviceA.cancelRun({ runId: retriedAfterOutage.id });
      expect(cancelledSplitUrl.status).toBe("cancelled");
      // Metadata must be retained because push destination was unreachable despite reachable fetch URL.
      expect(cancelledSplitUrl.claimRef).toBe("refs/heads/autofix/claims/8");
      expect(cancelledSplitUrl.claimCommitSha).toBe(replacementSha);

      // Restore pushurl, launch issue #9 under maxConcurrentRuns=1 (must not be blocked by #8's pending cleanup).
      yield* runGit("-C", "A", "remote", "set-url", "--push", "origin", origin);
      const issue9Run = (yield* serviceA.enqueueIssues({
        ruleId: goalRule,
        issueKeys: [9],
        skipDebounce: true,
      })).runs[0]!;
      expect(issue9Run.status).toBe("running");

      // Cancel #9 offline, delete the rule, then restore origin and sweep: claim #9 must be cleaned up.
      yield* runGit(
        "-C",
        "A",
        "remote",
        "set-url",
        "--push",
        "origin",
        path.join(root, "offline-push.git"),
      );
      yield* serviceA.deleteRule({ ruleId: goalRule });
      yield* runGit("-C", "A", "remote", "set-url", "--push", "origin", origin);
      yield* TestClock.adjust("20 seconds");
      yield* serviceA.sweep();
      const claim8AfterDeleteSweep = yield* runGit(
        "-C",
        "A",
        "ls-remote",
        "--heads",
        "origin",
        "refs/heads/autofix/claims/8",
      );
      const claim9AfterDeleteSweep = yield* runGit(
        "-C",
        "A",
        "ls-remote",
        "--heads",
        "origin",
        "refs/heads/autofix/claims/9",
      );
      expect(claim8AfterDeleteSweep.stdout.trim()).toBe("");
      expect(claim9AfterDeleteSweep.stdout.trim()).toBe("");

      a.entries.push(issue("10", "[BUG] Multiple destinations"));
      const mirror = path.join(root, "mirror.git");
      const ref = "refs/heads/autofix/claims/10";
      const claimOn = (repo: string) => runGit("ls-remote", "--refs", repo, ref);
      yield* runGit("init", "--bare", mirror);
      yield* runGit("-C", "A", "remote", "set-url", "--push", "--add", "origin", mirror);
      const mirrored = (yield* serviceA.enqueueIssues({
        ruleId: ruleA,
        issueKeys: [10],
        skipDebounce: true,
      })).runs[0]!;
      expect(mirrored.status).toBe("running");
      yield* runGit("--git-dir", mirror, "config", "receive.denyDeletes", "true");
      const partial = yield* serviceA.cancelRun({ runId: mirrored.id });
      expect((yield* claimOn(origin)).stdout).toBe("");
      expect((yield* claimOn(mirror)).stdout.trim()).toBe(mirrored.claimCommitSha + "\t" + ref);
      expect(partial.claimCommitSha).toBe(mirrored.claimCommitSha);
      yield* runGit("--git-dir", mirror, "config", "receive.denyDeletes", "false");
      yield* TestClock.adjust("20 seconds");
      yield* serviceA.sweep();
      expect((yield* claimOn(mirror)).stdout).toBe("");
      const afterSweep = (yield* serviceA.listRuns({})).runs.find((run) => run.id === partial.id);
      expect(afterSweep?.claimRef).toBeNull();

      // The second destination already belongs to another host. Undo only our partial acquisition.
      yield* runGit("-C", "B", "push", mirror, "HEAD:" + ref);
      const duplicate = yield* serviceA.retryRun({ runId: mirrored.id });
      expect(duplicate.status).toBe("duplicate");
      expect((yield* claimOn(origin)).stdout).toBe("");
      expect((yield* claimOn(mirror)).stdout).not.toBe("");
      yield* runGit("-C", "B", "push", mirror, ":" + ref);

      // Reusing the resolved push URL for a fetch would rewrite it again to the empty mirror.
      yield* runGit("-C", "A", "config", "--unset-all", "remote.origin.pushurl");
      yield* runGit("-C", "A", "remote", "set-url", "origin", "alias:app");
      yield* runGit("-C", "A", "config", "url." + origin + ".pushInsteadOf", "alias:app");
      yield* runGit("-C", "A", "config", "url." + mirror + ".insteadOf", origin);
      const rewritten = yield* serviceA.retryRun({ runId: mirrored.id });
      expect(rewritten.status).toBe("running");
      yield* runGit("--git-dir", origin, "config", "receive.denyDeletes", "true");
      const refused = yield* serviceA.cancelRun({ runId: rewritten.id });
      expect(refused.claimCommitSha).toBe(rewritten.claimCommitSha);
      yield* runGit("--git-dir", origin, "config", "receive.denyDeletes", "false");
      yield* TestClock.adjust("20 seconds");
      yield* serviceA.sweep();
      expect((yield* claimOn(origin)).stdout).toBe("");
    }).pipe(Effect.provide(a.layer));
  },
);
