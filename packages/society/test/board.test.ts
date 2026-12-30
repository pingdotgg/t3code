import { describe, expect, it } from "vite-plus/test";

import type { BridgeEvent } from "../src/bridge.ts";
import { FakeT3Bridge } from "../src/bridge.ts";
import {
  ALL_TOGETHER,
  BOX_SIZE,
  boardAgents,
  boxForm,
  fitCamera,
  layoutBoard,
  orderTodos,
  packSystem,
  type OrderedTodo,
  type PhaseTables,
} from "../src/layout/board.ts";
import type {
  BridgeProviderModels,
  RoleModelSelection,
  SocietyAgent,
  SocietyProcess,
  Todo,
} from "../src/protocol/index.ts";

const T0 = "2026-01-01T00:00:00.000Z";

function makeTodo(id: string, overrides: Partial<Todo> = {}): Todo {
  return {
    id,
    title: `Todo ${id}`,
    body: "",
    t3_project_id: null,
    state: "open",
    touched_at: T0,
    tracked: false,
    agent_id: null,
    handed_to: null,
    plan_agent_id: null,
    created_by: "human",
    created_at: T0,
    updated_at: T0,
    started_at: null,
    started_by: null,
    done_at: null,
    done_by: null,
    outcome: null,
    pr_url: null,
    assign_asked_at: null,
    no_project: false,
    deleted_at: null,
    ...overrides,
  };
}

