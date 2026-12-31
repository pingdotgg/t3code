import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import type { BridgeProject } from "../src/bridge.ts";
import { FakeT3Bridge } from "../src/bridge.ts";
import { SocietyError } from "../src/core/errors.ts";
import { SocietyEventBus } from "../src/core/events.ts";
import { RoleModelsManager } from "../src/core/models.ts";
import { NotificationManager } from "../src/core/notifications.ts";
import { SocietyRegistry } from "../src/core/registry.ts";
import type { SocietyStore } from "../src/core/store.ts";
import { openMemoryStore } from "../src/core/store.ts";
import type {
  BridgeProviderModels,
  NotificationKind,
  NotifyHumanKind,
  RoleModelSelection,
  SocietyAgent,
  SocietyProject,
} from "../src/protocol/index.ts";

const T0 = "2026-01-01T00:00:00.000Z";

const MODEL: RoleModelSelection = { providerInstanceId: "codex", model: "gpt-5-codex" };
const OVERRIDE: RoleModelSelection = {
  providerInstanceId: "claude",
  model: "claude-sonnet",
  options: { effort: "high" },
};

const PROVIDERS: BridgeProviderModels[] = [
  {
    providerInstanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    available: true,
    models: [{ slug: "gpt-5-codex", label: "GPT-5 Codex" }, { slug: "gpt-5-mini" }],
  },
  {
    providerInstanceId: "claude",
    driver: "claude",
    displayName: "Claude",
    available: false,
    models: [],
  },
];

interface Harness {
  store: SocietyStore;
  bridge: FakeT3Bridge;
  events: SocietyEventBus;
  models: RoleModelsManager;
  registry: SocietyRegistry;
  notifications: NotificationManager;
}

function setup(
  options: {
    defaultModel?: RoleModelSelection | null;
    availableModels?: BridgeProviderModels[];
  } = {},
): Harness {
  const store = openMemoryStore();
  const bridge = new FakeT3Bridge({
    defaultModel: options.defaultModel === undefined ? MODEL : options.defaultModel,
    availableModels: options.availableModels ?? [],
    now: () => T0,
  });
  const events = new SocietyEventBus();
  const models = new RoleModelsManager(store, bridge, events);
  const registry = new SocietyRegistry(store, bridge, events, models);
  const notifications = new NotificationManager(store, events, registry);
  return { store, bridge, events, models, registry, notifications };
}

interface SeenEvent {
  type: string;
  payload: unknown;
}

function recordEvents(events: SocietyEventBus): SeenEvent[] {
  const seen: SeenEvent[] = [];
  events.subscribe((event) => seen.push({ type: event.type, payload: event.payload }));
  return seen;
}

function alphaProject(): BridgeProject {
  return {
    id: "prj_alpha",
    title: "Alpha",
    workspaceRoot: "/tmp/alpha",
    isGit: true,
  };
}

async function withAlpha(
  h: Harness,
): Promise<{ master: SocietyAgent; project: SocietyProject; projectAgent: SocietyAgent }> {
  h.bridge.addProject(alphaProject());
  const master = await h.registry.ensureMaster();
  const { project, agent } = await h.registry.ensureProject(alphaProject());
  if (!agent) throw new Error("expected the project agent to be created");
  return { master, project, projectAgent: agent };
}

