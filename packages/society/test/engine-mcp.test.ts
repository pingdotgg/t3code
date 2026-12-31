import { describe, expect, it } from "vite-plus/test";

import { FakeT3Bridge } from "../src/bridge.ts";
import { createSocietyEngine, type SocietyEngine } from "../src/core/engine.ts";
import { handleApiRequest, type ApiHttpRequest } from "../src/core/httpApi.ts";
import { handleMcpRequest } from "../src/core/mcp.ts";
import {
  MCP_TOOLS,
  type MemorySearchHit,
  type MemoryTreeView,
  type MemoryZoomResult,
  type RoleModelSelection,
  type SocietyStateSnapshot,
} from "../src/protocol/index.ts";

interface ToolResult {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
}

interface EngineHarness {
  readonly bridge: FakeT3Bridge;
  readonly engine: SocietyEngine;
}

async function setup(
  options: { mcpBaseUrl?: string | null; defaultModel?: RoleModelSelection | null } = {},
): Promise<EngineHarness> {
  const bridge = new FakeT3Bridge({
    dataDir: "",
    ...(options.mcpBaseUrl !== undefined ? { mcpBaseUrl: options.mcpBaseUrl } : {}),
    ...(options.defaultModel !== undefined ? { defaultModel: options.defaultModel } : {}),
  });
  const engine = createSocietyEngine({
    bridge,
    dbPath: ":memory:",
    unassignedSweepIntervalMs: 0,
  });
  await engine.start();
  return { bridge, engine };
}