function makeAgent(id: string, overrides: Partial<SocietyAgent> = {}): SocietyAgent {
  return {
    id,
    t3_thread_id: `thr_${id}`,
    address: id,
    kind: "specialist",
    parent_id: null,
    t3_project_id: null,
    brief: "",
    notify_owner: false,
    plan_todo_id: null,
    title: `Agent ${id}`,
    activity: "idle",
    settled: false,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
}

const MODEL: RoleModelSelection = { providerInstanceId: "codex", model: "gpt-5-codex" };

const PROVIDERS: BridgeProviderModels[] = [
  {
    providerInstanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    available: true,
    models: [{ slug: "gpt-5-codex" }],
  },
];

function makeProcess(id: string, overrides: Partial<SocietyProcess> = {}): SocietyProcess {
  return {
    id,
    kind: "command",
    label: `Process ${id}`,
    command: "sleep 60",
    cwd: null,
    t3_project_id: null,
    project_slug: null,
    t3_thread_id: null,
    agent_address: null,
    pid: 42,
    status: "running",
    started_at: T0,
    can_stop: true,
    ...overrides,
  };
}

describe("fitCamera", () => {
  it("centres on the bounds and fits them inside the viewport with the margin", () => {
    const cam = fitCamera(
      { minX: -100, minY: -50, maxX: 100, maxY: 50 },
      { w: 1000, h: 800 },
      { margin: 100 },
    );
    expect(cam.cx).toBe(0);
    expect(cam.cy).toBe(0);
    // 1000 - 200 = 800 wide for 200 world units → zoom 1 (capped at the default maxZoom 1).
    expect(cam.zoom).toBe(1);
  });

  it("zooms out to fit large bounds and clamps to the zoom limits", () => {
    const large = fitCamera(
      { minX: 0, minY: 0, maxX: 2000, maxY: 2000 },
      { w: 1000, h: 800 },
      { margin: 100 },
    );
    // 800 / 2000 wide and 600 / 2000 tall: the tighter height wins.
    expect(large.zoom).toBeCloseTo(0.3, 5);
    const clamped = fitCamera(
      { minX: 0, minY: 0, maxX: 10_000, maxY: 10_000 },
      { w: 1000, h: 800 },
      { margin: 100 },
    );
    expect(clamped.zoom).toBe(0.15);
    const raised = fitCamera(
      { minX: 0, minY: 0, maxX: 10_000, maxY: 10_000 },
      { w: 1000, h: 800 },
      { margin: 100, minZoom: 0.2 },
    );
    expect(raised.zoom).toBe(0.2);
    const capped = fitCamera(
      { minX: 0, minY: 0, maxX: 1, maxY: 1 },
      { w: 1000, h: 800 },
      { maxZoom: 2 },
    );
    expect(capped.zoom).toBe(2);
  });

  it("never divides by zero for degenerate bounds", () => {
    const cam = fitCamera({ minX: 5, minY: 5, maxX: 5, maxY: 5 }, { w: 800, h: 600 });
    expect(cam.cx).toBe(5);
    expect(cam.cy).toBe(5);
    expect(Number.isFinite(cam.zoom)).toBe(true);
  });
});

describe("boxForm", () => {
  const item = (id: string, phase: OrderedTodo["phase"]): OrderedTodo => ({
    todo: makeTodo(id),
    phase,
  });

  it("draws live work as a live box, or a slip when resting", () => {
    expect(boxForm(item("a", "working"))).toBe("live");
    expect(boxForm(item("a", "needs"))).toBe("live");
    expect(boxForm(item("a", "working"), { resting: new Set(["a"]) })).toBe("next");
  });

  it("draws handed-over work as a slip", () => {
    expect(boxForm(item("a", "handed"))).toBe("next");
  });

  it("makes the first `next` not-started to-dos slips and the rest chips", () => {
    expect(boxForm(item("a", "open"), { openBefore: 0, next: 2 })).toBe("next");
    expect(boxForm(item("a", "open"), { openBefore: 1, next: 2 })).toBe("next");
    expect(boxForm(item("a", "open"), { openBefore: 2, next: 2 })).toBe("later");
  });

  it("counts handed-over to-dos against the slip quota", () => {
    expect(boxForm(item("a", "open"), { next: 2, handedBefore: 1, openBefore: 0 })).toBe("next");
    expect(boxForm(item("a", "open"), { next: 2, handedBefore: 1, openBefore: 1 })).toBe("later");
    expect(boxForm(item("a", "open"), { next: 2, handedBefore: 3, openBefore: 0 })).toBe("later");
  });

  it("matches the forms packSystem gives a cluster", () => {
    const ordered = [item("live", "working"), item("slip", "handed"), item("open1", "open")];
    const boxes = packSystem(ordered, { ...ALL_TOGETHER, all: false });
    expect(boxes.find((b) => b.id === "live")?.form).toBe("live");
    expect(boxes.find((b) => b.id === "slip")?.form).toBe("next");
    expect(boxes.find((b) => b.id === "open1")?.form).toBe("next");
    expect(boxForm(ordered[0] as OrderedTodo)).toBe("live");
    expect(boxForm(ordered[1] as OrderedTodo)).toBe("next");
    expect(boxForm(ordered[2] as OrderedTodo, { handedBefore: 1 })).toBe("next");
  });
});

describe("orderTodos", () => {
  it("puts needs you first, then failures, running work, handed over, and not started", () => {
    const agents: Record<string, SocietyAgent> = {
      agt_needs: makeAgent("agt_needs", { activity: "working" }),
      agt_error: makeAgent("agt_error", { activity: "error" }),
      agt_work: makeAgent("agt_work", { activity: "working" }),
    };
    const todos: Record<string, Todo> = {
      tdo_open_old: makeTodo("tdo_open_old", { touched_at: "2026-01-01T00:00:00.000Z" }),
      tdo_open_new: makeTodo("tdo_open_new", { touched_at: "2026-01-02T00:00:00.000Z" }),
      tdo_handed: makeTodo("tdo_handed", {
        state: "active",
        handed_to: "agt_hand",
        touched_at: "2026-01-01T00:00:00.000Z",
      }),
      tdo_work: makeTodo("tdo_work", {
        state: "active",
        agent_id: "agt_work",
        started_at: "2026-01-01T00:00:00.000Z",
      }),
      tdo_error: makeTodo("tdo_error", {
        state: "active",
        agent_id: "agt_error",
        started_at: "2026-01-01T00:00:00.000Z",
      }),
      tdo_needs: makeTodo("tdo_needs", {
        state: "active",
        agent_id: "agt_needs",
        started_at: "2026-01-01T00:00:00.000Z",
      }),
    };
    const tables: PhaseTables = {
      agents,
      pendingRequestThreadIds: new Set(["thr_agt_needs"]),
    };
    const ordered = orderTodos(todos, tables);
    expect(ordered.map((o) => o.todo.id)).toEqual([
      "tdo_needs",
      "tdo_error",
      "tdo_work",
      "tdo_handed",
      "tdo_open_new",
      "tdo_open_old",
    ]);
    expect(ordered.map((o) => o.phase)).toEqual([
      "needs",
      "failed",
      "working",
      "handed",
      "open",
      "open",
    ]);
  });

  it("leaves out done and deleted to-dos", () => {
    const todos: Record<string, Todo> = {
      tdo_done: makeTodo("tdo_done", { state: "done", done_at: T0 }),
      tdo_deleted: makeTodo("tdo_deleted", { deleted_at: T0 }),
      tdo_open: makeTodo("tdo_open"),
    };
    const ordered = orderTodos(todos, { agents: {} });
    expect(ordered.map((o) => o.todo.id)).toEqual(["tdo_open"]);
  });

  it("reads phases from settled agents, pull requests and last turn statuses", () => {
    const agents: Record<string, SocietyAgent> = {
      agt_settled: makeAgent("agt_settled", { settled: true }),
      agt_pr: makeAgent("agt_pr", { activity: "idle" }),
      agt_stopped: makeAgent("agt_stopped", { activity: "idle" }),
    };
    const todos: Record<string, Todo> = {
      tdo_settled: makeTodo("tdo_settled", { state: "active", agent_id: "agt_settled" }),
      tdo_pr: makeTodo("tdo_pr", { state: "active", agent_id: "agt_pr" }),
      tdo_stopped: makeTodo("tdo_stopped", { state: "active", agent_id: "agt_stopped" }),
    };
    const ordered = orderTodos(todos, {
      agents,
      prStates: { agt_pr: { url: "https://example.test/pr/1", state: "open" } },
      lastTurnStatuses: { agt_stopped: "interrupted" },
    });
    const phase = (id: string) => ordered.find((o) => o.todo.id === id)?.phase;
    expect(phase("tdo_settled")).toBe("settled");
    expect(phase("tdo_pr")).toBe("review");
    expect(phase("tdo_stopped")).toBe("stopped");
  });
});

describe("layoutBoard", () => {
  it("returns an empty layout for no to-dos", () => {
    const layout = layoutBoard({ todos: {}, agents: {} });
    expect(layout).toEqual({ ordered: [], boxes: [], regions: [] });
  });

  it("packs all together when regions are off", () => {
    const agents: Record<string, SocietyAgent> = {
      agt_a: makeAgent("agt_a", { activity: "working" }),
    };
    const todos: Record<string, Todo> = {
      tdo_live: makeTodo("tdo_live", { state: "active", agent_id: "agt_a" }),
      tdo_open: makeTodo("tdo_open"),
    };
    const layout = layoutBoard({ todos, agents, regions: false });
    expect(layout.regions).toEqual([]);
    expect(layout.ordered.map((o) => o.todo.id)).toEqual(["tdo_live", "tdo_open"]);
    const live = layout.boxes.find((b) => b.id === "tdo_live");
    expect(live?.form).toBe("live");
    expect(live?.w).toBe(BOX_SIZE.live.w);
    expect(live?.h).toBe(BOX_SIZE.live.h);
    const open = layout.boxes.find((b) => b.id === "tdo_open");
    expect(open?.form).toBe("next");
  });

  it("groups into regions in project order, unassigned last", () => {
    const todos: Record<string, Todo> = {
      tdo_p1: makeTodo("tdo_p1", { t3_project_id: "prj_1" }),
      tdo_p2: makeTodo("tdo_p2", { t3_project_id: "prj_2" }),
      tdo_none: makeTodo("tdo_none"),
    };
    const layout = layoutBoard({
      todos,
      agents: {},
      projectOrder: ["prj_2", "prj_1"],
    });
    expect(layout.regions.map((r) => r.projectId)).toEqual(["prj_2", "prj_1", null]);
    expect(layout.regions.map((r) => r.key)).toEqual([
      "project:prj_2",
      "project:prj_1",
      "project:none",
    ]);
    // Every box sits inside its region.
    for (const box of layout.boxes) {
      const project = box.item?.todo.t3_project_id ?? null;
      const region = layout.regions.find((r) => r.projectId === project);
      expect(region).toBeDefined();
      expect(Math.abs(box.x - (region?.x ?? 0))).toBeLessThanOrEqual((region?.w ?? 0) / 2);
      expect(Math.abs(box.y - (region?.y ?? 0))).toBeLessThanOrEqual((region?.h ?? 0) / 2);
    }
  });

  it("is deterministic for the same tables", () => {
    const todos: Record<string, Todo> = {
      tdo_a: makeTodo("tdo_a", { t3_project_id: "prj_1" }),
      tdo_b: makeTodo("tdo_b", { t3_project_id: "prj_2" }),
    };
    const input = { todos, agents: {}, projectOrder: ["prj_1", "prj_2"] };
    expect(layoutBoard(input)).toEqual(layoutBoard(input));
  });

  it("draws resting to-dos as slips instead of live boxes", () => {
    const agents: Record<string, SocietyAgent> = {
      agt_a: makeAgent("agt_a", { activity: "idle", updated_at: "2026-01-01T00:00:00.000Z" }),
      agt_b: makeAgent("agt_b", { activity: "idle", updated_at: "2026-01-01T00:00:00.000Z" }),
    };
    const todos: Record<string, Todo> = {
      tdo_rest: makeTodo("tdo_rest", { state: "active", agent_id: "agt_a" }),
      tdo_live: makeTodo("tdo_live", { state: "active", agent_id: "agt_b" }),
    };
    const layout = layoutBoard({
      todos,
      agents,
      regions: false,
      resting: new Set(["tdo_rest"]),
    });
    expect(layout.boxes.find((b) => b.id === "tdo_rest")?.form).toBe("next");
    expect(layout.boxes.find((b) => b.id === "tdo_live")?.form).toBe("live");
  });
});

describe("boardAgents", () => {
  it("returns the same record without looking when the tables are the same objects", () => {
    const agents: Record<string, SocietyAgent> = { agt_a: makeAgent("agt_a") };
    const todos: Record<string, Todo> = {};
    const select = boardAgents();
    const first = select({ agents, todos });
    expect(select({ agents, todos })).toBe(first);
  });

  it("keeps the same record and agent objects while nothing it shows changed", () => {
    const agent = makeAgent("agt_a", {
      activity: "working",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    const todos: Record<string, Todo> = {
      tdo_a: makeTodo("tdo_a", { state: "active", agent_id: "agt_a" }),
    };
    const select = boardAgents();
    const first = select({ agents: { agt_a: agent }, todos });
    // New tables, new agent object, but only a field the Board does not show of a working agent.
    const nextAgent = { ...agent, updated_at: "2026-01-02T00:00:00.000Z" };
    const second = select({ agents: { agt_a: nextAgent }, todos: { ...todos } });
    expect(second).toBe(first);
    expect(second["agt_a"]).toBe(agent);
  });

  it("does not redraw for a streaming agent's time or an agent with no to-do", () => {
    const streaming = makeAgent("agt_s", {
      activity: "working",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    const idle = makeAgent("agt_i", { activity: "idle", updated_at: "2026-01-01T00:00:00.000Z" });
    const todos: Record<string, Todo> = {
      tdo_s: makeTodo("tdo_s", { state: "active", agent_id: "agt_s" }),
    };
    const select = boardAgents();
    const first = select({ agents: { agt_s: streaming, agt_i: idle }, todos });
    const second = select({
      agents: {
        agt_s: { ...streaming, updated_at: "2026-01-02T00:00:00.000Z" },
        agt_i: { ...idle, updated_at: "2026-01-02T00:00:00.000Z", activity: "waiting" },
      },
      todos,
    });
    expect(second).toBe(first);
  });

  it("returns a new agent object when its shown activity changes", () => {
    const agent = makeAgent("agt_a", { activity: "working" });
    const todos: Record<string, Todo> = {
      tdo_a: makeTodo("tdo_a", { state: "active", agent_id: "agt_a" }),
    };
    const select = boardAgents();
    const first = select({ agents: { agt_a: agent }, todos });
    const nextAgent = { ...agent, activity: "error" as const };
    const second = select({ agents: { agt_a: nextAgent }, todos });
    expect(second).not.toBe(first);
    expect(second["agt_a"]).toBe(nextAgent);
  });

  it("returns a new agent object when a handed-over agent's brief changes", () => {
    const agent = makeAgent("agt_a", { brief: "first" });
    const todos: Record<string, Todo> = {
      tdo_a: makeTodo("tdo_a", { state: "active", handed_to: "agt_a" }),
    };
    const select = boardAgents();
    const first = select({ agents: { agt_a: agent }, todos });
    const nextAgent = { ...agent, brief: "second" };
    const second = select({ agents: { agt_a: nextAgent }, todos });
    expect(second).not.toBe(first);
    expect(second["agt_a"]).toBe(nextAgent);
  });

  it("forgets agents that are gone", () => {
    const a = makeAgent("agt_a");
    const b = makeAgent("agt_b");
    const select = boardAgents();
    const first = select({ agents: { agt_a: a, agt_b: b }, todos: {} });
    expect(Object.keys(first)).toEqual(["agt_a", "agt_b"]);
    const second = select({ agents: { agt_a: a }, todos: {} });
    expect(Object.keys(second)).toEqual(["agt_a"]);
    expect(second["agt_b"]).toBeUndefined();
  });
});

describe("FakeT3Bridge", () => {
  it("reports its dataDir and mcpBaseUrl", async () => {
    const plain = new FakeT3Bridge();
    expect(plain.dataDir).toBe("");
    expect(plain.mcpBaseUrl()).toBe("http://127.0.0.1:0/mcp/base");

    const custom = new FakeT3Bridge({ dataDir: "/tmp/society", mcpBaseUrl: null });
    expect(custom.dataDir).toBe("/tmp/society");
    expect(custom.mcpBaseUrl()).toBeNull();
  });

  it("adds and removes projects and announces them", async () => {
    const bridge = new FakeT3Bridge();
    const events: BridgeEvent[] = [];
    bridge.subscribe((event) => events.push(event));

    const project = { id: "prj_1", title: "Base Layer", workspaceRoot: "/tmp/base-layer" };
    bridge.addProject(project);
    expect(await bridge.listProjects()).toEqual([project]);
    expect(await bridge.getProject("prj_1")).toEqual(project);
    expect(await bridge.getProject("nope")).toBeNull();
    expect(events.map((e) => e.type)).toEqual(["project.created"]);

    expect(bridge.removeProject("prj_1")).toBe(true);
    expect(bridge.removeProject("prj_1")).toBe(false);
    expect(await bridge.getProject("prj_1")).toBeNull();
    expect(events.map((e) => e.type)).toEqual(["project.created", "project.deleted"]);
  });

  it("launches threads with deterministic ids and inherits the default model", async () => {
    const bridge = new FakeT3Bridge({ defaultModel: MODEL });
    bridge.addProject({ id: "prj_1", title: "P", workspaceRoot: "/tmp/p" });

    const first = await bridge.launchThread({ projectId: "prj_1", title: "Master" });
    const second = await bridge.launchThread({
      projectId: "prj_1",
      title: "Task",
      workspaceStrategy: { type: "worktree", baseRef: "main", branch: "task/1" },
      modelSelection: { providerInstanceId: "claude", model: "claude-sonnet" },
      initialMessage: "hello",
    });
    expect(first.id).toBe("thr_1");
    expect(second.id).toBe("thr_2");
    expect(first.cwd).toBe("/tmp/p");
    expect(first.worktreePath).toBeNull();
    expect(first.branch).toBeNull();
    expect(first.modelSelection).toEqual(MODEL);
    expect(first.settled).toBe(false);
    expect(second.worktreePath).toBe("/tmp/p/.worktrees/thr_2");
    expect(second.branch).toBe("task/1");
    expect(second.modelSelection).toEqual({ providerInstanceId: "claude", model: "claude-sonnet" });
    expect(await bridge.getThread("thr_1")).toEqual(first);
    expect((await bridge.listThreads()).map((t) => t.id)).toEqual(["thr_1", "thr_2"]);

    const messages = await bridge.readThreadMessages("thr_2");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.text).toBe("hello");
  });

  it("records sent turns and appends them to the transcript", async () => {
    const bridge = new FakeT3Bridge();
    const thread = await bridge.launchThread({ projectId: null, title: "T" });
    await bridge.sendTurn({ threadId: thread.id, text: "ping", delivery: "steer" });
    await bridge.sendTurn({
      threadId: thread.id,
      text: "pong",
      delivery: "queue",
      senderThreadId: "thr_9",
    });
    expect(bridge.sentTurns).toEqual([
      { threadId: thread.id, text: "ping", delivery: "steer" },
      { threadId: thread.id, text: "pong", delivery: "queue", senderThreadId: "thr_9" },
    ]);
    const messages = await bridge.readThreadMessages(thread.id);
    expect(messages.map((m) => m.text)).toEqual(["ping", "pong"]);
    expect((await bridge.readThreadMessages(thread.id, { limit: 1 })).map((m) => m.text)).toEqual([
      "pong",
    ]);
  });

  it("settles threads, updates models and interrupts", async () => {
    const bridge = new FakeT3Bridge();
    const events: BridgeEvent[] = [];
    bridge.subscribe((event) => events.push(event));
    const thread = await bridge.launchThread({ projectId: null, title: "T" });

    await bridge.settleThread(thread.id, true);
    expect((await bridge.getThread(thread.id))?.settled).toBe(true);
    expect(bridge.settledChanges).toEqual([{ threadId: thread.id, settled: true }]);

    const nextModel: RoleModelSelection = { providerInstanceId: "claude", model: "claude-opus" };
    await bridge.updateThreadModel(thread.id, nextModel);
    expect((await bridge.getThread(thread.id))?.modelSelection).toEqual(nextModel);

    await bridge.interruptThread(thread.id);
    expect(bridge.interruptedThreadIds).toEqual([thread.id]);
    expect(events.filter((e) => e.type === "thread.settled")).toHaveLength(1);
  });

  it("delivers events to every subscriber until it unsubscribes", () => {
    const bridge = new FakeT3Bridge();
    const a: BridgeEvent[] = [];
    const b: BridgeEvent[] = [];
    const off = bridge.subscribe((event) => a.push(event));
    bridge.subscribe((event) => b.push(event));

    bridge.emitEvent({ type: "turn.started", threadId: "thr_1", turnId: "turn_1", ts: T0 });
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);

    off();
    bridge.emitEvent({ type: "request.resolved", threadId: "thr_1", requestId: "req_1", ts: T0 });
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(2);
  });

  it("completes turns, streams deltas and records the transcript", async () => {
    const bridge = new FakeT3Bridge();
    const events: BridgeEvent[] = [];
    bridge.subscribe((event) => events.push(event));
    const thread = await bridge.launchThread({ projectId: null, title: "T" });

    const turnId = bridge.startTurn(thread.id);
    bridge.emitDelta(thread.id, "thinking", "thought");
    bridge.emitDelta(thread.id, "hello");
    bridge.completeTurn(thread.id, "hello world");

    expect(events.map((e) => e.type)).toEqual([
      "turn.started",
      "turn.delta",
      "turn.delta",
      "turn.completed",
    ]);
    const completed = events.find((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({
      threadId: thread.id,
      turnId,
      finalText: "hello world",
      status: "completed",
    });
    const messages = await bridge.readThreadMessages(thread.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: "assistant", text: "hello world" });
  });

  it("completes turns without a preceding start and reports failures", async () => {
    const bridge = new FakeT3Bridge();
    const events: BridgeEvent[] = [];
    bridge.subscribe((event) => events.push(event));
    const thread = await bridge.launchThread({ projectId: null, title: "T" });

    bridge.completeTurn(thread.id, "", "failed", "boom");
    const completed = events.find((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({
      threadId: thread.id,
      turnId: "turn_1",
      finalText: "",
      status: "failed",
      error: "boom",
    });
  });

  it("emits request and user message events", async () => {
    const bridge = new FakeT3Bridge();
    const events: BridgeEvent[] = [];
    bridge.subscribe((event) => events.push(event));
    const thread = await bridge.launchThread({ projectId: null, title: "T" });

    bridge.emitRequestPending(thread.id, "req_1", "Approve this?");
    bridge.emitRequestResolved(thread.id, "req_1");
    const messageId = bridge.emitUserMessage(thread.id, "hi");

    expect(events.map((e) => e.type)).toEqual([
      "request.pending",
      "request.resolved",
      "user.message",
    ]);
    expect(events[0]).toMatchObject({ summary: "Approve this?" });
    expect(events[2]).toMatchObject({ messageId, text: "hi" });
    expect((await bridge.readThreadMessages(thread.id))[0]?.text).toBe("hi");
  });

  it("tracks pull requests and merges", async () => {
    const bridge = new FakeT3Bridge();
    const events: BridgeEvent[] = [];
    bridge.subscribe((event) => events.push(event));
    const thread = await bridge.launchThread({ projectId: null, title: "T" });

    bridge.updatePr(thread.id, "https://example.test/pr/1", "open");
    expect(await bridge.getThread(thread.id)).toMatchObject({
      prUrl: "https://example.test/pr/1",
      prState: "open",
    });
    bridge.mergePr(thread.id, "https://example.test/pr/1");
    expect(await bridge.getThread(thread.id)).toMatchObject({ prState: "merged" });
    expect(events.map((e) => e.type)).toEqual(["pr.updated", "pr.updated"]);
    expect(events[1]).toMatchObject({ prState: "merged" });
  });

  it("serves models, processes and fast completions", async () => {
    const bridge = new FakeT3Bridge();
    expect(await bridge.getDefaultModel()).toBeNull();
    bridge.setDefaultModel(MODEL);
    expect(await bridge.getDefaultModel()).toEqual(MODEL);

    expect(await bridge.listAvailableModels()).toEqual([]);
    bridge.setAvailableModels(PROVIDERS);
    expect(await bridge.listAvailableModels()).toEqual(PROVIDERS);

    bridge.setProcesses([makeProcess("prc_1"), makeProcess("prc_2")]);
    expect((await bridge.listProcesses()).map((p) => p.id)).toEqual(["prc_1", "prc_2"]);
    expect(await bridge.stopProcess("prc_1")).toBe(true);
    expect(await bridge.stopProcess("prc_1")).toBe(false);
    expect((await bridge.listProcesses()).map((p) => p.id)).toEqual(["prc_2"]);

    expect(await bridge.completeFast({ system: "s", prompt: "p" })).toBe("");
    const seen: string[] = [];
    bridge.setCompleteFastHandler((input) => {
      seen.push(input.prompt);
      return `summary: ${input.prompt}`;
    });
    expect(await bridge.completeFast({ system: "s", prompt: "hello", maxTokens: 16 })).toBe(
      "summary: hello",
    );
    expect(seen).toEqual(["hello"]);
  });
});