describe("RoleModelsManager", () => {
  it("returns an empty config and falls back to the bridge default model", async () => {
    const h = setup();
    try {
      expect(h.models.getConfig()).toEqual({});
      expect(await h.models.resolve("master")).toEqual(MODEL);
      expect(await h.models.resolve("specialist")).toEqual(MODEL);
    } finally {
      h.store.close();
    }
  });

  it("stores a per-role override, persists it and emits models.updated", async () => {
    const h = setup();
    try {
      const events = recordEvents(h.events);
      const config = h.models.updateConfig({ master: OVERRIDE });
      expect(config).toEqual({ master: OVERRIDE });
      expect(h.models.getConfig()).toEqual({ master: OVERRIDE });
      expect(await h.models.resolve("master")).toEqual(OVERRIDE);
      expect(await h.models.resolve("project")).toEqual(MODEL);
      expect(events.some((event) => event.type === "models.updated")).toBe(true);

      const reloaded = new RoleModelsManager(h.store, h.bridge, h.events);
      expect(reloaded.getConfig()).toEqual({ master: OVERRIDE });
    } finally {
      h.store.close();
    }
  });

  it("clears an override when the patch sets the role to null", async () => {
    const h = setup();
    try {
      h.models.updateConfig({ master: OVERRIDE, specialist: OVERRIDE });
      h.models.updateConfig({ master: null });
      expect(h.models.getConfig()).toEqual({ specialist: OVERRIDE });
      expect(await h.models.resolve("master")).toEqual(MODEL);
    } finally {
      h.store.close();
    }
  });

  it("formats prompt variables from the resolved models and available catalogue", async () => {
    const h = setup({ availableModels: PROVIDERS });
    try {
      h.models.updateConfig({ specialist: OVERRIDE });
      const vars = await h.models.formatPromptVariables();
      expect(vars.masterModel).toBe("codex/gpt-5-codex");
      expect(vars.projectModel).toBe("codex/gpt-5-codex");
      expect(vars.specialistModel).toBe("claude/claude-sonnet (high)");
      expect(vars.planModel).toBe("codex/gpt-5-codex");
      expect(vars.harnessesAndModels).toContain("HARNESSES AND MODELS");
      expect(vars.harnessesAndModels).toContain(
        "Codex (codex): gpt-5-codex (GPT-5 Codex), gpt-5-mini",
      );
      expect(vars.harnessesAndModels).toContain("Claude (claude): not available right now");
    } finally {
      h.store.close();
    }
  });

  it("reports Default when no model is selected and leaves the passage empty without providers", async () => {
    const h = setup({ defaultModel: null, availableModels: [] });
    try {
      const vars = await h.models.formatPromptVariables();
      expect(vars.masterModel).toBe("Default");
      expect(vars.projectModel).toBe("Default");
      expect(vars.specialistModel).toBe("Default");
      expect(vars.planModel).toBe("Default");
      expect(vars.harnessesAndModels).toBe("");
    } finally {
      h.store.close();
    }
  });
});