async function mcpPost(
  engine: SocietyEngine,
  token: string | null,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return handleMcpRequest(engine, {
    method: "POST",
    headers: {
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body,
  });
}

async function callTool(
  engine: SocietyEngine,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  const res = await mcpPost(engine, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const parsed = JSON.parse(res.body) as {
    result?: ToolResult;
    error?: { code: number; message: string };
  };
  expect(parsed.error).toBeUndefined();
  if (!parsed.result) throw new Error("MCP tools/call returned no result");
  return parsed.result;
}

function toolJson<T>(result: ToolResult): T {
  if (result.isError === true) {
    throw new Error(`Tool failed: ${result.content?.[0]?.text ?? "unknown error"}`);
  }
  return result.structuredContent as T;
}

async function api(
  engine: SocietyEngine,
  method: string,
  pathname: string,
  body?: unknown,
  query?: Record<string, string>,
) {
  const request: ApiHttpRequest = {
    method,
    pathname,
    searchParams: new URLSearchParams(query ?? {}),
    body,
  };
  return handleApiRequest(engine, request);
}

function parseJson<T>(body: string): T {
  return JSON.parse(body) as T;
}

describe("SocietyEngine end-to-end", () => {
  it("1. bootstraps the master and auto-creates a project agent when T3 announces a project", async () => {
    const { bridge, engine } = await setup();
    try {
      const master = engine.registry.findMaster();
      expect(master).not.toBeNull();
      expect(master?.kind).toBe("master");
      expect(master?.address).toBe("master");
      expect(bridge.threads.has(master?.t3_thread_id ?? "")).toBe(true);

      bridge.addProject({
        id: "proj_alpha",
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
      });
      await engine.flush();

      const project = engine.registry.getProject("alpha");
      expect(project?.t3_project_id).toBe("proj_alpha");
      const projectAgent = engine.registry.findProjectAgent("proj_alpha");
      expect(projectAgent?.kind).toBe("project");
      expect(projectAgent?.address).toBe("alpha");
      expect(projectAgent?.t3_project_id).toBe("proj_alpha");

      const stateRes = await api(engine, "GET", "/api/society/state");
      expect(stateRes.status).toBe(200);
      const snapshot = parseJson<SocietyStateSnapshot>(stateRes.body);
      expect(snapshot.master?.address).toBe("master");
      expect(snapshot.projects.map((p) => p.slug)).toEqual(["alpha"]);
      expect(snapshot.agents.map((a) => a.address).sort()).toEqual(["alpha", "master"]);

      // Deleting the project removes its project agent.
      bridge.removeProject("proj_alpha");
      await engine.flush();
      expect(engine.registry.getProject("alpha")).toBeNull();
      expect(engine.registry.findProjectAgent("proj_alpha")).toBeNull();
    } finally {
      await engine.stop();
    }
  });

  it("2. serves /mcp/base tools/list and send, and the project agent spawns a worktree specialist tracked by a to-do", async () => {
    const { bridge, engine } = await setup();
    try {
      bridge.addProject({
        id: "proj_alpha",
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
      });
      await engine.flush();
      const master = engine.registry.requireAgent("master");
      const projectAgent = engine.registry.requireAgent("alpha");
      const masterToken = engine.registry.ensureToken(master.id);
      const projectToken = engine.registry.ensureToken(projectAgent.id);

      // initialize handshake
      const init = await mcpPost(engine, masterToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      });
      expect(init.status).toBe(200);
      const initBody = parseJson<{
        result: {
          protocolVersion: string;
          capabilities: { tools: { listChanged: boolean } };
          serverInfo: { name: string; version: string };
        };
      }>(init.body);
      expect(initBody.result.protocolVersion).toBe("2025-06-18");
      expect(initBody.result.capabilities).toEqual({ tools: { listChanged: false } });
      expect(initBody.result.serverInfo).toEqual({ name: "base", version: "1.0.0" });

      // notifications get 202 with an empty body
      const initialized = await mcpPost(engine, masterToken, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      expect(initialized.status).toBe(202);
      expect(initialized.body).toBe("");

      const ping = await mcpPost(engine, masterToken, { jsonrpc: "2.0", id: 2, method: "ping" });
      expect(ping.status).toBe(200);
      expect(parseJson<{ result: unknown }>(ping.body).result).toEqual({});

      // tools/list carries every one of the 21 tools
      const list = await mcpPost(engine, masterToken, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
      });
      expect(list.status).toBe(200);
      const tools = parseJson<{ result: { tools: Array<{ name: string }> } }>(list.body).result
        .tools;
      expect(tools).toHaveLength(21);
      expect(tools.map((tool) => tool.name)).toEqual(MCP_TOOLS.map((tool) => tool.name));

      // a batch mixes a request and a notification; only the request is answered
      const batch = await mcpPost(engine, masterToken, [
        { jsonrpc: "2.0", id: 4, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 4 } },
      ]);
      expect(batch.status).toBe(200);
      const batchBody = parseJson<Array<{ id: number; result: unknown }>>(batch.body);
      expect(batchBody).toHaveLength(1);
      expect(batchBody[0]?.id).toBe(4);

      // security boundaries: browser Origin is refused, no token is 401, GET is 405, DELETE is 204
      const originRes = await mcpPost(
        engine,
        masterToken,
        { jsonrpc: "2.0", id: 5, method: "ping" },
        { origin: "https://evil.example" },
      );
      expect(originRes.status).toBe(403);
      const noAuth = await mcpPost(engine, null, { jsonrpc: "2.0", id: 5, method: "ping" });
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers["www-authenticate"]).toBe("Bearer");
      expect(parseJson<{ error: { code: number } }>(noAuth.body).error.code).toBe(-32001);
      const getRes = await handleMcpRequest(engine, {
        method: "GET",
        headers: { authorization: `Bearer ${masterToken}` },
        body: undefined,
      });
      expect(getRes.status).toBe(405);
      const deleteRes = await handleMcpRequest(engine, {
        method: "DELETE",
        headers: { authorization: `Bearer ${masterToken}` },
        body: undefined,
      });
      expect(deleteRes.status).toBe(204);

      // the master sends work to the project agent; it is delivered as an envelope into its chat
      const sent = await callTool(engine, masterToken, "send", {
        to: "alpha",
        body: "Ship the widget",
      });
      expect(sent.isError).toBeUndefined();
      expect(bridge.sentTurns).toHaveLength(1);
      expect(bridge.sentTurns[0]?.threadId).toBe(projectAgent.t3_thread_id);
      expect(bridge.sentTurns[0]?.text).toContain("Ship the widget");
      expect(bridge.sentTurns[0]?.text).toContain("<base-layer-messages>");
      await engine.flush();

      // the project agent spawns a specialist in its own worktree, tracked by a to-do
      const spawned = toolJson<{
        agent: { id: string; address: string; kind: string; t3_thread_id: string };
        todo: { id: string; tracked: boolean; agent_id: string | null; state: string };
      }>(
        await callTool(engine, projectToken, "spawn", {
          brief: "Implement the widget in its own git worktree",
          title: "Widget",
          project: "alpha",
          workspace: "worktree",
          todo: true,
        }),
      );
      expect(spawned.agent.kind).toBe("specialist");
      expect(spawned.agent.address).toMatch(/^alpha\//);
      const specialist = engine.registry.requireAgent(spawned.agent.t3_thread_id);
      expect(specialist.parent_id).toBe(projectAgent.id);
      const specialistThread = bridge.threads.get(specialist.t3_thread_id);
      expect(specialistThread?.worktreePath).not.toBeNull();
      expect(specialistThread?.worktreePath).toContain("/.worktrees/");
      expect(spawned.todo.tracked).toBe(true);
      expect(spawned.todo.agent_id).toBe(specialist.id);
      expect(spawned.todo.state).toBe("active");

      // list_agents sees all three
      const listed = toolJson<{ agents: Array<{ address: string; kind: string }> }>(
        await callTool(engine, masterToken, "list_agents", {}),
      );
      expect(listed.agents.map((agent) => agent.address).sort()).toEqual(
        [master.address, projectAgent.address, specialist.address].sort(),
      );

      // the project agent watches the specialist; an idle turn wakes the watcher with a notice
      await callTool(engine, projectToken, "watch", { agent: specialist.address });
      bridge.startTurn(specialist.t3_thread_id);
      bridge.emitDelta(specialist.t3_thread_id, "Building the widget now.");
      bridge.completeTurn(specialist.t3_thread_id, "Done: the widget is built.");
      await engine.flush();
      const notice = bridge.sentTurns.find(
        (turn) => turn.threadId === projectAgent.t3_thread_id && turn.text.includes("is idle"),
      );
      expect(notice).toBeDefined();
      expect(notice?.text).toContain("Done: the widget is built.");

      // read_agent reads the specialist's last turn without waking it
      const read = toolJson<{
        agent: { activity: string };
        last_turn: { status: string; final_text: string } | null;
      }>(await callTool(engine, projectToken, "read_agent", { agent: specialist.address }));
      expect(read.agent.activity).toBe("idle");
      expect(read.last_turn?.status).toBe("completed");
      expect(read.last_turn?.final_text).toBe("Done: the widget is built.");
    } finally {
      await engine.stop();
    }
  });

  it("3. rejects send to human, raises a bodyless notify_human card, and dismisses it on user.message", async () => {
    const { bridge, engine } = await setup();
    try {
      const master = engine.registry.requireAgent("master");
      const token = engine.registry.ensureToken(master.id);

      const rejected = await callTool(engine, token, "send", { to: "human", body: "hello?" });
      expect(rejected.isError).toBe(true);
      expect(rejected.content?.[0]?.text).toContain("notify_human");
      expect(bridge.sentTurns).toHaveLength(0);

      const notified = await callTool(engine, token, "notify_human", {
        kind: "decision",
        headline: "Which database should I use?",
      });
      expect(notified.isError).toBeUndefined();
      const active = engine.notifications.listActive();
      expect(active).toHaveLength(1);
      expect(active[0]?.kind).toBe("decision");
      expect(active[0]?.headline).toBe("Which database should I use?");
      expect(active[0]?.agent_id).toBe(master.id);
      expect(active[0]?.t3_thread_id).toBe(master.t3_thread_id);

      // The notification is bodyless: there is no message row carrying the text.
      expect(engine.mailbox.listMessages({ agentId: master.id })).toHaveLength(0);

      // The user answering in the chat dismisses the card.
      bridge.emitUserMessage(master.t3_thread_id, "Use SQLite");
      await engine.flush();
      expect(engine.notifications.listActive()).toHaveLength(0);

      // An invalid kind is an actionable tool error, not a crash.
      const bad = await callTool(engine, token, "notify_human", {
        kind: "urgent",
        headline: "Nope",
      });
      expect(bad.isError).toBe(true);
    } finally {
      await engine.stop();
    }
  });

  it("4. holds runaway messages, raises a breaker notification, and releases the held message through the API", async () => {
    const { bridge, engine } = await setup();
    try {
      bridge.addProject({
        id: "proj_alpha",
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
      });
      await engine.flush();
      engine.mailbox.setBreakerConfig({ mode: "hold", maxMessages: 2, windowMs: 60_000 });
      const master = engine.registry.requireAgent("master");
      const token = engine.registry.ensureToken(master.id);

      for (let index = 0; index < 2; index += 1) {
        const res = await callTool(engine, token, "send", {
          to: "alpha",
          body: `message ${index}`,
        });
        expect(res.isError).toBeUndefined();
      }
      expect(engine.mailbox.listHeld()).toHaveLength(0);
      expect(bridge.sentTurns).toHaveLength(2);

      const third = await callTool(engine, token, "send", { to: "alpha", body: "message 3" });
      expect(third.isError).toBeUndefined();
      const held = engine.mailbox.listHeld();
      expect(held).toHaveLength(1);
      expect(held[0]?.state).toBe("held");
      expect(held[0]?.body).toBe("message 3");
      expect(bridge.sentTurns).toHaveLength(2);

      const breaker = engine.notifications.listActive().find((n) => n.kind === "breaker");
      expect(breaker).toBeDefined();
      expect(breaker?.headline).toContain("Runaway breaker");

      const stateRes = await api(engine, "GET", "/api/society/state");
      const snapshot = parseJson<SocietyStateSnapshot>(stateRes.body);
      expect(snapshot.heldMessages.map((m) => m.id)).toEqual([held[0]?.id]);

      const heldId = held[0]?.id ?? "";
      const released = await api(engine, "POST", "/api/society/messages/release", { id: heldId });
      expect(released.status).toBe(200);
      expect(engine.mailbox.listHeld()).toHaveLength(0);
      expect(bridge.sentTurns).toHaveLength(3);
      expect(bridge.sentTurns[2]?.text).toContain("message 3");
      expect(engine.mailbox.require(heldId).state).toBe("delivered");

      // Cancelling a non-held message is a conflict, reported with its status code.
      const cancelConflict = await api(engine, "POST", "/api/society/messages/cancel", {
        id: heldId,
      });
      expect(cancelConflict.status).toBe(409);
      expect(parseJson<{ error: string }>(cancelConflict.body).error).toBe("conflict");
    } finally {
      await engine.stop();
    }
  });

  it("5. keeps memory leaves lossless through compaction: memory_view, memory_zoom, and FTS memory_search", async () => {
    const { bridge, engine } = await setup();
    try {
      bridge.setCompleteFastHandler(() => "");
      const master = engine.registry.requireAgent("master");
      const token = engine.registry.ensureToken(master.id);

      const sha = "4f2c9a1b7d3e8f6c5b0a9d2e1f3c4b5a6d7e8f9a";
      const shaLeaf = `Deploy gate: the release commit is ${sha} and it is final.`;
      await callTool(engine, token, "memory_note", { content: shaLeaf, scope: "global" });
      await callTool(engine, token, "memory_note", {
        content: "The alpha project uses SQLite with WAL mode for its local store.",
        scope: "global",
      });
      await callTool(engine, token, "memory_note", {
        content: "The runaway breaker holds messages after the configured threshold.",
        scope: "global",
      });
      await engine.flush();

      const view = toolJson<MemoryTreeView>(
        await callTool(engine, token, "memory_view", { scope: "global" }),
      );
      expect(view.totalLeaves).toBe(3);
      expect(view.totalNodes).toBeGreaterThanOrEqual(4);
      expect(view.uncompactedLeaves).toBe(0);
      expect(view.roots.length).toBeGreaterThanOrEqual(1);

      // Zoom into the parent node: its children still carry the verbatim leaves.
      const parent = view.roots.find((node) => node.level >= 1);
      expect(parent).toBeDefined();
      const zoomed = toolJson<MemoryZoomResult>(
        await callTool(engine, token, "memory_zoom", { node_id: parent?.id ?? -1 }),
      );
      expect(zoomed.node.id).toBe(parent?.id);
      expect(zoomed.leaf).toBeNull();
      expect(zoomed.children).toHaveLength(2);
      const zoomedLeafContents = zoomed.children.map((child) => child.leaf?.content ?? "");
      expect(zoomedLeafContents).toContain(shaLeaf);
      expect(zoomed.children.every((child) => child.leaf !== null)).toBe(true);

      // FTS5 finds the exact SHA and returns the full leaf.
      const search = toolJson<{ hits: MemorySearchHit[] }>(
        await callTool(engine, token, "memory_search", { query: sha, scope: "global" }),
      );
      expect(search.hits.length).toBeGreaterThanOrEqual(1);
      expect(search.hits[0]?.leaf.content).toBe(shaLeaf);
      expect(search.hits[0]?.node_id).not.toBeNull();

      // The HTTP API exposes the same tree and scopes.
      const treeRes = await api(engine, "GET", "/api/society/memory/tree", undefined, {
        scope: "global",
      });
      expect(treeRes.status).toBe(200);
      const treeBody = parseJson<{ tree: MemoryTreeView; scopes: string[] }>(treeRes.body);
      expect(treeBody.tree.totalLeaves).toBe(3);
      expect(treeBody.scopes).toContain("global");
    } finally {
      await engine.stop();
    }
  });

  it("6. starts a to-do, opens its plan chat, and a merged PR auto-completes the to-do and settles the specialist", async () => {
    const { bridge, engine } = await setup();
    try {
      bridge.addProject({
        id: "proj_alpha",
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
      });
      await engine.flush();
      const projectAgent = engine.registry.requireAgent("alpha");
      const projectToken = engine.registry.ensureToken(projectAgent.id);

      const added = await api(engine, "POST", "/api/society/todos/add", {
        title: "Build the widget",
        body: "Make it work in a worktree",
        project: "alpha",
      });
      expect(added.status).toBe(200);
      const todoId = parseJson<{ todo: { id: string } }>(added.body).todo.id;

      // The plan chat is created once and reused.
      const planned = await api(engine, "POST", "/api/society/todos/plan", { id: todoId });
      expect(planned.status).toBe(200);
      const planBody = parseJson<{
        todo: { plan_agent_id: string | null };
        agent: { id: string; address: string; kind: string; plan_todo_id: string | null };
        created: boolean;
      }>(planned.body);
      expect(planBody.created).toBe(true);
      expect(planBody.agent.kind).toBe("specialist");
      expect(planBody.agent.plan_todo_id).toBe(todoId);
      expect(planBody.todo.plan_agent_id).toBe(planBody.agent.id);
      const plannedAgain = await api(engine, "POST", "/api/society/todos/plan", { id: todoId });
      expect(parseJson<{ created: boolean }>(plannedAgain.body).created).toBe(false);

      // Start the to-do directly: a task specialist is created in a worktree and linked.
      const started = toolJson<{
        todo: { id: string; state: string; agent_id: string | null };
        agent: { id: string; address: string; kind: string; t3_thread_id: string };
      }>(await callTool(engine, projectToken, "start_todo", { id: todoId, via: "direct" }));
      expect(started.todo.state).toBe("active");
      expect(started.todo.agent_id).toBe(started.agent.id);
      expect(started.agent.kind).toBe("specialist");
      const specialistThread = bridge.threads.get(started.agent.t3_thread_id);
      expect(specialistThread?.worktreePath).not.toBeNull();

      // The specialist opens a PR; the to-do shows it in review.
      const prUrl = "https://github.com/example/alpha/pull/7";
      bridge.updatePr(started.agent.t3_thread_id, prUrl, "open");
      await engine.flush();
      const inReview = engine.todos.view(engine.todos.require(todoId), engine.liveContext());
      expect(inReview.pr_state).toBe("open");
      expect(inReview.pr_url).toBe(prUrl);

      // Merging the PR marks the to-do done and settles the specialist.
      bridge.mergePr(started.agent.t3_thread_id, prUrl);
      await engine.flush();
      const done = engine.todos.require(todoId);
      expect(done.state).toBe("done");
      expect(done.done_by).toBe("merge");
      expect(done.pr_url).toBe(prUrl);
      expect(done.outcome).toBe("Pull request merged");
      const settledAgent = engine.registry.requireAgent(started.agent.id);
      expect(settledAgent.settled).toBe(true);
      expect(settledAgent.activity).toBe("settled");
      expect(bridge.settledChanges).toContainEqual({
        threadId: started.agent.t3_thread_id,
        settled: true,
      });

      // The merge is noted in memory: global and the project's scope.
      const scopes = engine.memory.listScopes();
      expect(scopes).toContain("global");
      expect(scopes).toContain("project:proj_alpha");

      const snapshot = parseJson<SocietyStateSnapshot>(
        (await api(engine, "GET", "/api/society/state")).body,
      );
      expect(snapshot.prStates[started.agent.id]).toEqual({ url: prUrl, state: "merged" });
      expect(snapshot.todos.find((todo) => todo.id === todoId)?.state).toBe("done");
      expect(snapshot.doneTotal).toBe(1);

      // GET /api/society/todos/feed returns the specialist's live feed keyed by to-do.
      const feedRes = await api(engine, "GET", "/api/society/todos/feed", undefined, {
        ids: todoId,
      });
      expect(feedRes.status).toBe(200);
      const feed = parseJson<{ feeds: Record<string, unknown[]> }>(feedRes.body).feeds;
      expect(Object.keys(feed)).toEqual([todoId]);
    } finally {
      await engine.stop();
    }
  });

  it("7. write_prompt records history and raises a system notification, and getThreadInjection returns dynamic instructions with the bearer MCP server", async () => {
    const { bridge, engine } = await setup();
    try {
      bridge.addProject({
        id: "proj_alpha",
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
      });
      await engine.flush();
      const master = engine.registry.requireAgent("master");
      const projectAgent = engine.registry.requireAgent("alpha");
      const masterToken = engine.registry.ensureToken(master.id);

      const customText = "# SPECIALIST\nBe terse and ship the smallest working change.\n";
      const written = toolJson<{
        name: string;
        change_id: string | null;
        changed: boolean;
        change: { action: string; by: string; note: string } | null;
      }>(
        await callTool(engine, masterToken, "write_prompt", {
          name: "specialist",
          text: customText,
          note: "Make specialists terse",
        }),
      );
      expect(written.changed).toBe(true);
      expect(written.change_id).not.toBeNull();
      expect(written.change?.action).toBe("set");
      expect(written.change?.by).toBe("master");
      expect(written.change?.note).toBe("Make specialists terse");

      expect(engine.prompts.text("specialist")).toBe(customText);
      const history = engine.prompts.history("specialist");
      expect(history).toHaveLength(1);
      expect(history[0]?.id).toBe(written.change_id);

      const systemNotice = engine.notifications.listActive().find((n) => n.kind === "system");
      expect(systemNotice).toBeDefined();
      expect(systemNotice?.headline).toContain("specialist");
      expect(systemNotice?.agent_id).toBe(master.id);

      const historyRes = await api(engine, "GET", "/api/society/prompts/history", undefined, {
        name: "specialist",
      });
      expect(historyRes.status).toBe(200);
      expect(
        parseJson<{ changes: Array<{ id: string }> }>(historyRes.body).changes.map((c) => c.id),
      ).toEqual([written.change_id]);

      const promptsRes = await api(engine, "GET", "/api/society/prompts");
      expect(promptsRes.status).toBe(200);
      const prompts = parseJson<{ prompts: Array<{ name: string; text: string }> }>(
        promptsRes.body,
      ).prompts;
      expect(prompts.find((prompt) => prompt.name === "specialist")?.text).toBe(customText);

      // Master injection: master prompt, project memory roots, and its own bearer token.
      const masterInjection = await engine.getThreadInjection(master.t3_thread_id);
      expect(masterInjection).not.toBeNull();
      expect(masterInjection?.agent.id).toBe(master.id);
      expect(masterInjection?.instructions).toContain("MASTER AGENT");
      expect(masterInjection?.instructions).toContain("GLOBAL MEMORY");
      expect(masterInjection?.mcpServer?.name).toBe("base");
      expect(masterInjection?.mcpServer?.url).toBe(bridge.mcpBaseUrl());
      expect(masterInjection?.mcpServer?.authorizationHeader).toBe(`Bearer ${masterToken}`);
      expect(engine.registry.resolveToken(masterInjection?.mcpServer?.authorizationHeader)).toEqual(
        expect.objectContaining({ id: master.id }),
      );

      // A specialist spawned after the prompt change receives the new text dynamically.
      const projectToken = engine.registry.ensureToken(projectAgent.id);
      const spawned = toolJson<{ agent: { t3_thread_id: string } }>(
        await callTool(engine, projectToken, "spawn", {
          brief: "Do the thing",
          title: "Thing",
          project: "alpha",
        }),
      );
      const specialistInjection = await engine.getThreadInjection(spawned.agent.t3_thread_id);
      expect(specialistInjection?.instructions).toContain(
        "Be terse and ship the smallest working change.",
      );
      expect(specialistInjection?.instructions).toContain("AGENT FACTS");
      expect(specialistInjection?.instructions).toContain("alpha/thing");
      expect(specialistInjection?.mcpServer?.url).toBe("http://127.0.0.1:0/mcp/base");
      expect(specialistInjection?.mcpServer?.authorizationHeader.startsWith("Bearer ")).toBe(true);

      // A project agent's injection carries the project's memory view.
      const projectInjection = await engine.getThreadInjection(projectAgent.t3_thread_id);
      expect(projectInjection?.instructions).toContain("PROJECT MEMORY (proj_alpha)");

      // A settled agent has no injection.
      await engine.registry.settle(spawned.agent.t3_thread_id, true);
      expect(await engine.getThreadInjection(spawned.agent.t3_thread_id)).toBeNull();

      // Unknown threads are not society agents.
      expect(await engine.getThreadInjection("thr_unknown")).toBeNull();
    } finally {
      await engine.stop();
    }
  });
});

