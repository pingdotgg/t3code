import * as NodeAssert from "node:assert/strict";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReleaseJob } from "@t3tools/tasks-contracts/v1";
import { test, vi } from "vite-plus/test";
import { TasksWebCapabilityUnavailableError } from "./capabilityGate.ts";
import { createReleaseSubscription, type ReleaseSnapshotListener } from "./releaseSubscription.ts";
import { summarizeDeployQueue } from "../ui/SidebarDeployQueueSection.tsx";
import { upsertReleaseJobInList } from "../ui/useCueReleases.ts";

function makeJob(overrides: Partial<ReleaseJob> = {}): ReleaseJob {
  return {
    id: "rel:deploy:1",
    kind: "deploy",
    status: "running",
    threadId: "thread-1" as ThreadId,
    threadTitle: "Fix deploy button",
    projectId: "proj-1",
    projectTitle: "Cue",
    branch: "feat/fix",
    headSha: "abc1234",
    step: "Starting deploy…",
    summary: null,
    error: null,
    prUrl: null,
    startedAt: "2026-12-04T02:03:15.000Z",
    finishedAt: null,
    ...overrides,
  } as ReleaseJob;
}

test("shares one release stream across listeners and reconnects after a clean WebSocket drop or error", async (context) => {
  vi.useFakeTimers();
  context.onTestFinished(() => {
    vi.useRealTimers();
  });

  const opens: {
    signal: AbortSignal;
    listener: ReleaseSnapshotListener;
    end: () => void;
    fail: (error: unknown) => void;
  }[] = [];
  const subscribe = createReleaseSubscription(
    (signal, listener) =>
      new Promise<void>((resolve, reject) => {
        opens.push({ signal, listener, end: resolve, fail: reject });
      }),
    100,
  );

  const one: ReadonlyArray<ReleaseJob>[] = [];
  const two: ReadonlyArray<ReleaseJob>[] = [];
  const errors: unknown[] = [];

  const offOne = subscribe(
    (snapshot) => one.push(snapshot),
    (error) => errors.push(error),
  );
  opens[0]!.listener([]);

  const offTwo = subscribe((snapshot) => two.push(snapshot));
  await Promise.resolve();
  NodeAssert.equal(opens.length, 1);
  NodeAssert.deepEqual(two, [[]], "late listener receives the latest cached snapshot");

  // Simulate WebSocket disconnect interrupting the stream cleanly (resolves without error).
  opens[0]!.end();
  await vi.advanceTimersByTimeAsync(100);
  NodeAssert.equal(opens.length, 2);
  NodeAssert.deepEqual(errors, [], "served listeners stay quiet across reconnects");

  const running = makeJob();
  opens[1]!.listener([running]);
  NodeAssert.deepEqual(one.at(-1), [running]);
  NodeAssert.deepEqual(two.at(-1), [running]);

  // Simulate a transient transport error; stream reconnects and pushes updated step.
  opens[1]!.fail(new Error("Socket closed"));
  await vi.advanceTimersByTimeAsync(100);
  NodeAssert.equal(opens.length, 3);
  const finished = makeJob({ status: "succeeded", step: "Done" as ReleaseJob["step"] });
  opens[2]!.listener([finished]);
  NodeAssert.deepEqual(one.at(-1), [finished]);

  offOne();
  NodeAssert.equal(opens[2]!.signal.aborted, false);
  offTwo();
  NodeAssert.equal(opens[2]!.signal.aborted, true);
  opens[2]!.end();
  await vi.advanceTimersByTimeAsync(1_000);
  NodeAssert.equal(opens.length, 3, "does not reconnect after last listener unsubscribes");
});

test("stops retrying when release capability is unavailable", async (context) => {
  vi.useFakeTimers();
  context.onTestFinished(() => {
    vi.useRealTimers();
  });

  let openCount = 0;
  const errors: unknown[] = [];
  const subscribe = createReleaseSubscription(() => {
    openCount += 1;
    return Promise.reject(
      new TasksWebCapabilityUnavailableError({
        operation: "releases.subscribeReleases",
        reason: "Not ready",
      }),
    );
  }, 100);

  const off = subscribe(
    () => undefined,
    (error) => errors.push(error),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  NodeAssert.equal(errors.length, 1);
  NodeAssert.equal(openCount, 1);
  off();
});

test("upsertReleaseJobInList immediately moves a ready deploy item into running state", () => {
  const job = makeJob();
  const afterStart = upsertReleaseJobInList([], job);
  NodeAssert.equal(afterStart.length, 1);

  const summary = summarizeDeployQueue({
    releases: afterStart,
    readyCandidates: [
      {
        environmentId: "env-1" as EnvironmentId,
        threadId: "thread-1" as ThreadId,
        threadTitle: "Fix deploy button",
        updatedAt: "2026-12-04T02:03:00.000Z",
        isWorktree: true,
        status: {
          projectId: "proj-1",
          projectTitle: "Cue",
          branch: "feat/fix",
          headSha: "abc1234",
          undeployedCommits: 1,
          hasDeployScript: true,
          isSelfApp: true,
          autoDeploy: false,
          autoRestartApp: false,
          deploying: false,
        },
      },
    ],
    dismissedDeployKeys: new Set(),
  });

  NodeAssert.equal(summary.runningJobs.length, 1);
  NodeAssert.equal(summary.readyItems.length, 0);

  const updated = makeJob({ step: "Building Cue…" as ReleaseJob["step"] });
  const afterPatch = upsertReleaseJobInList(afterStart, updated);
  NodeAssert.equal(afterPatch.length, 1);
  NodeAssert.equal(afterPatch[0]?.step, "Building Cue…");
});