describe("SocietyRegistry master and projects", () => {
  it("bootstraps the master once even when called concurrently", async () => {
    const h = setup();
    try {
      const events = recordEvents(h.events);
      const [first, second] = await Promise.all([
        h.registry.ensureMaster(),
        h.registry.ensureMaster(),
      ]);
      expect(first.id).toBe(second.id);
      expect(first.address).toBe("master");
      expect(first.kind).toBe("master");
      expect(first.parent_id).toBeNull();
      expect(h.bridge.threads.size).toBe(1);
      expect(h.registry.findMaster()?.id).toBe(first.id);
      expect(events.filter((event) => event.type === "agent.created")).toHaveLength(1);
      expect(h.registry.ensureToken(first.id)).toBe(h.registry.ensureToken(first.id));
      expect(await h.registry.ensureMaster()).toEqual(first);
    } finally {
      h.store.close();
    }
  });

  it("registers a project and auto-creates its persistent project agent", async () => {
    const h = setup();
    try {
      const events = recordEvents(h.events);
      h.bridge.addProject(alphaProject());
      const master = await h.registry.ensureMaster();
      const { project, agent } = await h.registry.ensureProject(alphaProject());
      expect(project.slug).toBe("alpha");
      expect(project.name).toBe("Alpha");
      expect(project.root_path).toBe("/tmp/alpha");
      expect(project.merge_by).toBe("project-agent");
      expect(project.auto_agent).toBe(true);
      expect(agent?.kind).toBe("project");
      expect(agent?.address).toBe("alpha");
      expect(agent?.parent_id).toBe(master.id);
      expect(project.project_agent_id).toBe(agent?.id ?? null);
      const thread = h.bridge.threads.get(agent?.t3_thread_id ?? "");
      expect(thread?.projectId).toBe("prj_alpha");
      expect(thread?.worktreePath).toBeNull();
      expect(events.filter((event) => event.type === "agent.created")).toHaveLength(2);

      const again = await h.registry.ensureProject(alphaProject());
      expect(again.project).toEqual(project);
      expect(again.agent?.id).toBe(agent?.id);
      expect(h.registry.listAgents({ kind: "project" })).toHaveLength(1);
    } finally {
      h.store.close();
    }
  });

  it("suffixes project slugs when two projects share a title", async () => {
    const h = setup();
    try {
      const first = await h.registry.ensureProject({
        id: "prj_1",
        title: "Alpha",
        workspaceRoot: "/tmp/one",
      });
      const second = await h.registry.ensureProject({
        id: "prj_2",
        title: "Alpha",
        workspaceRoot: "/tmp/two",
      });
      expect(first.project.slug).toBe("alpha");
      expect(second.project.slug).toBe("alpha-2");
      expect(first.agent?.address).toBe("alpha");
      expect(second.agent?.address).toBe("alpha-2");
    } finally {
      h.store.close();
    }
  });

  it("falls back to a non-reserved slug for reserved titles", async () => {
    const h = setup();
    try {
      const { project } = await h.registry.ensureProject({
        id: "prj_master",
        title: "Master",
        workspaceRoot: "/tmp/master",
      });
      expect(project.slug).toBe("project");
    } finally {
      h.store.close();
    }
  });

  it("skips the project agent when auto_project_agents is off globally", async () => {
    const h = setup();
    try {
      h.store.setKv("auto_project_agents", "false");
      const { project, agent } = await h.registry.ensureProject(alphaProject());
      expect(agent).toBeNull();
      expect(project.project_agent_id).toBeNull();
      expect(h.bridge.threads.size).toBe(0);

      h.store.deleteKv("auto_project_agents");
      const retried = await h.registry.ensureProject(alphaProject());
      expect(retried.agent?.address).toBe("alpha");
      expect(retried.project.project_agent_id).toBe(retried.agent?.id ?? null);
    } finally {
      h.store.close();
    }
  });

  it("respects a project's own auto_agent setting", async () => {
    const h = setup();
    try {
      h.store.setKv("auto_project_agents", "false");
      await h.registry.ensureProject(alphaProject());
      h.registry.setProjectSettings("prj_alpha", { auto_agent: false });
      h.store.deleteKv("auto_project_agents");
      const { agent } = await h.registry.ensureProject(alphaProject());
      expect(agent).toBeNull();
    } finally {
      h.store.close();
    }
  });

  it("syncs every bridge project", async () => {
    const h = setup();
    try {
      h.bridge.addProject(alphaProject());
      h.bridge.addProject({ id: "prj_beta", title: "Beta", workspaceRoot: "/tmp/beta" });
      await h.registry.syncProjects();
      expect(h.registry.listProjects().map((project) => project.slug)).toEqual(["alpha", "beta"]);
      expect(h.registry.listAgents({ kind: "project" })).toHaveLength(2);
    } finally {
      h.store.close();
    }
  });

  it("looks projects up by id or slug and updates their settings", async () => {
    const h = setup();
    try {
      await h.registry.ensureProject(alphaProject());
      expect(h.registry.getProject("prj_alpha")?.slug).toBe("alpha");
      expect(h.registry.getProject("alpha")?.t3_project_id).toBe("prj_alpha");
      expect(h.registry.getProject("missing")).toBeNull();
      expect(() => h.registry.requireProject("missing")).toThrow(SocietyError);

      const updated = h.registry.setProjectSettings("prj_alpha", {
        merge_by: "human",
        project_prompt: "prompts/alpha.md",
        auto_agent: false,
      });
      expect(updated.merge_by).toBe("human");
      expect(updated.project_prompt).toBe("prompts/alpha.md");
      expect(updated.auto_agent).toBe(false);

      const cleared = h.registry.setProjectSettings("prj_alpha", { project_prompt: null });
      expect(cleared.project_prompt).toBeNull();
      expect(cleared.merge_by).toBe("human");
    } finally {
      h.store.close();
    }
  });

  it("removes a project and its project agent when the bridge reports deletion", async () => {
    const h = setup();
    try {
      const events = recordEvents(h.events);
      const { agent } = await h.registry.ensureProject(alphaProject());
      h.registry.onProjectDeleted("prj_alpha");
      expect(h.registry.getProject("prj_alpha")).toBeNull();
      expect(h.registry.getAgent(agent?.id ?? "")).toBeNull();
      expect(events.some((event) => event.type === "agent.removed")).toBe(true);
    } finally {
      h.store.close();
    }
  });
});

