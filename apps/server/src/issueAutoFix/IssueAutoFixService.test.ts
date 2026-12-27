import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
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
