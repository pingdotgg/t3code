import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { FakeT3Bridge, type BridgeProject } from "../src/bridge.ts";
import { SocietyError } from "../src/core/errors.ts";
import { SocietyEventBus } from "../src/core/events.ts";
import { SocietyMailbox } from "../src/core/mailbox.ts";
import { RoleModelsManager, type PromptModelVariables } from "../src/core/models.ts";
import { NotificationManager } from "../src/core/notifications.ts";
import { PromptStore } from "../src/core/prompt-store.ts";
import { buildAgentInstructions, type BuildInstructionsContext } from "../src/core/prompts.ts";
import { SocietyRegistry } from "../src/core/registry.ts";
import { openMemoryStore } from "../src/core/store.ts";
import {
  MAX_FEED_BUFFER_PER_THREAD,
  PURGE_AFTER_MS,
  TodoManager,
  type TodoLiveContext,
} from "../src/core/todos.ts";
import type { PromptChange, SocietyAgent, SocietyProject } from "../src/protocol/index.ts";

const ALPHA_PROJECT: BridgeProject = {
  id: "proj-1",
  title: "Alpha",
  workspaceRoot: "/tmp/alpha",
  isGit: true,
};

const PROMPT_VARIABLES: PromptModelVariables = {
  masterModel: "codex/gpt-master (high)",
  projectModel: "codex/gpt-project (high)",
  specialistModel: "codex/gpt-specialist (high)",
  planModel: "codex/gpt-plan",
  harnessesAndModels: "HARNESSES AND MODELS\n- Codex (codex): gpt-master, gpt-project",
};

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "society-prompts-"));
  try {
    return fn(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

function societyErrorCode(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof SocietyError ? error.code : null;
  }
}

async function asyncErrorCode(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (error) {
    return error instanceof SocietyError ? error.code : null;
  }
}

function agentFixture(overrides: Partial<SocietyAgent> = {}): SocietyAgent {
  const now = "2026-12-01T00:00:00.000Z";
  return {
    id: "agt_master",
    t3_thread_id: "thr_master",
    address: "master",
    kind: "master",
    parent_id: null,
    t3_project_id: null,
    brief: "",
    notify_owner: false,
    plan_todo_id: null,
    title: "Master",
    activity: "idle",
    settled: false,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function projectFixture(overrides: Partial<SocietyProject> = {}): SocietyProject {
  const now = "2026-12-01T00:00:00.000Z";
  return {
    t3_project_id: "proj-1",
    slug: "alpha",
    name: "Alpha",
    root_path: "/tmp/alpha",
    project_agent_id: "agt_project",
    merge_by: "project-agent",
    project_prompt: null,
    auto_agent: true,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

async function setupTodoEnv() {
  const store = openMemoryStore();
  const events = new SocietyEventBus();
  const bridge = new FakeT3Bridge();
  bridge.addProject(ALPHA_PROJECT);
  const models = new RoleModelsManager(store, bridge, events);
  const registry = new SocietyRegistry(store, bridge, events, models);
  const notifications = new NotificationManager(store, events, registry);
  const mailbox = new SocietyMailbox(store, bridge, events, registry, notifications);
  const todos = new TodoManager(store, bridge, events, registry, mailbox, models);
  return { store, events, bridge, models, registry, notifications, mailbox, todos };
}

describe("PromptStore", () => {
  it("lists the five built-in prompts with metadata and reads their text", () => {
    const store = openMemoryStore();
    try {
      const prompts = new PromptStore(store, new SocietyEventBus(), { dataDir: "" });
      expect(prompts.promptsDir).toBe("");
      expect(prompts.names()).toEqual(["primer", "master", "project", "specialist", "plan"]);

      const list = prompts.list();
      expect(list).toHaveLength(5);
      expect(list.map((info) => info.name)).toEqual([
        "primer",
        "master",
        "project",
        "specialist",
        "plan",
      ]);

      const primer = prompts.get("primer");
      expect(primer.title).toBe("Primer");
      expect(primer.scope).toBe("all");
      expect(primer.changed).toBe(false);
      expect(primer.last_change).toBeNull();
      expect(primer.text).toBe(primer.builtin);
      expect(primer.builtin).toContain("BASE-LAYER");

      expect(prompts.builtin("master")).toContain("MASTER AGENT");
      expect(prompts.text("specialist")).toBe(prompts.builtin("specialist"));
      expect(societyErrorCode(() => prompts.get("missing"))).toBe("not_found");
      expect(societyErrorCode(() => prompts.builtin("missing"))).toBe("not_found");
      expect(societyErrorCode(() => prompts.text("missing"))).toBe("not_found");
      expect(societyErrorCode(() => prompts.history("missing"))).toBe("not_found");
    } finally {
      store.close();
    }
  });

  it("records edits with before/after fields, emits prompt.updated and fires onAgentPromptWrite", () => {
    const store = openMemoryStore();
    try {
      const events = new SocietyEventBus();
      const emitted: string[] = [];
      events.subscribe((event) => emitted.push(event.type));
      const writes: Array<{ agentId: string; change: PromptChange }> = [];
      const prompts = new PromptStore(store, events, {
        dataDir: "",
        onAgentPromptWrite: (agentId, change) => writes.push({ agentId, change }),
      });

      const builtin = prompts.builtin("master");
      const first = must(
        prompts.set("master", "new master text", "master", "shorter", "agt_master"),
      );
      expect(first.action).toBe("set");
      expect(first.before).toBe(builtin);
      expect(first.after).toBe("new master text");
      expect(first.before_builtin).toBe(true);
      expect(first.after_builtin).toBe(false);
      expect(first.by).toBe("master");
      expect(first.note).toBe("shorter");
      expect(first.id.startsWith("pch_")).toBe(true);
      expect(prompts.text("master")).toBe("new master text");
      expect(prompts.get("master").changed).toBe(true);
      expect(prompts.get("master").last_change?.id).toBe(first.id);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.agentId).toBe("agt_master");
      expect(emitted).toContain("prompt.updated");

      // Setting the same text again is a no-op.
      expect(prompts.set("master", "new master text", "human", "same")).toBeNull();
      expect(writes).toHaveLength(1);

      // A second edit records a new change; history is newest first with full texts.
      const second = must(prompts.set("master", "second text", "human", "v2"));
      expect(second.before).toBe("new master text");
      expect(second.after).toBe("second text");
      expect(second.before_builtin).toBe(false);
      const history = prompts.history("master");
      expect(history.map((change) => change.id)).toEqual([second.id, first.id]);
      expect(history[0]?.before).toBe("new master text");
      expect(history[0]?.after).toBe("second text");
      expect(writes).toHaveLength(1);

      // Reset to the built-in removes the override; resetting again is a no-op.
      const reset = must(prompts.set("master", null, "human", "reset", "agt_master"));
      expect(reset.action).toBe("reset");
      expect(reset.after).toBe(builtin);
      expect(reset.after_builtin).toBe(true);
      expect(prompts.text("master")).toBe(builtin);
      expect(prompts.get("master").changed).toBe(false);
      expect(prompts.set("master", null, "human", "noop")).toBeNull();
      expect(writes).toHaveLength(2);

      // Text equal to the built-in also resets, so the prompt follows future built-ins.
      must(prompts.set("master", "custom again", "human", "custom"));
      const toBuiltin = must(prompts.set("master", builtin, "human", "builtin again"));
      expect(toBuiltin.action).toBe("reset");
      expect(prompts.get("master").changed).toBe(false);
    } finally {
      store.close();
    }
  });

  it("restores an earlier change's after text and records action restore", () => {
    const store = openMemoryStore();
    try {
      const events = new SocietyEventBus();
      const writes: string[] = [];
      const prompts = new PromptStore(store, events, {
        dataDir: "",
        onAgentPromptWrite: (agentId) => writes.push(agentId),
      });

      const first = must(prompts.set("plan", "plan v1", "human", "v1"));
      must(prompts.set("plan", "plan v2", "human", "v2"));
      const restored = must(prompts.restore("plan", first.id, "human", "agt_master"));
      expect(restored.action).toBe("restore");
      expect(restored.after).toBe("plan v1");
      expect(restored.before).toBe("plan v2");
      expect(prompts.text("plan")).toBe("plan v1");
      expect(writes).toEqual(["agt_master"]);

      // Restoring a change that produced the built-in resets to built-in.
      const reset = must(prompts.set("plan", null, "human", "reset"));
      must(prompts.set("plan", "plan v3", "human", "v3"));
      const back = must(prompts.restore("plan", reset.id, "human"));
      expect(back.action).toBe("restore");
      expect(back.after_builtin).toBe(true);
      expect(prompts.text("plan")).toBe(prompts.builtin("plan"));

      // Restoring the same state again is a no-op, and unknown changes are not found.
      expect(prompts.restore("plan", reset.id, "human")).toBeNull();
      expect(societyErrorCode(() => prompts.restore("plan", "pch_missing", "human"))).toBe(
        "not_found",
      );
    } finally {
      store.close();
    }
  });

  it("detects hand edits on disk, writes overrides atomically and removes them on reset", () => {
    withTempDir((dir) => {
      const store = openMemoryStore();
      try {
        const prompts = new PromptStore(store, new SocietyEventBus(), { dataDir: dir });
        expect(prompts.promptsDir).toBe(NodePath.join(dir, "prompts"));

        // The first read establishes the baseline with no recorded change.
        expect(prompts.text("primer")).toBe(prompts.builtin("primer"));
        expect(prompts.history("primer")).toHaveLength(0);

        // A hand edit outside the society is noticed on the next read.
        NodeFS.mkdirSync(prompts.promptsDir, { recursive: true });
        const path = NodePath.join(prompts.promptsDir, "primer.md");
        NodeFS.writeFileSync(path, "hand edited primer");
        expect(prompts.text("primer")).toBe("hand edited primer");
        const disk = prompts.history("primer");
        expect(disk).toHaveLength(1);
        expect(disk[0]?.action).toBe("disk");
        expect(disk[0]?.by).toBe("disk");
        expect(disk[0]?.before_builtin).toBe(true);
        expect(disk[0]?.after).toBe("hand edited primer");

        // Reading again without another edit records nothing new.
        expect(prompts.text("primer")).toBe("hand edited primer");
        expect(prompts.history("primer")).toHaveLength(1);

        // Removing the file by hand falls back to the built-in and is recorded too.
        NodeFS.rmSync(path, { force: true });
        expect(prompts.text("primer")).toBe(prompts.builtin("primer"));
        const afterDelete = prompts.history("primer");
        expect(afterDelete).toHaveLength(2);
        expect(afterDelete[0]?.action).toBe("disk");
        expect(afterDelete[0]?.after_builtin).toBe(true);

        // Setting an override writes the file; reset removes it.
        must(prompts.set("master", "changed master", "human", "test"));
        const overridePath = NodePath.join(prompts.promptsDir, "master.md");
        expect(NodeFS.existsSync(overridePath)).toBe(true);
        expect(NodeFS.readFileSync(overridePath, "utf8")).toBe("changed master");
        must(prompts.set("master", null, "human", "reset"));
        expect(NodeFS.existsSync(overridePath)).toBe(false);
      } finally {
        store.close();
      }
    });
  });
});

describe("buildAgentInstructions", () => {
  it("fills model and address placeholders in the master, project and specialist prompts", () => {
    const store = openMemoryStore();
    try {
      const prompts = new PromptStore(store, new SocietyEventBus(), { dataDir: "" });

      const master = buildAgentInstructions(prompts, {
        agent: agentFixture(),
        parentAddress: null,
        project: null,
        cwd: "/tmp/master",
        branch: null,
        isWorktree: false,
        hasProjectAgent: true,
        promptVariables: PROMPT_VARIABLES,
      });
      expect(master).toContain("Your address is master.");
      expect(master).toContain("You run on codex/gpt-master (high)");
      expect(master).toContain("HARNESSES AND MODELS");
      expect(master).not.toContain("{address}");
      expect(master).not.toContain("{master model}");
      expect(master).not.toContain("{harnesses and models}");
      expect(master).toContain("AGENT FACTS");
      expect(master).toContain("- Address: master");
      expect(master).toContain("- Kind: master");
      expect(master).toContain("- Working folder: /tmp/master");

      const project = buildAgentInstructions(prompts, {
        agent: agentFixture({
          id: "agt_project",
          t3_thread_id: "thr_project",
          address: "alpha",
          kind: "project",
          t3_project_id: "proj-1",
          title: "Alpha",
        }),
        parentAddress: "master",
        project: projectFixture(),
        cwd: "/tmp/alpha",
        branch: null,
        isWorktree: false,
        hasProjectAgent: true,
        promptVariables: PROMPT_VARIABLES,
      });
      expect(project).toContain(
        "You are PROJECT AGENT - Alpha, the manager and primary entrypoint for /tmp/alpha.",
      );
      expect(project).toContain("You run on codex/gpt-project (high)");
      expect(project).toContain("Specialists default to codex/gpt-specialist (high).");
      expect(project).not.toContain("{project name}");
      expect(project).not.toContain("{repository path}");
      expect(project).not.toContain("{project model}");
      expect(project).not.toContain("{specialist model}");
      expect(project).toContain("- Project: Alpha (alpha)");
      expect(project).toContain(
        "- Merging: The default for ordinary PR review is merge_by: project-agent.",
      );

      const specialist = buildAgentInstructions(prompts, {
        agent: agentFixture({
          id: "agt_spec",
          t3_thread_id: "thr_spec",
          address: "alpha/tests",
          kind: "specialist",
          parent_id: "agt_project",
          t3_project_id: "proj-1",
          title: "Tests",
        }),
        parentAddress: "alpha",
        project: projectFixture(),
        cwd: "/tmp/alpha/.worktrees/tests",
        branch: "task/tests",
        isWorktree: true,
        hasProjectAgent: true,
        fromTodo: true,
        promptVariables: PROMPT_VARIABLES,
      });
      expect(specialist).toContain(
        "You are a SPECIALIST: an executing agent assigned one task by alpha in Alpha (/tmp/alpha).",
      );
      expect(specialist).toContain("You run on codex/gpt-specialist (high)");
      expect(specialist).not.toContain("{owner address}");
      expect(specialist).not.toContain("{specialist model}");
      expect(specialist).toContain("- Workspace: worktree");
      expect(specialist).toContain("- Branch: task/tests");
    } finally {
      store.close();
    }
  });

  it("removes the harnesses paragraph when no harness passage is available", () => {
    const store = openMemoryStore();
    try {
      const prompts = new PromptStore(store, new SocietyEventBus(), { dataDir: "" });
      const instructions = buildAgentInstructions(prompts, {
        agent: agentFixture(),
        parentAddress: null,
        project: null,
        cwd: "/tmp/master",
        branch: null,
        isWorktree: false,
        hasProjectAgent: true,
        promptVariables: { ...PROMPT_VARIABLES, harnessesAndModels: "" },
      });
      expect(instructions).not.toContain("{harnesses and models}");
      expect(instructions).not.toContain("HARNESSES AND MODELS");
    } finally {
      store.close();
    }
  });

  it("builds plan chat instructions from the plan prompt and plan to-do facts", () => {
    const store = openMemoryStore();
    try {
      const prompts = new PromptStore(store, new SocietyEventBus(), { dataDir: "" });
      const planAgent = agentFixture({
        id: "agt_plan",
        t3_thread_id: "thr_plan",
        address: "alpha/plan-tdo1",
        kind: "specialist",
        parent_id: null,
        t3_project_id: "proj-1",
        plan_todo_id: "tdo_1",
        title: "Plan: Add tests",
      });

      const plan = buildAgentInstructions(prompts, {
        agent: planAgent,
        parentAddress: null,
        project: projectFixture(),
        cwd: "/tmp/alpha",
        branch: null,
        isWorktree: false,
        hasProjectAgent: true,
        planTodo: {
          id: "tdo_1",
          state: "open",
          text: "Add tests\n\nCover the board.",
          project: "alpha",
          projectAgent: "alpha",
        },
        promptVariables: PROMPT_VARIABLES,
      });
      expect(plan).toContain("You are a PLAN CHAT");
      expect(plan).toContain("You run on codex/gpt-plan");
      expect(plan).not.toContain("{plan model}");
      expect(plan).not.toContain("{owner address}");
      expect(plan).toContain("You talk with the user (human)");
      expect(plan).toContain("- Plan chat for the to-do: tdo_1 (state: open; project: alpha)");
      expect(plan).toContain("- Project agent: alpha");
      expect(plan).toContain('<todo id="tdo_1">');
      expect(plan).toContain("Cover the board.");
      expect(plan).toContain("- You talk with: the user (human)");

      // plan_todo_id alone also selects the plan prompt.
      const planWithoutFacts = buildAgentInstructions(prompts, {
        agent: planAgent,
        parentAddress: null,
        project: projectFixture(),
        cwd: "/tmp/alpha",
        branch: null,
        isWorktree: false,
        hasProjectAgent: true,
        promptVariables: PROMPT_VARIABLES,
      });
      expect(planWithoutFacts).toContain("You are a PLAN CHAT");
      expect(planWithoutFacts).toContain("- Plan chat for the to-do: tdo_1");
    } finally {
      store.close();
    }
  });

  it("injects the memory tree for master and project agents only", () => {
    const store = openMemoryStore();
    try {
      const prompts = new PromptStore(store, new SocietyEventBus(), { dataDir: "" });
      const masterCtx: BuildInstructionsContext = {
        agent: agentFixture(),
        parentAddress: null,
        project: null,
        cwd: "/tmp/master",
        branch: null,
        isWorktree: false,
        hasProjectAgent: true,
        promptVariables: PROMPT_VARIABLES,
      };
      const projectCtx: BuildInstructionsContext = {
        agent: agentFixture({
          id: "agt_project",
          t3_thread_id: "thr_project",
          address: "alpha",
          kind: "project",
          t3_project_id: "proj-1",
          title: "Alpha",
        }),
        parentAddress: "master",
        project: projectFixture(),
        cwd: "/tmp/alpha",
        branch: null,
        isWorktree: false,
        hasProjectAgent: true,
        promptVariables: PROMPT_VARIABLES,
      };
      const specialistCtx: BuildInstructionsContext = {
        agent: agentFixture({
          id: "agt_spec",
          t3_thread_id: "thr_spec",
          address: "alpha/tests",
          kind: "specialist",
          parent_id: "agt_project",
          t3_project_id: "proj-1",
          title: "Tests",
        }),
        parentAddress: "alpha",
        project: projectFixture(),
        cwd: "/tmp/alpha",
        branch: null,
        isWorktree: false,
        hasProjectAgent: true,
        promptVariables: PROMPT_VARIABLES,
      };

      const master = buildAgentInstructions(prompts, {
        ...masterCtx,
        memoryView: "[m:1 | Dec 1] consolidated milestone",
      });
      expect(master).toContain("MEMORY TREE");
      expect(master).toContain("[m:1 | Dec 1] consolidated milestone");
      expect(master).toContain("memory_zoom(node_id)");
      expect(master).toContain("memory_search(query)");

      const project = buildAgentInstructions(prompts, {
        ...projectCtx,
        memoryView: "[m:2 | Dec 2] project note",
      });
      expect(project).toContain("MEMORY TREE");
      expect(project).toContain("[m:2 | Dec 2] project note");

      const specialist = buildAgentInstructions(prompts, {
        ...specialistCtx,
        memoryView: "[m:3 | Dec 3] hidden from specialists",
      });
      expect(specialist).not.toContain("MEMORY TREE");
      expect(specialist).not.toContain("[m:3 | Dec 3] hidden from specialists");

      const empty = buildAgentInstructions(prompts, { ...masterCtx, memoryView: "   " });
      expect(empty).not.toContain("MEMORY TREE");
    } finally {
      store.close();
    }
  });

  it("uses a project's own prompt file when it exists and falls back when it does not", () => {
    withTempDir((dir) => {
      const store = openMemoryStore();
      try {
        const prompts = new PromptStore(store, new SocietyEventBus(), { dataDir: "" });
        const projectCtx: BuildInstructionsContext = {
          agent: agentFixture({
            id: "agt_project",
            t3_thread_id: "thr_project",
            address: "alpha",
            kind: "project",
            t3_project_id: "proj-1",
            title: "Alpha",
          }),
          parentAddress: "master",
          project: projectFixture(),
          cwd: "/tmp/alpha",
          branch: null,
          isWorktree: false,
          hasProjectAgent: true,
          promptVariables: PROMPT_VARIABLES,
        };
        const customPath = NodePath.join(dir, "custom-project.md");
        NodeFS.writeFileSync(
          customPath,
          "CUSTOM PROJECT PROMPT for {project name} at {repository path}",
        );
        const custom = buildAgentInstructions(prompts, {
          ...projectCtx,
          project: projectFixture({ project_prompt: customPath }),
        });
        expect(custom).toContain("CUSTOM PROJECT PROMPT for Alpha at /tmp/alpha");
        expect(custom).not.toContain("You are PROJECT AGENT");

        const fallback = buildAgentInstructions(prompts, {
          ...projectCtx,
          project: projectFixture({ project_prompt: NodePath.join(dir, "missing.md") }),
        });
        expect(fallback).toContain("You are PROJECT AGENT");
      } finally {
        store.close();
      }
    });
  });
});

describe("TodoManager", () => {
  it("adds, lists, updates, removes and purges to-dos", async () => {
    const env = await setupTodoEnv();
    try {
      const { events, registry, todos } = env;
      await registry.ensureProject(ALPHA_PROJECT);
      await registry.ensureMaster();

      const seen: Array<{ type: string; payload: unknown }> = [];
      events.subscribe((event) => seen.push({ type: event.type, payload: event.payload }));

      const assigned = todos.add(
        { title: "  Build the board  ", body: "Notes here", project: "alpha" },
        "human",
      );
      expect(assigned.title).toBe("Build the board");
      expect(assigned.t3_project_id).toBe("proj-1");
      expect(assigned.state).toBe("open");
      expect(assigned.no_project).toBe(false);
      expect(assigned.created_by).toBe("human");
      expect(assigned.id.startsWith("tdo_")).toBe(true);

      const unassigned = todos.add({ title: "Unassigned work" });
      expect(unassigned.t3_project_id).toBeNull();
      expect(unassigned.no_project).toBe(false);

      const noProject = todos.add({ title: "Personal errand", project: null });
      expect(noProject.t3_project_id).toBeNull();
      expect(noProject.no_project).toBe(true);

      expect(societyErrorCode(() => todos.add({ title: "   " }))).toBe("invalid_request");
      expect(societyErrorCode(() => todos.add({ title: "Unknown", project: "nope" }))).toBe(
        "not_found",
      );

      const lastEvent = must(seen[seen.length - 1]);
      expect(lastEvent.type).toBe("todo.updated");
      expect((lastEvent.payload as { done_total?: number }).done_total).toBe(0);

      expect(todos.list().map((todo) => todo.id)).toEqual(
        expect.arrayContaining([assigned.id, unassigned.id, noProject.id]),
      );
      expect(todos.list({ project: "alpha" }).map((todo) => todo.id)).toEqual([assigned.id]);
      expect(
        todos
          .list({ unassigned: true })
          .map((todo) => todo.id)
          .sort(),
      ).toEqual([unassigned.id, noProject.id].sort());
      expect(todos.list({ limit: 1 })).toHaveLength(1);

      const renamed = todos.update(
        assigned.id,
        { title: "Ship the board", body: "More notes", touch: true },
        "human",
      );
      expect(renamed.title).toBe("Ship the board");
      expect(renamed.body).toBe("More notes");

      // ask_master is refused while the to-do is in a project.
      expect(societyErrorCode(() => todos.update(assigned.id, { ask_master: true }))).toBe(
        "invalid_request",
      );

      const moved = todos.update(unassigned.id, { project: "alpha" });
      expect(moved.t3_project_id).toBe("proj-1");
      expect(moved.no_project).toBe(false);
      const undoneAssign = todos.update(unassigned.id, { undo_assign: true });
      expect(undoneAssign.t3_project_id).toBeNull();
      expect(undoneAssign.no_project).toBe(false);
      expect(
        societyErrorCode(() =>
          todos.update(unassigned.id, { project: "alpha", undo_assign: true }),
        ),
      ).toBe("invalid_request");

      // Moving to null marks it as no project on purpose; ask_master clears that.
      const personal = todos.update(assigned.id, { project: null });
      expect(personal.t3_project_id).toBeNull();
      expect(personal.no_project).toBe(true);
      const asked = todos.update(personal.id, { ask_master: true });
      expect(asked.no_project).toBe(false);
      expect(asked.assign_asked_at).toBeNull();

      // Mark done with an outcome, then undo_done.
      const done = todos.update(assigned.id, { state: "done", outcome: "Landed" }, "human");
      expect(done.state).toBe("done");
      expect(done.done_by).toBe("human");
      expect(done.outcome).toBe("Landed");
      expect(done.done_at).not.toBeNull();
      expect(todos.doneTotal()).toBe(1);
      expect(todos.list().map((todo) => todo.id)).not.toContain(assigned.id);
      expect(todos.list({ state: "done" }).map((todo) => todo.id)).toEqual([assigned.id]);
      expect(todos.list({ state: "all" }).map((todo) => todo.id)).toContain(assigned.id);

      const undoneDone = todos.update(assigned.id, { undo_done: true });
      expect(undoneDone.state).toBe("open");
      expect(undoneDone.done_at).toBeNull();
      expect(undoneDone.outcome).toBeNull();
      expect(todos.doneTotal()).toBe(0);
      expect(societyErrorCode(() => todos.update(assigned.id, { undo_done: true }))).toBe(
        "invalid_request",
      );

      // Linking an agent makes it active; unlinking puts it back to open.
      const linked = todos.update(assigned.id, { agent: "alpha" });
      expect(linked.state).toBe("active");
      expect(linked.agent_id).toBe(must(registry.findProjectAgent("proj-1")).id);
      expect(linked.started_at).not.toBeNull();
      // An explicit state filter is exact; omitting it includes open and active.
      expect(todos.list({ state: "active" }).map((todo) => todo.id)).toEqual([assigned.id]);
      expect(todos.list({ state: "open" }).map((todo) => todo.id)).not.toContain(assigned.id);
      expect(todos.list().map((todo) => todo.id)).toContain(assigned.id);
      const unlinked = todos.update(assigned.id, { agent: null });
      expect(unlinked.state).toBe("open");
      expect(unlinked.agent_id).toBeNull();
      expect(unlinked.started_at).toBeNull();

      // Reopening a done to-do resets it to open with nobody on it.
      todos.update(assigned.id, { agent: "alpha" });
      todos.update(assigned.id, { state: "done" });
      const reopened = todos.update(assigned.id, { state: "open" });
      expect(reopened.state).toBe("open");
      expect(reopened.agent_id).toBeNull();
      expect(reopened.done_at).toBeNull();

      // remove is a soft delete; purgeDeleted removes rows older than seven days.
      const removed = todos.remove(unassigned.id, "human");
      expect(removed.removed).toBe(unassigned.id);
      expect(removed.done_total).toBe(0);
      expect(todos.get(unassigned.id)).toBeNull();
      const deleted = must(todos.get(unassigned.id, true));
      expect(deleted.deleted_at).not.toBeNull();
      expect(societyErrorCode(() => todos.require(unassigned.id))).toBe("not_found");

      const deletedAtMs = Date.parse(must(deleted.deleted_at));
      expect(todos.purgeDeleted(deletedAtMs + PURGE_AFTER_MS - 1)).toBe(0);
      expect(todos.purgeDeleted(deletedAtMs + PURGE_AFTER_MS + 1)).toBe(1);
      expect(todos.get(unassigned.id, true)).toBeNull();
    } finally {
      env.store.close();
    }
  });

  it("starts a to-do via its owner, the master fallback, a linked agent and directly", async () => {
    const env = await setupTodoEnv();
    try {
      const { bridge, registry, todos } = env;
      await registry.ensureProject(ALPHA_PROJECT);
      const master = await registry.ensureMaster();
      const projectAgent = must(registry.findProjectAgent("proj-1"));

      // Owner start in a project hands to the project agent.
      const inProject = todos.add({ title: "Project task", project: "alpha" });
      const ownerStart = await todos.start(inProject.id, undefined, "human");
      expect(ownerStart.todo.state).toBe("active");
      expect(ownerStart.todo.handed_to).toBe(projectAgent.id);
      expect(ownerStart.agent).toBeUndefined();
      expect(ownerStart.message?.from).toBe("system");
      expect(ownerStart.message?.to).toBe(projectAgent.address);
      expect(ownerStart.message?.body).toContain(inProject.id);
      expect(ownerStart.message?.body).toContain("Project task");
      expect(bridge.sentTurns.some((turn) => turn.threadId === projectAgent.t3_thread_id)).toBe(
        true,
      );

      // A second start is refused with who has it.
      expect(await asyncErrorCode(() => todos.start(inProject.id))).toBe("conflict");

      // Unassigned to-dos fall back to the master.
      const unassigned = todos.add({ title: "Global task" });
      const masterStart = await todos.start(unassigned.id);
      expect(masterStart.todo.handed_to).toBe(master.id);
      expect(masterStart.message?.to).toBe("master");
      expect(masterStart.message?.body).toContain("no project yet");

      // Starting with an explicit agent links it and sends nothing.
      const selfStart = todos.add({ title: "Self started", project: "alpha" });
      const turnsBefore = bridge.sentTurns.length;
      const linked = await todos.start(selfStart.id, { agent: "alpha" });
      expect(linked.todo.state).toBe("active");
      expect(linked.todo.agent_id).toBe(projectAgent.id);
      expect(linked.todo.handed_to).toBeNull();
      expect(linked.agent?.id).toBe(projectAgent.id);
      expect(linked.message).toBeUndefined();
      expect(bridge.sentTurns.length).toBe(turnsBefore);

      // Direct start spawns a specialist in a worktree and links it.
      const directTodo = todos.add({
        title: "Direct task",
        body: "Do the thing",
        project: "alpha",
      });
      const direct = await todos.start(directTodo.id, { via: "direct" });
      const spawned = must(direct.agent);
      expect(spawned.kind).toBe("specialist");
      expect(spawned.t3_project_id).toBe("proj-1");
      expect(spawned.brief).toContain("Do the thing");
      expect(direct.todo.agent_id).toBe(spawned.id);
      expect(direct.todo.state).toBe("active");
      expect(direct.todo.handed_to).toBeNull();
      const thread = bridge.threads.get(spawned.t3_thread_id);
      expect(thread?.worktreePath).not.toBeNull();
      expect(
        (bridge.transcripts.get(spawned.t3_thread_id) ?? []).some((entry) =>
          entry.text.includes("Do the thing"),
        ),
      ).toBe(true);

      // A done to-do cannot be started.
      todos.update(directTodo.id, { state: "done" });
      expect(await asyncErrorCode(() => todos.start(directTodo.id))).toBe("conflict");
    } finally {
      env.store.close();
    }
  });

  it("creates one plan chat per to-do and reuses it", async () => {
    const env = await setupTodoEnv();
    try {
      const { bridge, registry, todos } = env;
      await registry.ensureProject(ALPHA_PROJECT);
      await registry.ensureMaster();
      const todo = todos.add({
        title: "Design the plan",
        body: "Think it through",
        project: "alpha",
      });

      const first = await todos.ensurePlanChat(todo.id);
      expect(first.created).toBe(true);
      expect(first.agent.kind).toBe("specialist");
      expect(first.agent.plan_todo_id).toBe(todo.id);
      expect(first.agent.title).toBe("Plan: Design the plan");
      expect(first.todo.plan_agent_id).toBe(first.agent.id);
      expect(first.agent.address.startsWith("alpha/plan-")).toBe(true);
      expect(bridge.threads.get(first.agent.t3_thread_id)?.worktreePath).toBeNull();
      expect(bridge.sentTurns.some((turn) => turn.threadId === first.agent.t3_thread_id)).toBe(
        false,
      );

      // Calling again reuses the same agent.
      const second = await todos.ensurePlanChat(todo.id);
      expect(second.created).toBe(false);
      expect(second.agent.id).toBe(first.agent.id);
      expect(second.todo.plan_agent_id).toBe(first.agent.id);

      // An explicit model is used for the plan chat thread.
      const other = todos.add({ title: "Another plan", project: "alpha" });
      const model = { providerInstanceId: "codex", model: "gpt-plan" };
      const custom = await todos.ensurePlanChat(other.id, model);
      expect(custom.created).toBe(true);
      expect(bridge.threads.get(custom.agent.t3_thread_id)?.modelSelection).toEqual(model);

      // Starting the to-do mentions its plan chat address.
      const started = await todos.start(todo.id);
      expect(started.message?.body).toContain(first.agent.address);

      // A done to-do cannot get a plan chat.
      todos.update(other.id, { state: "done" });
      expect(await asyncErrorCode(() => todos.ensurePlanChat(other.id))).toBe("conflict");
    } finally {
      env.store.close();
    }
  });

  it("tracks spawned agents on existing to-dos, auto-tracks them or skips with false", async () => {
    const env = await setupTodoEnv();
    try {
      const { registry, todos } = env;
      await registry.ensureProject(ALPHA_PROJECT);
      await registry.ensureMaster();
      const projectAgent = must(registry.findProjectAgent("proj-1"));

      const existing = todos.add({ title: "Existing work", project: "alpha" });
      const linkedAgent = await registry.spawn(projectAgent.id, {
        project: "proj-1",
        title: "Linked specialist",
        brief: "Do linked work",
        workspace: "worktree",
      });
      const linked = todos.trackSpawnedAgent(linkedAgent, "Do linked work", existing.id);
      expect(linked?.id).toBe(existing.id);
      expect(linked?.state).toBe("active");
      expect(linked?.agent_id).toBe(linkedAgent.id);
      expect(linked?.handed_to).toBeNull();

      // todo: false creates nothing.
      const helper = await registry.spawn(projectAgent.id, {
        project: "proj-1",
        title: "Helper",
        brief: "Just a helper",
        workspace: "root",
      });
      const countBefore = todos.list({ state: "all" }).length;
      expect(todos.trackSpawnedAgent(helper, "Just a helper", false)).toBeNull();
      expect(todos.list({ state: "all" }).length).toBe(countBefore);

      // No todo option auto-creates a tracked to-do with the brief capped at 400 chars.
      const worker = await registry.spawn(projectAgent.id, {
        project: "proj-1",
        title: "Auto tracked",
        brief: "x".repeat(500),
        workspace: "root",
      });
      const tracked = todos.trackSpawnedAgent(worker, "y".repeat(500));
      expect(tracked?.tracked).toBe(true);
      expect(tracked?.state).toBe("active");
      expect(tracked?.agent_id).toBe(worker.id);
      expect(tracked?.title).toBe("Auto tracked");
      expect(tracked?.body).toHaveLength(400);
      expect(tracked?.no_project).toBe(false);
      expect(tracked?.created_by).toBe("alpha");
    } finally {
      env.store.close();
    }
  });

  it("marks a to-do done and settles its specialist when a pull request merges", async () => {
    const env = await setupTodoEnv();
    try {
      const { bridge, registry, todos } = env;
      await registry.ensureProject(ALPHA_PROJECT);
      await registry.ensureMaster();
      const projectAgent = must(registry.findProjectAgent("proj-1"));
      const worker = await registry.spawn(projectAgent.id, {
        project: "proj-1",
        title: "Worker",
        brief: "Build it",
        workspace: "worktree",
      });
      const todo = todos.add({ title: "Build it", project: "alpha" });
      todos.trackSpawnedAgent(worker, "Build it", todo.id);

      const prUrl = "https://github.com/example/alpha/pull/7";
      const merged = must(await todos.onPrMerged(worker.t3_thread_id, prUrl));
      expect(merged.id).toBe(todo.id);
      expect(merged.state).toBe("done");
      expect(merged.done_by).toBe("merge");
      expect(merged.pr_url).toBe(prUrl);
      expect(merged.outcome).toBe("Pull request merged");
      expect(merged.done_at).not.toBeNull();
      expect(todos.doneTotal()).toBe(1);
      expect(must(registry.getAgent(worker.id)).settled).toBe(true);
      expect(bridge.settledChanges).toEqual([{ threadId: worker.t3_thread_id, settled: true }]);

      const view = todos.view(merged);
      expect(view.phase).toBe("done");
      expect(view.pr_url).toBe(prUrl);
      expect(view.pr_state).toBe("merged");

      // An unknown thread has no to-do to finish.
      expect(await todos.onPrMerged("thr_missing", prUrl)).toBeNull();
    } finally {
      env.store.close();
    }
  });

  it("sweeps unassigned to-dos to the master once", async () => {
    const env = await setupTodoEnv();
    try {
      const { bridge, registry, todos } = env;
      await registry.ensureProject(ALPHA_PROJECT);
      const unassigned = todos.add({ title: "Unassigned A" });
      todos.add({ title: "Unassigned B" });
      todos.add({ title: "On purpose", project: null });
      todos.add({ title: "In project", project: "alpha" });

      // Without a master nothing is reported.
      expect(await todos.sweepUnassignedToMaster()).toBe(0);

      const master = await registry.ensureMaster();
      expect(await todos.sweepUnassignedToMaster()).toBe(2);
      const turns = bridge.sentTurns.filter((turn) => turn.threadId === master.t3_thread_id);
      expect(turns).toHaveLength(1);
      expect(turns[0]?.text).toContain("Unassigned A");
      expect(turns[0]?.text).toContain("Unassigned B");
      expect(turns[0]?.text).not.toContain("On purpose");
      expect(turns[0]?.text).not.toContain("In project");
      expect(must(todos.get(unassigned.id)).assign_asked_at).not.toBeNull();

      // A second sweep finds nothing new.
      expect(await todos.sweepUnassignedToMaster()).toBe(0);
    } finally {
      env.store.close();
    }
  });

  it("derives phases from live state and serves a bounded per-thread feed", async () => {
    const env = await setupTodoEnv();
    try {
      const { registry, todos } = env;
      await registry.ensureProject(ALPHA_PROJECT);
      await registry.ensureMaster();
      const projectAgent = must(registry.findProjectAgent("proj-1"));

      const openTodo = todos.add({ title: "Open", project: "alpha" });
      expect(todos.view(openTodo).phase).toBe("open");
      expect(todos.view(openTodo).project).toBe("alpha");
      expect(todos.view(openTodo).agent).toBeNull();

      const handed = todos.add({ title: "Handed", project: "alpha" });
      const started = await todos.start(handed.id);
      expect(todos.view(started.todo).phase).toBe("handed");

      const linked = todos.add({ title: "Linked", project: "alpha" });
      const linkedTodo = todos.update(linked.id, { agent: projectAgent.id });
      expect(
        todos.view(linkedTodo, {
          lastTurnStatuses: { [projectAgent.t3_thread_id]: "completed" },
        }).phase,
      ).toBe("idle");

      const reviewView = todos.view(linkedTodo, {
        prStates: {
          [projectAgent.t3_thread_id]: { url: "https://example.test/pr/1", state: "open" },
        },
      });
      expect(reviewView.phase).toBe("review");
      expect(reviewView.pr_url).toBe("https://example.test/pr/1");
      expect(reviewView.pr_state).toBe("open");

      const liveCtx: TodoLiveContext = {
        pendingRequestThreadIds: new Set([projectAgent.t3_thread_id]),
      };
      expect(todos.view(linkedTodo, liveCtx).phase).toBe("needs");

      // Feed entries are buffered per thread and sliced to the latest `limit`.
      const feedTodo = todos.add({ title: "With feed", project: "alpha" });
      const worker = await registry.spawn(projectAgent.id, {
        project: "proj-1",
        title: "Feed worker",
        brief: "Talk",
        workspace: "root",
      });
      todos.trackSpawnedAgent(worker, "Talk", feedTodo.id);
      todos.recordFeedEntry(worker.t3_thread_id, {
        ts: "2026-12-01T00:00:01.000Z",
        kind: "said",
        text: "First line",
      });
      todos.recordFeedEntry(worker.t3_thread_id, {
        ts: "2026-12-01T00:00:02.000Z",
        kind: "thought",
        text: "Second line",
      });
      todos.recordFeedEntry(worker.t3_thread_id, {
        ts: "2026-12-01T00:00:03.000Z",
        kind: "error",
        text: "Third line",
      });

      const feed = todos.feed([feedTodo.id]);
      expect(feed[feedTodo.id]?.map((entry) => entry.text)).toEqual([
        "First line",
        "Second line",
        "Third line",
      ]);
      expect(feed[feedTodo.id]?.map((entry) => entry.seq)).toEqual([1, 2, 3]);

      expect(todos.feed([feedTodo.id], 2)[feedTodo.id]?.map((entry) => entry.text)).toEqual([
        "Second line",
        "Third line",
      ]);

      // A to-do with no agent gets an empty feed; unknown ids are left out.
      expect(todos.feed([openTodo.id])[openTodo.id]).toEqual([]);
      expect(todos.feed(["tdo_missing"])).toEqual({});

      // The buffer is bounded per thread.
      for (let i = 0; i < 60; i++) {
        todos.recordFeedEntry(worker.t3_thread_id, {
          ts: "2026-12-01T00:01:00.000Z",
          kind: "said",
          text: `Line ${i}`,
        });
      }
      const bounded = todos.feed([feedTodo.id], 100)[feedTodo.id] ?? [];
      expect(bounded).toHaveLength(MAX_FEED_BUFFER_PER_THREAD);
      expect(bounded[0]?.text).toBe("Line 10");
      expect(bounded[bounded.length - 1]?.text).toBe("Line 59");
    } finally {
      env.store.close();
    }
  });
});