describe("SocietyRegistry spawn", () => {
  it("spawns a project specialist in a worktree with the brief as its first message", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const events = recordEvents(h.events);
      const agent = await h.registry.spawn(master.id, {
        project: "alpha",
        title: "Fix the bug",
        brief: "Fix the login bug",
        planTodoId: "tdo_1",
      });
      expect(agent.address).toBe("alpha/fix-the-bug");
      expect(agent.kind).toBe("specialist");
      expect(agent.parent_id).toBe(master.id);
      expect(agent.t3_project_id).toBe("prj_alpha");
      expect(agent.notify_owner).toBe(true);
      expect(agent.plan_todo_id).toBe("tdo_1");
      expect(agent.brief).toBe("Fix the login bug");

      const thread = h.bridge.threads.get(agent.t3_thread_id);
      expect(thread?.projectId).toBe("prj_alpha");
      expect(thread?.worktreePath).toBe(`/tmp/alpha/.worktrees/${agent.t3_thread_id}`);
      expect(thread?.modelSelection).toEqual(MODEL);
      const transcript = h.bridge.transcripts.get(agent.t3_thread_id) ?? [];
      expect(transcript).toHaveLength(1);
      expect(transcript[0]?.role).toBe("user");
      expect(transcript[0]?.text).toBe("Fix the login bug");
      expect(events.some((event) => event.type === "agent.created")).toBe(true);
    } finally {
      h.store.close();
    }
  });

  it("suffixes derived specialist addresses and honors explicit slugs", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const first = await h.registry.spawn(master.id, {
        project: "alpha",
        title: "Fix the bug",
        brief: "one",
      });
      const second = await h.registry.spawn(master.id, {
        project: "alpha",
        title: "Fix the bug",
        brief: "two",
      });
      expect(first.address).toBe("alpha/fix-the-bug");
      expect(second.address).toBe("alpha/fix-the-bug-2");

      const explicit = await h.registry.spawn(master.id, {
        project: "alpha",
        slug: "custom-name",
        brief: "three",
      });
      expect(explicit.address).toBe("alpha/custom-name");
      await expect(
        h.registry.spawn(master.id, { project: "alpha", slug: "custom-name", brief: "four" }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        h.registry.spawn(master.id, { project: "alpha", slug: "Bad Slug!", brief: "five" }),
      ).rejects.toMatchObject({ code: "invalid_request" });
    } finally {
      h.store.close();
    }
  });

  it("spawns in the project root when asked or when the project is not a git repo", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const root = await h.registry.spawn(master.id, {
        project: "alpha",
        title: "Root work",
        brief: "in root",
        workspace: "root",
      });
      expect(h.bridge.threads.get(root.t3_thread_id)?.worktreePath).toBeNull();

      h.bridge.addProject({
        id: "prj_plain",
        title: "Plain",
        workspaceRoot: "/tmp/plain",
        isGit: false,
      });
      await h.registry.ensureProject({
        id: "prj_plain",
        title: "Plain",
        workspaceRoot: "/tmp/plain",
        isGit: false,
      });
      const plain = await h.registry.spawn(master.id, {
        project: "plain",
        title: "Plain task",
        brief: "no git here",
      });
      expect(h.bridge.threads.get(plain.t3_thread_id)?.worktreePath).toBeNull();
      await expect(
        h.registry.spawn(master.id, {
          project: "plain",
          title: "Wants a worktree",
          brief: "should fail",
          workspace: "worktree",
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
    } finally {
      h.store.close();
    }
  });

  it("spawns project-less specialists under master and respects sendBrief and notify", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const agent = await h.registry.spawn(master.id, {
        title: "Research",
        brief: "Look into it",
        sendBrief: false,
        notify: false,
        model: OVERRIDE,
      });
      expect(agent.address).toBe("master/research");
      expect(agent.t3_project_id).toBeNull();
      expect(agent.notify_owner).toBe(false);
      const thread = h.bridge.threads.get(agent.t3_thread_id);
      expect(thread?.projectId).toBeNull();
      expect(thread?.worktreePath).toBeNull();
      expect(thread?.modelSelection).toEqual(OVERRIDE);
      expect(h.bridge.transcripts.get(agent.t3_thread_id)).toHaveLength(0);

      const human = await h.registry.spawn(null, {
        project: "alpha",
        title: "Human task",
        brief: "from the owner",
      });
      expect(human.parent_id).toBeNull();
      expect(human.notify_owner).toBe(false);
      expect(human.address).toBe("alpha/human-task");
    } finally {
      h.store.close();
    }
  });

  it("inherits the caller's project when spawn omits it and rejects an unknown project", async () => {
    const h = setup();
    try {
      const { master, projectAgent } = await withAlpha(h);
      const inherited = await h.registry.spawn(projectAgent.id, {
        title: "Nested task",
        brief: "within alpha",
      });
      expect(inherited.address).toBe("alpha/nested-task");
      expect(inherited.t3_project_id).toBe("prj_alpha");
      expect(inherited.parent_id).toBe(projectAgent.id);

      await expect(
        h.registry.spawn(master.id, { project: "missing", brief: "x" }),
      ).rejects.toMatchObject({ code: "not_found" });
    } finally {
      h.store.close();
    }
  });
});