describe("ProcessesService and the society API", () => {
  it("enriches bridge processes, lists working specialists, and stops them by id", async () => {
    const { bridge, engine } = await setup();
    try {
      bridge.addProject({
        id: "proj_alpha",
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
      });
      await engine.flush();
      const projectAgent = engine.registry.requireAgent("alpha");
      const projectToken = engine.registry.ensureToken(projectAgent.id);
      const spawned = toolJson<{ agent: { id: string; t3_thread_id: string } }>(
        await callTool(engine, projectToken, "spawn", {
          brief: "Run a long command",
          title: "Runner",
          project: "alpha",
        }),
      );

      bridge.setProcesses([
        {
          id: "proc_1",
          kind: "terminal",
          label: "pnpm test",
          command: "pnpm test",
          cwd: "/tmp/alpha",
          t3_project_id: "proj_alpha",
          project_slug: null,
          t3_thread_id: projectAgent.t3_thread_id,
          agent_address: null,
          pid: 4242,
          status: "running",
          started_at: "2026-01-01T00:00:00.000Z",
          can_stop: true,
        },
      ]);
      // Mark the specialist working: it is listed even though T3 reported no process for it.
      engine.registry.setActivity(spawned.agent.id, "working");

      const listedRes = await api(engine, "GET", "/api/society/processes");
      expect(listedRes.status).toBe(200);
      const processes = parseJson<{
        processes: Array<{
          id: string;
          project_slug: string | null;
          agent_address: string | null;
        }>;
      }>(listedRes.body).processes;
      const bridgeProcess = processes.find((p) => p.id === "proc_1");
      expect(bridgeProcess?.project_slug).toBe("alpha");
      expect(bridgeProcess?.agent_address).toBe("alpha");
      const agentProcess = processes.find((p) => p.id === `agent:${spawned.agent.id}`);
      expect(agentProcess).toBeDefined();

      // Stopping a bridge process delegates to the bridge; stopping an `agent:` id interrupts it.
      const stoppedBridge = await api(engine, "POST", "/api/society/processes/stop", {
        id: "proc_1",
      });
      expect(stoppedBridge.status).toBe(200);
      expect(parseJson<{ stopped: boolean }>(stoppedBridge.body).stopped).toBe(true);
      expect(bridge.processes).toHaveLength(0);

      const stoppedAgent = await api(engine, "POST", "/api/society/processes/stop", {
        id: `agent:${spawned.agent.id}`,
      });
      expect(stoppedAgent.status).toBe(200);
      expect(bridge.interruptedThreadIds).toContain(spawned.agent.t3_thread_id);
    } finally {
      await engine.stop();
    }
  });

  it("reports unknown API routes as 404 and other methods as 405", async () => {
    const { engine } = await setup();
    try {
      const missing = await api(engine, "GET", "/api/society/nope");
      expect(missing.status).toBe(404);
      expect(parseJson<{ error: string }>(missing.body).error).toBe("not_found");

      const wrongMethod = await api(engine, "DELETE", "/api/society/state");
      expect(wrongMethod.status).toBe(405);
    } finally {
      await engine.stop();
    }
  });

  it("handles prompt optional notes/reset, project-slug memory scopes, coalesced turn feeds, and spawn-before-send", async () => {
    const { bridge, engine } = await setup();
    try {
      bridge.addProject({
        id: "proj_alpha",
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
      });
      await engine.flush();
      const projectAgent = engine.registry.requireAgent("alpha");
      const token = engine.registry.ensureToken(projectAgent.id);

      // Prompts API accepts an empty optional note and `text: null` to reset to built-in.
      const saved = await api(engine, "POST", "/api/society/prompts/write", {
        name: "specialist",
        text: "Custom specialist prompt",
        note: "",
      });
      expect(saved.status).toBe(200);
      expect(engine.prompts.get("specialist").changed).toBe(true);
      const reset = await api(engine, "POST", "/api/society/prompts/write", {
        name: "specialist",
        text: null,
        note: "",
      });
      expect(reset.status).toBe(200);
      expect(engine.prompts.get("specialist").changed).toBe(false);

      // Memory tools resolve `project:<slug>` into canonical `project:<t3_project_id>`.
      await callTool(engine, token, "memory_note", {
        content: "Alpha uses strict TypeScript.",
        scope: "project:alpha",
      });
      await engine.flush();
      const slugView = toolJson<{ scope: string; totalLeaves: number; rendered: string }>(
        await callTool(engine, token, "memory_view", { scope: "project:alpha" }),
      );
      expect(slugView.scope).toBe("project:proj_alpha");
      expect(slugView.totalLeaves).toBe(1);
      expect(slugView.rendered).toContain("Alpha uses strict TypeScript");

      // Spawn inserts the agent and delivers its brief via `sendTurn` (never racing `launchThread`).
      const spawned = toolJson<{
        agent: { id: string; t3_thread_id: string };
        todo: { id: string };
      }>(await callTool(engine, token, "spawn", { title: "Lint", brief: "Fix lint errors" }));
      const briefTurn = bridge.sentTurns.find(
        (turn) => turn.threadId === spawned.agent.t3_thread_id && turn.text === "Fix lint errors",
      );
      expect(briefTurn).toBeDefined();
      expect(engine.registry.getAgent(spawned.agent.id)).not.toBeNull();

      // Streaming `turn.delta` chunks coalesce into one feed entry per turn/kind.
      const ts = "2026-01-01T12:00:00.000Z";
      bridge.emitEvent({
        type: "turn.delta",
        threadId: spawned.agent.t3_thread_id,
        turnId: "turn_1",
        kind: "text",
        text: "Checking ",
        ts,
      });
      bridge.emitEvent({
        type: "turn.delta",
        threadId: spawned.agent.t3_thread_id,
        turnId: "turn_1",
        kind: "text",
        text: "all files now.",
        ts,
      });
      await engine.flush();
      const feed = engine.todos.feed([spawned.todo.id])[spawned.todo.id] ?? [];
      const saidEntries = feed.filter((entry) => entry.kind === "said");
      expect(saidEntries).toHaveLength(1);
      expect(saidEntries[0]?.text).toBe("Checking all files now.");

      // Deleting the project removes both its project agent and its specialists.
      bridge.removeProject("proj_alpha");
      await engine.flush();
      expect(engine.registry.getAgent(spawned.agent.id)).toBeNull();
    } finally {
      await engine.stop();
    }
  });

  it("11. resolveModelSelection uses each provider's reasoning option ID and resolves bare models without an explicit default", async () => {
    const { bridge, engine } = await setup({ defaultModel: null });
    try {
      bridge.setAvailableModels([
        {
          providerInstanceId: "antigravity",
          driver: "antigravity",
          displayName: "Antigravity",
          available: true,
          models: [
            {
              slug: "gemini-4-neon",
              label: "Gemini Neon",
              isDefault: true,
              effortOptionId: "thought_level",
              defaultEffort: "high",
              efforts: ["low", "medium", "high", "xhigh"],
            },
          ],
        },
        {
          providerInstanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          available: true,
          models: [
            {
              slug: "gpt-5.4",
              label: "GPT-5.4",
              isDefault: true,
              effortOptionId: "reasoningEffort",
              defaultEffort: "high",
              efforts: ["low", "high", "xhigh"],
            },
          ],
        },
      ]);

      expect(await engine.resolveModelSelection("antigravity/gemini-4-neon", "xhigh")).toEqual({
        providerInstanceId: "antigravity",
        model: "gemini-4-neon",
        options: { thought_level: "xhigh" },
      });
      expect(await engine.resolveModelSelection("codex/gpt-5.4", "high")).toEqual({
        providerInstanceId: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "high" },
      });
      expect(await engine.resolveModelSelection("gpt-5.4", "low")).toEqual({
        providerInstanceId: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "low" },
      });
      expect(await engine.resolveModelSelection(undefined, "medium")).toEqual({
        providerInstanceId: "antigravity",
        model: "gemini-4-neon",
        options: { thought_level: "medium" },
      });
    } finally {
      await engine.stop();
    }
  });

  it("12. covers Astra audit regressions: role model reconciliation, effort-only update_agent, PR transitions, human attribution, todo handoff/finish, memory idempotency, plan deletion, project rename, and detached stop", async () => {
    const { bridge, engine } = await setup({ defaultModel: null });
    try {
      bridge.setAvailableModels([
        {
          providerInstanceId: "antigravity",
          driver: "antigravity",
          displayName: "Antigravity",
          available: true,
          models: [
            {
              slug: "gemini-4-neon",
              label: "Gemini Neon",
              isDefault: true,
              effortOptionId: "thought_level",
              defaultEffort: "high",
              efforts: ["low", "medium", "high", "xhigh"],
            },
          ],
        },
        {
          providerInstanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          available: true,
          models: [
            {
              slug: "gpt-5.4",
              label: "GPT-5.4",
              isDefault: true,
              effortOptionId: "reasoningEffort",
              defaultEffort: "high",
              efforts: ["low", "high", "xhigh"],
            },
          ],
        },
      ]);

      bridge.addProject({
        id: "proj_alpha",
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
      });
      await engine.flush();
      const master = engine.registry.requireAgent("master");
      const alpha = engine.registry.requireAgent("alpha");
      const masterToken = engine.registry.ensureToken(master.id);

      // #1 Memory idempotency on (scope, source_type, source_ref).
      const leaf1 = engine.memory.appendLeaf({
        scope: "global",
        sourceType: "turn",
        sourceRef: "turn_dedupe_1",
        author: "master",
        content: "First turn output",
      });
      const leaf2 = engine.memory.appendLeaf({
        scope: "global",
        sourceType: "turn",
        sourceRef: "turn_dedupe_1",
        author: "master",
        content: "First turn output",
      });
      expect(leaf2.id).toBe(leaf1.id);

      // #5 Role model update reconciles idle persistent agents and reports busy ones.
      engine.registry.setActivity(alpha.id, "working");
      const updatedRoles = parseJson<{
        roleModels: Record<string, unknown>;
        updatedAgents: string[];
        busyAgents: string[];
      }>(
        (
          await api(engine, "POST", "/api/society/models/update", {
            master: {
              providerInstanceId: "antigravity",
              model: "gemini-4-neon",
              options: { thought_level: "high" },
            },
            project: {
              providerInstanceId: "codex",
              model: "gpt-5.4",
              options: { reasoningEffort: "high" },
            },
          })
        ).body,
      );
      expect(updatedRoles.updatedAgents).toEqual(["master"]);
      expect(updatedRoles.busyAgents).toEqual(["alpha"]);
      expect(bridge.threads.get(master.t3_thread_id)?.modelSelection).toEqual({
        providerInstanceId: "antigravity",
        model: "gemini-4-neon",
        options: { thought_level: "high" },
      });
      // An errored persistent agent is NOT busy and MUST be updated when its role model changes.
      engine.registry.setActivity(alpha.id, "error");
      const erroredReconcile = await engine.updateRoleModels({
        project: {
          providerInstanceId: "codex",
          model: "gpt-5.4",
          options: { reasoningEffort: "medium" },
        },
      });
      expect(erroredReconcile.updatedAgents).toEqual(["alpha"]);
      expect(erroredReconcile.busyAgents).toEqual([]);
      expect(bridge.threads.get(alpha.t3_thread_id)?.modelSelection).toEqual({
        providerInstanceId: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "medium" },
      });
      engine.registry.setActivity(alpha.id, "idle");

      // #6 Effort-only update_agent preserves the target's current provider/model instead of switching to specialist default.
      await callTool(engine, masterToken, "update_agent", {
        agent: "master",
        effort: "xhigh",
      });
      expect(bridge.threads.get(master.t3_thread_id)?.modelSelection).toEqual({
        providerInstanceId: "antigravity",
        model: "gemini-4-neon",
        options: { thought_level: "xhigh" },
      });

      // #15 Agent/system user.message does not dismiss human notifications; genuine human message does.
      const card = engine.notifications.notifyHuman(master.id, {
        kind: "decision",
        headline: "Need human confirmation",
      });
      bridge.emitUserMessage(master.t3_thread_id, "Automated system message", {
        createdBy: "system",
      });
      bridge.emitUserMessage(master.t3_thread_id, "Peer agent message", {
        createdBy: "agent",
        senderThreadId: alpha.t3_thread_id,
      });
      await engine.flush();
      expect(engine.notifications.listActive().map((n) => n.id)).toContain(card.id);
      bridge.emitUserMessage(master.t3_thread_id, "Proceed please", { createdBy: "user" });
      await engine.flush();
      expect(engine.notifications.listActive().map((n) => n.id)).not.toContain(card.id);

      // #16 Invalid todo ID fails before spawning any specialist thread.
      const threadCountBefore = bridge.threads.size;
      await expect(
        engine.spawnSpecialist(master.id, {
          brief: "Do work",
          todo: "td_nonexistent",
        }),
      ).rejects.toThrow(/No to-do/);
      expect(bridge.threads.size).toBe(threadCountBefore);

      // #16 Concurrent todo start serializes so only one specialist is spawned.
      const raceTodo = engine.todos.add({ title: "Race check", project: "alpha" }, "human");
      const [firstStart, secondStart] = await Promise.allSettled([
        engine.todos.start(raceTodo.id, { via: "direct" }, "human"),
        engine.todos.start(raceTodo.id, { via: "direct" }, "human"),
      ]);
      expect([firstStart.status, secondStart.status].sort()).toEqual(["fulfilled", "rejected"]);

      // #17 Master unassigned-todo handoff after assigning a project.
      const unassigned = engine.todos.add({ title: "Place me" }, "human");
      await engine.todos.start(unassigned.id, undefined, "human");
      expect(engine.todos.require(unassigned.id).handed_to).toBe(master.id);
      engine.todos.update(unassigned.id, { project: "alpha" }, master.address);
      const handedOff = await engine.todos.start(unassigned.id, undefined, master.address);
      expect(handedOff.todo.handed_to).toBe(alpha.id);

      // #18 Marking an active todo done sends a finishing notice unless no_finish: true.
      const turnsBeforeDone = bridge.sentTurns.length;
      engine.todos.update(handedOff.todo.id, { state: "done", outcome: "Landed" }, "human");
      await engine.flush();
      expect(bridge.sentTurns.length).toBe(turnsBeforeDone + 1);
      expect(bridge.sentTurns.at(-1)?.text).toContain("marked done");

      const silentTodo = engine.todos.add({ title: "Silent done", project: "alpha" }, "human");
      await engine.todos.start(silentTodo.id, undefined, "human");
      const turnsBeforeSilent = bridge.sentTurns.length;
      engine.todos.update(silentTodo.id, { state: "done", no_finish: true }, "human");
      await engine.flush();
      expect(bridge.sentTurns.length).toBe(turnsBeforeSilent);

      // #10 Failed mailbox delivery does not advance todo state or assign_asked_at.
      const failTodo = engine.todos.add({ title: "Delivery failure" }, "human");
      const realSendTurn = bridge.sendTurn.bind(bridge);
      bridge.sendTurn = async () => {
        throw new Error("T3 unavailable");
      };
      await expect(engine.todos.start(failTodo.id, undefined, "human")).rejects.toThrow(
        /Could not deliver/,
      );
      expect(engine.todos.require(failTodo.id).state).toBe("open");
      expect(await engine.todos.sweepUnassignedToMaster()).toBe(0);
      expect(engine.todos.require(failTodo.id).assign_asked_at).toBeNull();
      bridge.sendTurn = realSendTurn;

      // #11 Re-syncing an already-merged PR does not re-complete a new todo; pr.cleared wipes state.
      const prWorker = await engine.registry.spawn(alpha.id, {
        title: "PR worker",
        brief: "Ship PR",
        project: "alpha",
        sendBrief: false,
      });
      const prUrl = "https://github.com/acme/alpha/pull/42";
      bridge.updatePr(prWorker.t3_thread_id, prUrl, "open");
      bridge.mergePr(prWorker.t3_thread_id, prUrl);
      await engine.flush();
      // Unsettle and assign a new todo, then replay a sync of the already-merged historical PR.
      await engine.registry.settle(prWorker.id, false);
      const nextTodo = engine.todos.add({ title: "Next task", project: "alpha" }, "human");
      await engine.todos.start(nextTodo.id, { agent: prWorker.id }, "human");
      bridge.mergePr(prWorker.t3_thread_id, prUrl);
      await engine.flush();
      expect(engine.todos.require(nextTodo.id).state).toBe("active");
      bridge.emitEvent({
        type: "pr.cleared",
        threadId: prWorker.t3_thread_id,
        ts: "2026-01-01T12:00:00.000Z",
      });
      await engine.flush();
      expect(engine.prStates.has(prWorker.t3_thread_id)).toBe(false);

      // #12 Detached heuristic process IDs cannot be killed.
      expect(await engine.processes.stop("detached:99999")).toEqual({ stopped: false });

      // #19 Deleting a plan chat thread clears plan_agent_id.
      const plannedTodo = engine.todos.add({ title: "Plan me", project: "alpha" }, "human");
      const planned = await engine.todos.ensurePlanChat(plannedTodo.id);
      expect(engine.todos.require(plannedTodo.id).plan_agent_id).toBe(planned.agent.id);
      bridge.emitEvent({
        type: "thread.deleted",
        threadId: planned.agent.t3_thread_id,
        ts: "2026-01-01T12:00:00.000Z",
      });
      await engine.flush();
      expect(engine.todos.require(plannedTodo.id).plan_agent_id).toBeNull();

      // #21 Project rename & workspace root update preserves slug.
      bridge.emitEvent({
        type: "project.updated",
        projectId: "proj_alpha",
        title: "Alpha Renamed",
        workspaceRoot: "/tmp/alpha-moved",
        ts: "2026-01-01T12:00:00.000Z",
      });
      await engine.flush();
      const renamedProject = engine.registry.requireProject("proj_alpha");
      expect(renamedProject.slug).toBe("alpha");
      expect(renamedProject.name).toBe("Alpha Renamed");
      expect(renamedProject.root_path).toBe("/tmp/alpha-moved");

      // Master can hand off a projectless active to-do via direct or explicit agent.
      const projectlessTodo = engine.todos.add({ title: "No project handoff" }, "human");
      await engine.todos.start(projectlessTodo.id, undefined, "human");
      expect(engine.todos.require(projectlessTodo.id).handed_to).toBe(master.id);
      const handedDirect = await engine.todos.start(
        projectlessTodo.id,
        { via: "direct" },
        master.address,
      );
      expect(handedDirect.agent).toBeDefined();
      expect(handedDirect.todo.agent_id).toBe(handedDirect.agent?.id);

      // Multi-PR pr.synced unlinking 1 of 2 open PRs removes the unlinked PR without resurrecting it.
      const multiPrWorker = await engine.registry.spawn(alpha.id, {
        title: "Multi PR worker",
        brief: "Ship two PRs",
        project: "alpha",
        sendBrief: false,
      });
      const prA = "https://github.com/acme/alpha/pull/101";
      const prB = "https://github.com/acme/alpha/pull/102";
      bridge.emitEvent({
        type: "pr.synced",
        threadId: multiPrWorker.t3_thread_id,
        pullRequests: [
          { url: prA, state: "open" },
          { url: prB, state: "open" },
        ],
        ts: "2026-01-01T12:01:00.000Z",
      });
      await engine.flush();
      expect(engine.prStates.get(multiPrWorker.t3_thread_id)).toEqual({ url: prA, state: "open" });
      // Unlink prB so only prA remains, then merge prA: prB must not resurrect.
      bridge.emitEvent({
        type: "pr.synced",
        threadId: multiPrWorker.t3_thread_id,
        pullRequests: [{ url: prA, state: "open" }],
        ts: "2026-01-01T12:02:00.000Z",
      });
      await engine.flush();
      bridge.emitEvent({
        type: "pr.synced",
        threadId: multiPrWorker.t3_thread_id,
        pullRequests: [{ url: prA, state: "merged" }],
        ts: "2026-01-01T12:03:00.000Z",
      });
      await engine.flush();
      expect(engine.prStates.get(multiPrWorker.t3_thread_id)).toEqual({
        url: prA,
        state: "merged",
      });
    } finally {
      await engine.stop();
    }
  });

  it("hydrates all multi-PR entries on start so already-merged historical PRs do not re-fire completion", async () => {
    const bridge = new FakeT3Bridge({ dataDir: "", mcpBaseUrl: "http://127.0.0.1:4100/mcp/base" });
    bridge.addProject({
      id: "proj_alpha",
      title: "Alpha",
      workspaceRoot: "/tmp/alpha",
      isGit: true,
    });
    const openUrl = "https://github.com/acme/alpha/pull/201";
    const mergedUrl = "https://github.com/acme/alpha/pull/200";
    const engine = createSocietyEngine({ bridge, dbPath: ":memory:" });
    try {
      await engine.start();
      const alpha = engine.registry.findProjectAgent("proj_alpha");
      if (!alpha) throw new Error("Expected alpha project agent");
      const worker = await engine.registry.spawn(alpha.id, {
        title: "Multi-PR restart",
        brief: "Work",
        project: "alpha",
        sendBrief: false,
      });
      const thread = bridge.threads.get(worker.t3_thread_id);
      if (!thread) throw new Error("Expected worker thread");
      thread.prUrl = openUrl;
      thread.prState = "open";
      thread.pullRequests = [
        { url: openUrl, state: "open" },
        { url: mergedUrl, state: "merged" },
      ];
      await engine.stop();

      const engine2 = createSocietyEngine({ bridge, dbPath: ":memory:" });
      try {
        await engine2.start();
        expect(engine2.prStates.get(worker.t3_thread_id)).toEqual({ url: openUrl, state: "open" });
        let onPrMergedCalls = 0;
        const origOnPrMerged = engine2.todos.onPrMerged.bind(engine2.todos);
        engine2.todos.onPrMerged = async (threadId, prUrl) => {
          onPrMergedCalls += 1;
          return origOnPrMerged(threadId, prUrl);
        };
        const leavesBefore = engine2.memory.getTree("global").totalLeaves;
        bridge.emitEvent({
          type: "pr.synced",
          threadId: worker.t3_thread_id,
          pullRequests: [
            { url: openUrl, state: "open" },
            { url: mergedUrl, state: "merged" },
          ],
          ts: "2026-01-01T12:10:00.000Z",
        });
        await engine2.flush();
        expect(onPrMergedCalls).toBe(0);
        expect(engine2.memory.getTree("global").totalLeaves).toBe(leavesBefore);
      } finally {
        await engine2.stop();
      }
    } finally {
      await engine.stop();
    }
  });
});
