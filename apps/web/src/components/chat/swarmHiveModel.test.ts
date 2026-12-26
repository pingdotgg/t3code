import {
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import {
  hiveEvents,
  hiveFrame,
  hiveTeamRows,
  swarmRunSummary,
  swarmGroups,
  verifier,
  workerHiveEvents,
} from "./swarmHiveModel";
import { makeThreadProjectionFixture } from "../../test-fixtures";

it("joins by run and request key, never by title or requested model", () => {
  const projection = makeThreadProjectionFixture();
  const runId = RunId.make("run");
  const helper = {
    id: "cdf41b11-1298-4984-844d-0488dc913abb",
    role: "Review",
    instructions: "",
    target: projection.thread.modelSelection,
  };
  const task = {
    id: NodeId.make(
      "node:delegated-task:" + encodeURIComponent("command:mcp:session:delegate-task:" + helper.id),
    ),
    threadId: projection.thread.id,
    runId,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: projection.thread.providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make("child"),
    nativeTaskRef: null,
    prompt: "Review",
    title: "Review",
    model: null,
    status: "cancelled",
    result: null,
    startedAt: null,
    completedAt: projection.thread.updatedAt,
    updatedAt: projection.thread.updatedAt,
  } as const;
  const other = { ...helper, id: "eef41b11-1298-4984-844d-0488dc913abb" };
  const rows = hiveTeamRows(
    {
      mode: "compare",
      kind: "research",
      helpers: [other, helper],
      autoSize: false,
      synthesis: false,
      sources: [],
      skills: [],
      pool: [],
      evaluation: "none",
    },
    runId,
    projection,
    [{ ...task, runId: RunId.make("old") }, task],
  );
  const live = {
    ...task,
    id: NodeId.make("live"),
    status: "running",
    progress: "Testing the fix",
    updatedAt: DateTime.add(task.updatedAt, { seconds: 1 }),
  } as const;
  const summary = swarmRunSummary(
    [
      task,
      live,
      { ...task, runId: RunId.make("old"), status: "completed" },
      { ...task, id: NodeId.make("waiting"), status: "idle", parked: true },
    ],
    runId,
  );
  expect([...summary.counts]).toEqual([
    ["cancelled", 1],
    ["running", 1],
    ["waiting", 1],
  ]);
  expect(summary.latest).toBe(live);
  expect(swarmRunSummary([task], RunId.make("unrelated")).counts.size).toBe(0);
  expect(rows.missing).toEqual([other]);
  expect(rows.observed).toHaveLength(1);
  expect(rows.observed[0]?.helper).toBe(helper);
  expect(rows.observed[0]?.worker).toBeUndefined();
  expect(rows.observed[0]?.task.status).toBe("cancelled");
});

it("follows Lead continuation chains when aggregating helper tasks and team rows", () => {
  const baseProjection = makeThreadProjectionFixture();
  const rootRunId = RunId.make("run-lead-1");
  const retryRunId = RunId.make("run-lead-2");
  const helper = {
    id: "cdf41b11-1298-4984-844d-0488dc913abb",
    role: "Builder",
    instructions: "Ship it",
    target: baseProjection.thread.modelSelection,
  };
  const projection = {
    ...baseProjection,
    runs: [
      {
        ...baseProjection.runs[0]!,
        id: rootRunId,
        ordinal: 1,
        status: "failed" as const,
      },
      {
        ...baseProjection.runs[0]!,
        id: retryRunId,
        ordinal: 2,
        status: "running" as const,
        restartContinuationOfRunId: rootRunId,
      },
    ],
  };
  const retryTask = {
    id: NodeId.make(
      "node:delegated-task:" + encodeURIComponent("command:mcp:session:delegate-task:" + helper.id),
    ),
    threadId: projection.thread.id,
    runId: retryRunId,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: projection.thread.providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make("child-retry"),
    nativeTaskRef: null,
    prompt: "Ship it",
    title: "Builder",
    model: null,
    status: "running",
    progress: "Resumed work",
    result: null,
    startedAt: projection.thread.updatedAt,
    completedAt: null,
    updatedAt: projection.thread.updatedAt,
  } as const;

  const rows = hiveTeamRows(
    {
      mode: "swarm",
      kind: "code",
      helpers: [helper],
      autoSize: false,
      synthesis: true,
      sources: [],
      skills: [],
      pool: [],
      evaluation: "lead",
    },
    rootRunId,
    projection,
    [retryTask],
  );
  expect(rows.missing).toEqual([]);
  expect(rows.observed).toHaveLength(1);
  expect(rows.observed[0]?.helper).toBe(helper);
  expect(rows.observed[0]?.task.runId).toBe(retryRunId);

  const summary = swarmRunSummary([retryTask], new Set([rootRunId, retryRunId]));
  expect([...summary.counts]).toEqual([["running", 1]]);
  expect(summary.latest).toBe(retryTask);
});

it("keeps delegate reports attributed without turning prompts, titles or status into posts", () => {
  const agent = {
    id: NodeId.make("task"),
    origin: "app_owned" as const,
    driver: ProviderDriverKind.make("codex"),
    childThreadId: ThreadId.make("child"),
    title: "Parser",
    prompt: "Private assignment",
    status: "failed" as const,
    progress: "  Checked 3 files  ",
    result: "Build failed",
    startedAt: DateTime.makeUnsafe(1),
    updatedAt: DateTime.makeUnsafe(2),
    completedAt: DateTime.makeUnsafe(3),
  };
  const events = workerHiveEvents([agent], () => "Reader", "Agent");
  const frame = hiveFrame(events, null);
  expect(frame.board).toMatchObject([
    {
      id: "task/progress",
      at: 2,
      from: { name: "Reader" },
      channel: "progress",
      text: "Checked 3 files",
    },
    {
      id: "task/result",
      at: 3,
      from: { name: "Reader" },
      channel: "failure",
      text: "Build failed",
    },
  ]);
  expect(frame.members).toMatchObject([{ status: "failed" }]);
  const reports = (progress: string, result: string) =>
    hiveFrame(
      workerHiveEvents([{ ...agent, progress, result }], () => "Reader", "Agent"),
      null,
    ).board;
  expect(reports("Reader", "Parser")).toEqual([]);
  expect(reports("  ", "Private assignment")).toEqual([]);
  expect(reports("same", " same ")).toMatchObject([{ id: "task/result" }]);
  expect(hiveFrame([], { events, position: 2 }).board).toEqual(frame.board.slice(0, 1));
});

it("replays launches, the board and a verifier's request at their observed positions", () => {
  const coordinator = ProviderThreadId.make("native-coordinator");
  const parent = ThreadId.make("parent");
  const agent = (name: string, at: number, role = "worker") => ({
    id: NodeId.make(name),
    origin: "provider_native" as const,
    driver: ProviderDriverKind.make("antigravity"),
    childThreadId: ThreadId.make(name),
    swarm: {
      coordinator,
      members: [{ name: "@" + name, role }],
      transitions: [{ at, status: "running" as const }],
    },
  });
  const author = agent("author", 1);
  const tests = agent("tests", 2);
  const review = agent("qa", 4, "verifier");
  const groups = swarmGroups([
    author,
    tests,
    review,
    { ...author, origin: "app_owned" },
    { ...author, swarm: undefined },
  ]);
  const group = groups.get(coordinator)!;
  expect(group.map((a) => a.childThreadId)).toEqual([
    author.childThreadId,
    tests.childThreadId,
    review.childThreadId,
  ]);
  const item = (
    threadId: ThreadId,
    time: number,
    name: "post_message" | "read_board" | "swarm_wait",
    text = "",
  ): OrchestrationV2TurnItem => ({
    id: TurnItemId.make("tool-" + time),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: threadId === parent ? coordinator : null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: time,
    status: "completed",
    title: name,
    startedAt: DateTime.makeUnsafe(time),
    completedAt: DateTime.makeUnsafe(time),
    updatedAt: DateTime.makeUnsafe(time),
    type: "dynamic_tool",
    toolName: name,
    swarmTool: { name },
    input: { channel: "main", text },
  });
  const root = [item(parent, 3, "post_message", "@author Review the parser")];
  const reviewPosts = [
    item(review.childThreadId, 6, "read_board"),
    item(
      review.childThreadId,
      7,
      "post_message",
      "@author Changes requested: cover the empty input case.",
    ),
  ];
  const children = new Map([
    [author.childThreadId, [item(author.childThreadId, 5, "post_message", "@qa Ready for review")]],
    [review.childThreadId, reviewPosts],
  ]);
  const events = hiveEvents(group, root, children);
  expect(events.map((e) => e.at)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(hiveFrame(events, { events, position: 1 }).members.map((n) => n.name)).toEqual([
    "@author",
  ]);
  const earlier = hiveFrame(events, { events, position: 6 });
  expect(earlier.board.map((p) => p.text)).toEqual([
    "@author Review the parser",
    "@qa Ready for review",
  ]);
  expect(earlier.board.some((post) => verifier(post.from))).toBe(false);
  const request = hiveFrame(events, null).board.at(-1)!;
  expect(verifier(request.from)).toBe(true);
  expect(request.mentions).toEqual(["author"]);
  expect(request.from?.threadId).toBe(review.childThreadId);
  expect(request.text).toContain("Changes requested");

  const replay = { events, position: 7 };
  const live = hiveEvents(
    group,
    root,
    new Map(children).set(review.childThreadId, [
      ...reviewPosts,
      item(review.childThreadId, 8, "post_message", "@author Verified the empty input case."),
      { ...item(review.childThreadId, 9, "post_message", "@author Unsent"), status: "failed" },
    ]),
  );
  expect(hiveFrame(live, replay).board.at(-1)).toEqual(request);
  const latest = hiveFrame(live, null);
  expect(latest.position).toBe(8);
  expect(latest.board.at(-1)?.text).toBe("@author Verified the empty input case.");
});