describe("SocietyRegistry tokens and lifecycle", () => {
  it("mints hashed tokens, caches them and resolves active agents only", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const token = h.registry.ensureToken(master.id);
      expect(token.startsWith("blt_")).toBe(true);
      expect(h.registry.ensureToken(master.id)).toBe(token);

      const row = h.store.db
        .prepare("SELECT token_hash FROM society_agents WHERE id = ?")
        .get(master.id);
      const expectedHash = NodeCrypto.createHash("sha256").update(token).digest("hex");
      expect(row?.["token_hash"]).toBe(expectedHash);
      expect(row?.["token_hash"]).not.toBe(token);

      expect(h.registry.resolveToken(token)?.id).toBe(master.id);
      expect(h.registry.resolveToken(`Bearer ${token}`)?.id).toBe(master.id);
      expect(h.registry.resolveToken("blt_wrong")).toBeNull();
      expect(h.registry.resolveToken(null)).toBeNull();
      expect(h.registry.resolveToken("   ")).toBeNull();

      const reissued = h.registry.mintToken(master.id);
      expect(reissued).not.toBe(token);
      expect(h.registry.resolveToken(token)).toBeNull();
      expect(h.registry.resolveToken(reissued)?.id).toBe(master.id);
      expect(h.registry.ensureToken(master.id)).toBe(reissued);
    } finally {
      h.store.close();
    }
  });

  it("rejects a settled agent's token and accepts it again after unsettle", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const agent = await h.registry.spawn(master.id, { project: "alpha", brief: "do work" });
      const token = h.registry.ensureToken(agent.id);
      expect(h.registry.resolveToken(token)?.id).toBe(agent.id);

      await h.registry.settle(agent.id);
      expect(h.registry.resolveToken(token)).toBeNull();

      await h.registry.settle(agent.id, false);
      expect(h.registry.resolveToken(token)?.id).toBe(agent.id);
    } finally {
      h.store.close();
    }
  });

  it("settles and unsettles agents through the bridge, refusing to settle master", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const agent = await h.registry.spawn(master.id, { project: "alpha", brief: "do work" });
      const events = recordEvents(h.events);

      const settled = await h.registry.settle(agent.id);
      expect(settled.settled).toBe(true);
      expect(settled.activity).toBe("settled");
      expect(h.bridge.settledChanges).toContainEqual({
        threadId: agent.t3_thread_id,
        settled: true,
      });
      expect(events.some((event) => event.type === "agent.updated")).toBe(true);
      expect(
        h.registry.listAgents({ includeSettled: false }).some((row) => row.id === agent.id),
      ).toBe(false);

      const unsettled = await h.registry.settle(agent.id, false);
      expect(unsettled.settled).toBe(false);
      expect(unsettled.activity).toBe("idle");
      expect(h.bridge.settledChanges).toContainEqual({
        threadId: agent.t3_thread_id,
        settled: false,
      });

      await expect(h.registry.settle(master.id)).rejects.toMatchObject({
        code: "invalid_request",
      });
    } finally {
      h.store.close();
    }
  });

  it("applies bridge-driven settle changes to the matching agent without clobbering live activity", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const agent = await h.registry.spawn(master.id, { project: "alpha", brief: "do work" });
      for (const liveActivity of ["working", "waiting", "error"] as const) {
        h.registry.setActivity(agent.id, liveActivity);
        const unchanged = h.registry.markSettledFromBridge(agent.t3_thread_id, false);
        expect(unchanged?.settled).toBe(false);
        expect(unchanged?.activity).toBe(liveActivity);
      }
      const settled = h.registry.markSettledFromBridge(agent.t3_thread_id, true);
      expect(settled?.settled).toBe(true);
      expect(settled?.activity).toBe("settled");
      const unsettled = h.registry.markSettledFromBridge(agent.t3_thread_id, false);
      expect(unsettled?.settled).toBe(false);
      expect(unsettled?.activity).toBe("idle");
      expect(h.registry.markSettledFromBridge("thr_missing", true)).toBeNull();
    } finally {
      h.store.close();
    }
  });

  it("stops an agent by interrupting its thread and resetting activity", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const agent = await h.registry.spawn(master.id, { project: "alpha", brief: "do work" });
      expect(h.registry.setActivity(agent.id, "working")?.activity).toBe("working");
      expect(h.registry.setActivity("agt_missing", "working")).toBeNull();

      const events = recordEvents(h.events);
      const stopped = await h.registry.stop(agent.id);
      expect(stopped.activity).toBe("idle");
      expect(h.bridge.interruptedThreadIds).toEqual([agent.t3_thread_id]);
      expect(events.some((event) => event.type === "agent.updated")).toBe(true);
      await expect(h.registry.stop("agt_missing")).rejects.toMatchObject({ code: "not_found" });
    } finally {
      h.store.close();
    }
  });

  it("updates agent fields and pushes a model change to the thread", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const agent = await h.registry.spawn(master.id, { project: "alpha", brief: "do work" });
      const events = recordEvents(h.events);

      const updated = await h.registry.updateAgent(agent.id, {
        title: "Renamed",
        brief: "New brief",
        activity: "waiting",
        notifyOwner: false,
        model: OVERRIDE,
      });
      expect(updated.title).toBe("Renamed");
      expect(updated.brief).toBe("New brief");
      expect(updated.activity).toBe("waiting");
      expect(updated.notify_owner).toBe(false);
      expect(h.bridge.threads.get(agent.t3_thread_id)?.modelSelection).toEqual(OVERRIDE);
      expect(h.registry.getAgent(agent.id)?.title).toBe("Renamed");
      expect(events.some((event) => event.type === "agent.updated")).toBe(true);

      const unchanged = await h.registry.updateAgent(agent.id, {});
      expect(unchanged).toEqual(updated);
    } finally {
      h.store.close();
    }
  });

  it("summarizes agents and resolves addresses", async () => {
    const h = setup();
    try {
      const { master, projectAgent } = await withAlpha(h);
      const agent = await h.registry.spawn(master.id, { project: "alpha", brief: "do work" });

      expect(h.registry.addressOf("human")).toBe("human");
      expect(h.registry.addressOf("system")).toBe("system");
      expect(h.registry.addressOf(null)).toBeNull();
      expect(h.registry.addressOf(master.id)).toBe("master");
      expect(h.registry.addressOf(agent.id)).toBe(agent.address);

      expect(h.registry.summary(master).parent).toBeNull();
      expect(h.registry.summary(master).project).toBeNull();
      const summary = h.registry.summary(agent);
      expect(summary.parent).toBe("master");
      expect(summary.project).toBe("alpha");
      expect(summary.t3_project_id).toBe("prj_alpha");
      expect(summary.kind).toBe("specialist");
      expect(h.registry.summary(projectAgent).project).toBe("alpha");
    } finally {
      h.store.close();
    }
  });

  it("removes an agent and invalidates its token when its thread is deleted", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const agent = await h.registry.spawn(master.id, { project: "alpha", brief: "do work" });
      const token = h.registry.ensureToken(agent.id);
      const events = recordEvents(h.events);

      h.registry.onThreadDeleted(agent.t3_thread_id);
      expect(h.registry.getAgent(agent.id)).toBeNull();
      expect(h.registry.findByThreadId(agent.t3_thread_id)).toBeNull();
      expect(h.registry.resolveToken(token)).toBeNull();
      expect(events.some((event) => event.type === "agent.removed")).toBe(true);
    } finally {
      h.store.close();
    }
  });
});

describe("NotificationManager", () => {
  it("creates a bodyless notification with a normalized headline", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const events = recordEvents(h.events);
      const notification = h.notifications.notifyHuman(master.id, {
        kind: "decision",
        headline: "  Pick   one\noption  ",
        turnId: "turn_1",
      });
      expect(notification.headline).toBe("Pick one option");
      expect(notification.kind).toBe("decision");
      expect(notification.agent_id).toBe(master.id);
      expect(notification.t3_thread_id).toBe(master.t3_thread_id);
      expect(notification.turn_id).toBe("turn_1");
      expect(notification.dismissed_at).toBeNull();
      expect(events.some((event) => event.type === "notification.created")).toBe(true);
      expect(h.notifications.listActive().map((row) => row.id)).toEqual([notification.id]);
    } finally {
      h.store.close();
    }
  });

  it("caps a long headline at 120 characters with an ellipsis", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const notification = h.notifications.notifyHuman(master.id, {
        kind: "fyi",
        headline: "word ".repeat(60),
      });
      expect(notification.headline.length).toBeLessThanOrEqual(120);
      expect(notification.headline.endsWith("…")).toBe(true);
    } finally {
      h.store.close();
    }
  });

  it("rejects an invalid notify_human kind, an empty headline and an unknown agent", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const badKind = "approval" as unknown as NotifyHumanKind;
      expect(() =>
        h.notifications.notifyHuman(master.id, { kind: badKind, headline: "x" }),
      ).toThrow(SocietyError);
      expect(() =>
        h.notifications.notifyHuman(master.id, { kind: "fyi", headline: "   " }),
      ).toThrow(SocietyError);
      expect(() =>
        h.notifications.notifyHuman("agt_missing", { kind: "fyi", headline: "x" }),
      ).toThrow(SocietyError);
    } finally {
      h.store.close();
    }
  });

  it("raises system attention for approval, error, breaker and system kinds", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const kinds = ["approval", "error", "breaker", "system"] as const;
      for (const kind of kinds) {
        const notification = h.notifications.raiseSystemAttention({
          agentId: master.id,
          threadId: master.t3_thread_id,
          kind,
          headline: `Needs ${kind}`,
          turnId: "turn_9",
        });
        expect(notification.kind).toBe(kind);
        expect(notification.t3_thread_id).toBe(master.t3_thread_id);
        expect(notification.agent_id).toBe(master.id);
        expect(notification.turn_id).toBe("turn_9");
      }
      expect(h.notifications.listActive()).toHaveLength(kinds.length);

      const badKind = "done" as unknown as "approval" | "error" | "breaker" | "system";
      expect(() =>
        h.notifications.raiseSystemAttention({
          agentId: master.id,
          threadId: master.t3_thread_id,
          kind: badKind,
          headline: "nope",
        }),
      ).toThrow(SocietyError);
      expect(() =>
        h.notifications.raiseSystemAttention({
          agentId: master.id,
          threadId: master.t3_thread_id,
          kind: "error",
          headline: "",
        }),
      ).toThrow(SocietyError);
    } finally {
      h.store.close();
    }
  });

  it("dismisses a notification idempotently and reports unknown ids", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const notification = h.notifications.notifyHuman(master.id, {
        kind: "done",
        headline: "All done",
      });
      const events = recordEvents(h.events);
      const dismissed = h.notifications.dismiss(notification.id);
      expect(dismissed.dismissed_at).not.toBeNull();
      expect(events.filter((event) => event.type === "notification.dismissed")).toHaveLength(1);

      const again = h.notifications.dismiss(notification.id);
      expect(again.dismissed_at).toBe(dismissed.dismissed_at);
      expect(events.filter((event) => event.type === "notification.dismissed")).toHaveLength(1);

      expect(h.notifications.listActive()).toHaveLength(0);
      expect(h.notifications.listForThread(master.t3_thread_id)).toHaveLength(0);
      expect(h.notifications.listForThread(master.t3_thread_id, true)).toHaveLength(1);
      expect(() => h.notifications.dismiss("ntf_missing")).toThrow(SocietyError);
    } finally {
      h.store.close();
    }
  });

  it("dismisses active notifications for a thread, optionally filtered by kind", async () => {
    const h = setup();
    try {
      const { master } = await withAlpha(h);
      const specialist = await h.registry.spawn(master.id, { project: "alpha", brief: "do work" });
      const kinds: NotifyHumanKind[] = ["decision", "blocked", "done"];
      for (const kind of kinds) {
        h.notifications.notifyHuman(master.id, { kind, headline: `Master ${kind}` });
      }
      h.notifications.notifyHuman(specialist.id, { kind: "decision", headline: "Specialist" });

      const events = recordEvents(h.events);
      const filter: NotificationKind[] = ["decision", "blocked"];
      expect(h.notifications.dismissByThread(master.t3_thread_id, filter)).toBe(2);
      expect(h.notifications.listForThread(master.t3_thread_id).map((row) => row.kind)).toEqual([
        "done",
      ]);
      expect(h.notifications.listForThread(specialist.t3_thread_id)).toHaveLength(1);
      expect(events.filter((event) => event.type === "notification.dismissed")).toHaveLength(2);

      expect(h.notifications.dismissByThread(master.t3_thread_id)).toBe(1);
      expect(h.notifications.listForThread(master.t3_thread_id, true)).toHaveLength(3);
      expect(h.notifications.dismissByThread(master.t3_thread_id, [])).toBe(0);
      expect(h.notifications.dismissByThread("thr_unknown")).toBe(0);
      expect(events.filter((event) => event.type === "notification.dismissed")).toHaveLength(3);
    } finally {
      h.store.close();
    }
  });
});
