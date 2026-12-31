import * as NodeCrypto from "node:crypto";

import type { BridgeProject, BridgeWorkspaceStrategy, T3Bridge } from "../bridge.ts";
import type {
  AgentActivity,
  AgentKind,
  MergeBy,
  RoleModelSelection,
  SocietyAgent,
  SocietyAgentSummary,
  SocietyProject,
} from "../protocol/index.ts";
import {
  SLUG_MAX_LENGTH,
  isValidProjectSlug,
  isValidSlug,
  makeId,
  slugify,
  specialistAddress,
} from "../protocol/index.ts";
import { SocietyError } from "./errors.ts";
import type { SocietyEventBus } from "./events.ts";
import type { RoleModelsManager } from "./models.ts";
import type { SocietyStore } from "./store.ts";

/** Everything `spawn` needs to launch a specialist and record it in the registry. */
export interface SpawnAgentInput {
  readonly slug?: string | undefined;
  readonly title?: string | undefined;
  readonly project?: string | null | undefined;
  readonly brief: string;
  readonly workspace?: "worktree" | "root" | undefined;
  readonly baseRef?: string | undefined;
  readonly model?: RoleModelSelection | null | undefined;
  readonly notify?: boolean | undefined;
  readonly planTodoId?: string | null | undefined;
  readonly sendBrief?: boolean | undefined;
}

/** The editable fields of an agent; the model is pushed to T3's thread, the rest to society.db. */
export interface UpdateAgentPatch {
  readonly title?: string | undefined;
  readonly brief?: string | undefined;
  readonly model?: RoleModelSelection | undefined;
  readonly activity?: AgentActivity | undefined;
  readonly notifyOwner?: boolean | undefined;
}

type Row = Record<string, unknown>;

const textOf = (value: unknown): string =>
  value === null || value === undefined ? "" : String(value);

const nullableTextOf = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const boolOf = (value: unknown): boolean => Number(value) === 1;

const AGENT_KINDS: readonly AgentKind[] = ["master", "project", "specialist"];
const AGENT_ACTIVITIES: readonly AgentActivity[] = [
  "idle",
  "working",
  "waiting",
  "error",
  "settled",
];

const agentKindOf = (value: unknown): AgentKind =>
  AGENT_KINDS.find((kind) => kind === value) ?? "specialist";

const agentActivityOf = (value: unknown): AgentActivity =>
  AGENT_ACTIVITIES.find((activity) => activity === value) ?? "idle";

const mergeByOf = (value: unknown): MergeBy => (value === "human" ? "human" : "project-agent");

const agentFromRow = (row: Row): SocietyAgent => ({
  id: textOf(row["id"]),
  t3_thread_id: textOf(row["t3_thread_id"]),
  address: textOf(row["address"]),
  kind: agentKindOf(row["kind"]),
  parent_id: nullableTextOf(row["parent_id"]),
  t3_project_id: nullableTextOf(row["t3_project_id"]),
  brief: textOf(row["brief"]),
  notify_owner: boolOf(row["notify_owner"]),
  plan_todo_id: nullableTextOf(row["plan_todo_id"]),
  title: textOf(row["title"]),
  activity: agentActivityOf(row["activity"]),
  settled: boolOf(row["settled"]),
  created_at: textOf(row["created_at"]),
  updated_at: textOf(row["updated_at"]),
});

const projectFromRow = (row: Row): SocietyProject => ({
  t3_project_id: textOf(row["t3_project_id"]),
  slug: textOf(row["slug"]),
  name: textOf(row["name"]),
  root_path: textOf(row["root_path"]),
  project_agent_id: nullableTextOf(row["project_agent_id"]),
  merge_by: mergeByOf(row["merge_by"]),
  project_prompt: nullableTextOf(row["project_prompt"]),
  auto_agent: boolOf(row["auto_agent"]),
  created_at: textOf(row["created_at"]),
  updated_at: textOf(row["updated_at"]),
});

const hashToken = (token: string): string =>
  NodeCrypto.createHash("sha256").update(token).digest("hex");

interface AgentRowPatch {
  title?: string;
  brief?: string;
  activity?: AgentActivity;
  settled?: boolean;
  notify_owner?: boolean;
}

/** Projects, agents, addresses and per-agent bearer tokens, all in `society.db`. */
export class SocietyRegistry {
  readonly #store: SocietyStore;
  readonly #bridge: T3Bridge;
  readonly #events: SocietyEventBus;
  readonly #models: RoleModelsManager;
  readonly #tokens = new Map<string, string>();
  readonly #gitProjects = new Map<string, boolean>();
  readonly #reservedAddresses = new Set<string>();
  #masterLock: Promise<SocietyAgent> | null = null;
  #projectLock: Promise<void> = Promise.resolve();

  constructor(
    store: SocietyStore,
    bridge: T3Bridge,
    events: SocietyEventBus,
    models: RoleModelsManager,
  ) {
    this.#store = store;
    this.#bridge = bridge;
    this.#events = events;
    this.#models = models;
  }

  #now(): string {
    return new Date().toISOString();
  }

  #agentWhere(where: string, ...params: Array<string | number | null>): SocietyAgent | null {
    const row = this.#store.db
      .prepare(`SELECT * FROM society_agents WHERE ${where} LIMIT 1`)
      .get(...params);
    return row === undefined ? null : agentFromRow(row);
  }

  #agentById(id: string): SocietyAgent | null {
    return this.#agentWhere("id = ?", id);
  }

  #agentByAddress(address: string): SocietyAgent | null {
    return this.#agentWhere("address = ?", address);
  }

  #projectByT3Id(t3ProjectId: string): SocietyProject | null {
    const row = this.#store.db
      .prepare("SELECT * FROM society_projects WHERE t3_project_id = ?")
      .get(t3ProjectId);
    return row === undefined ? null : projectFromRow(row);
  }

  #projectBySlug(slug: string): SocietyProject | null {
    const row = this.#store.db.prepare("SELECT * FROM society_projects WHERE slug = ?").get(slug);
    return row === undefined ? null : projectFromRow(row);
  }

  #insertAgent(agent: SocietyAgent): void {
    this.#store.db
      .prepare(
        `INSERT INTO society_agents
          (id, t3_thread_id, address, kind, parent_id, t3_project_id, brief, notify_owner,
           plan_todo_id, title, activity, settled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id,
        agent.t3_thread_id,
        agent.address,
        agent.kind,
        agent.parent_id,
        agent.t3_project_id,
        agent.brief,
        agent.notify_owner ? 1 : 0,
        agent.plan_todo_id,
        agent.title,
        agent.activity,
        agent.settled ? 1 : 0,
        agent.created_at,
        agent.updated_at,
      );
  }

  #updateAgentRow(id: string, patch: AgentRowPatch): SocietyAgent {
    const sets: string[] = [];
    const params: Array<string | number> = [];
    if (patch.title !== undefined) {
      sets.push("title = ?");
      params.push(patch.title);
    }
    if (patch.brief !== undefined) {
      sets.push("brief = ?");
      params.push(patch.brief);
    }
    if (patch.activity !== undefined) {
      sets.push("activity = ?");
      params.push(patch.activity);
    }
    if (patch.settled !== undefined) {
      sets.push("settled = ?");
      params.push(patch.settled ? 1 : 0);
    }
    if (patch.notify_owner !== undefined) {
      sets.push("notify_owner = ?");
      params.push(patch.notify_owner ? 1 : 0);
    }
    sets.push("updated_at = ?");
    params.push(this.#now());
    params.push(id);
    this.#store.db
      .prepare(`UPDATE society_agents SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
    const updated = this.#agentById(id);
    if (!updated) throw new SocietyError("not_found", `No agent ${JSON.stringify(id)}`);
    return updated;
  }

  #removeAgent(agent: SocietyAgent): void {
    const now = this.#now();
    this.#store.db.prepare("DELETE FROM society_agents WHERE id = ?").run(agent.id);
    this.#tokens.delete(agent.id);
    const clearedPlans = this.#store.db
      .prepare(
        "UPDATE society_todos SET plan_agent_id = NULL, updated_at = ? WHERE plan_agent_id = ?",
      )
      .run(now, agent.id);
    if (clearedPlans.changes > 0) {
      this.#events.emit("todo.updated", { plan_agent_id: null, removedAgentId: agent.id });
    }
    const project = agent.t3_project_id ? this.#projectByT3Id(agent.t3_project_id) : null;
    if (project && project.project_agent_id === agent.id) {
      this.#setProjectAgent(project.t3_project_id, null);
    }
    this.#events.emit("agent.removed", agent);
  }

  #setProjectAgent(t3ProjectId: string, agentId: string | null): SocietyProject {
    this.#store.db
      .prepare(
        "UPDATE society_projects SET project_agent_id = ?, updated_at = ? WHERE t3_project_id = ?",
      )
      .run(agentId, this.#now(), t3ProjectId);
    const project = this.#projectByT3Id(t3ProjectId);
    if (!project) throw new SocietyError("not_found", `No project ${JSON.stringify(t3ProjectId)}`);
    this.#events.emit("project.updated", project);
    return project;
  }

  /** Bootstraps the singleton master agent; concurrent callers share one launch. */
  async ensureMaster(): Promise<SocietyAgent> {
    const existing = this.findMaster();
    if (existing) return existing;
    if (this.#masterLock) return this.#masterLock;
    const pending = this.#createMaster();
    this.#masterLock = pending;
    try {
      return await pending;
    } finally {
      if (this.#masterLock === pending) this.#masterLock = null;
    }
  }

  async #createMaster(): Promise<SocietyAgent> {
    const raced = this.findMaster();
    if (raced) return raced;
    const model = await this.#models.resolve("master");
    const thread = await this.#bridge.launchThread({
      projectId: null,
      title: "Master",
      workspaceStrategy: { type: "root" },
      modelSelection: model,
    });
    const now = this.#now();
    const agent: SocietyAgent = {
      id: makeId("agent"),
      t3_thread_id: thread.id,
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
    };
    this.#insertAgent(agent);
    this.mintToken(agent.id);
    this.#events.emit("agent.created", agent);
    return agent;
  }

  /** Registers a T3 project once and, unless opted out, gives it its persistent project agent. */
  async ensureProject(
    project: BridgeProject,
  ): Promise<{ project: SocietyProject; agent: SocietyAgent | null }> {
    const run = this.#projectLock.then(() => this.#ensureProject(project));
    this.#projectLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #ensureProject(
    project: BridgeProject,
  ): Promise<{ project: SocietyProject; agent: SocietyAgent | null }> {
    if (project.isGit !== undefined) this.#gitProjects.set(project.id, project.isGit);
    let row = this.#projectByT3Id(project.id);
    if (!row) {
      const now = this.#now();
      const slug = this.#uniqueProjectSlug(project.title);
      row = {
        t3_project_id: project.id,
        slug,
        name: project.title.trim() || slug,
        root_path: project.workspaceRoot,
        project_agent_id: null,
        merge_by: "project-agent",
        project_prompt: null,
        auto_agent: true,
        created_at: now,
        updated_at: now,
      };
      this.#store.db
        .prepare(
          `INSERT INTO society_projects
            (t3_project_id, slug, name, root_path, project_agent_id, merge_by, project_prompt,
             auto_agent, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.t3_project_id,
          row.slug,
          row.name,
          row.root_path,
          null,
          row.merge_by,
          null,
          1,
          row.created_at,
          row.updated_at,
        );
      this.#events.emit("project.updated", row);
    } else {
      const nextName = project.title.trim() || row.name;
      const nextRoot = project.workspaceRoot || row.root_path;
      if (nextName !== row.name || nextRoot !== row.root_path) {
        const now = this.#now();
        this.#store.db
          .prepare(
            "UPDATE society_projects SET name = ?, root_path = ?, updated_at = ? WHERE t3_project_id = ?",
          )
          .run(nextName, nextRoot, now, row.t3_project_id);
        row = this.#projectByT3Id(row.t3_project_id) ?? {
          ...row,
          name: nextName,
          root_path: nextRoot,
          updated_at: now,
        };
        this.#events.emit("project.updated", row);
      }
    }

    let agent =
      (row.project_agent_id ? this.#agentById(row.project_agent_id) : null) ??
      this.findProjectAgent(row.t3_project_id);
    if (agent) {
      if (row.project_agent_id !== agent.id)
        row = this.#setProjectAgent(row.t3_project_id, agent.id);
      return { project: row, agent };
    }
    if (!this.#autoAgentsEnabled(row)) return { project: row, agent: null };
    const created = await this.#createProjectAgent(row);
    row = this.#setProjectAgent(row.t3_project_id, created.id);
    return { project: row, agent: created };
  }

  #autoAgentsEnabled(project: SocietyProject): boolean {
    if (!project.auto_agent) return false;
    return this.#store.getKv("auto_project_agents") !== "false";
  }

  async #createProjectAgent(project: SocietyProject): Promise<SocietyAgent> {
    const model = await this.#models.resolve("project");
    const thread = await this.#bridge.launchThread({
      projectId: project.t3_project_id,
      title: project.name,
      workspaceStrategy: { type: "root" },
      modelSelection: model,
    });
    const now = this.#now();
    const master = this.findMaster();
    const agent: SocietyAgent = {
      id: makeId("agent"),
      t3_thread_id: thread.id,
      address: project.slug,
      kind: "project",
      parent_id: master?.id ?? null,
      t3_project_id: project.t3_project_id,
      brief: "",
      notify_owner: false,
      plan_todo_id: null,
      title: project.name,
      activity: "idle",
      settled: false,
      created_at: now,
      updated_at: now,
    };
    this.#insertAgent(agent);
    this.mintToken(agent.id);
    this.#events.emit("agent.created", agent);
    return agent;
  }

  #uniqueProjectSlug(title: string): string {
    const raw = slugify(title) ?? "project";
    const base = isValidProjectSlug(raw) ? raw : "project";
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : `-${n}`;
      const slug = `${base.slice(0, SLUG_MAX_LENGTH - suffix.length).replace(/-+$/, "")}${suffix}`;
      if (!isValidProjectSlug(slug)) continue;
      if (this.#projectBySlug(slug) !== null) continue;
      if (this.#agentByAddress(slug) !== null) continue;
      return slug;
    }
  }

  async syncProjects(): Promise<void> {
    const projects = await this.#bridge.listProjects();
    const activeIds = new Set(projects.map((project) => project.id));
    for (const existing of this.listProjects()) {
      if (!activeIds.has(existing.t3_project_id)) {
        this.onProjectDeleted(existing.t3_project_id);
      }
    }
    for (const project of projects) await this.ensureProject(project);
  }

  onProjectUpdated(update: {
    readonly projectId: string;
    readonly title?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly isGit?: boolean | undefined;
  }): SocietyProject | null {
    if (update.isGit !== undefined) this.#gitProjects.set(update.projectId, update.isGit);
    const existing = this.#projectByT3Id(update.projectId);
    if (!existing) return null;
    const nextName =
      update.title !== undefined && update.title.trim().length > 0
        ? update.title.trim()
        : existing.name;
    const nextRoot =
      update.workspaceRoot !== undefined && update.workspaceRoot.length > 0
        ? update.workspaceRoot
        : existing.root_path;
    if (nextName === existing.name && nextRoot === existing.root_path) return existing;
    const now = this.#now();
    this.#store.db
      .prepare(
        "UPDATE society_projects SET name = ?, root_path = ?, updated_at = ? WHERE t3_project_id = ?",
      )
      .run(nextName, nextRoot, now, existing.t3_project_id);
    const updated = this.#projectByT3Id(existing.t3_project_id) ?? {
      ...existing,
      name: nextName,
      root_path: nextRoot,
      updated_at: now,
    };
    this.#events.emit("project.updated", updated);
    return updated;
  }

  onProjectDeleted(t3ProjectId: string): void {
    const project = this.#projectByT3Id(t3ProjectId);
    if (!project) return;
    const projectAgents = this.#store.db
      .prepare("SELECT * FROM society_agents WHERE t3_project_id = ?")
      .all(t3ProjectId)
      .map(agentFromRow);
    this.#store.db.prepare("DELETE FROM society_projects WHERE t3_project_id = ?").run(t3ProjectId);
    this.#gitProjects.delete(t3ProjectId);
    if (projectAgents.length === 0) return;
    this.#store.db.prepare("DELETE FROM society_agents WHERE t3_project_id = ?").run(t3ProjectId);
    for (const agent of projectAgents) {
      this.#tokens.delete(agent.id);
      this.#events.emit("agent.removed", agent);
    }
  }

  listProjects(): SocietyProject[] {
    return this.#store.db
      .prepare("SELECT * FROM society_projects ORDER BY created_at ASC, t3_project_id ASC")
      .all()
      .map(projectFromRow);
  }

  getProject(ref: string): SocietyProject | null {
    return this.#projectByT3Id(ref) ?? this.#projectBySlug(ref);
  }

  requireProject(ref: string): SocietyProject {
    const project = this.getProject(ref);
    if (!project) throw new SocietyError("not_found", `No project ${JSON.stringify(ref)}`);
    return project;
  }

  setProjectSettings(
    t3ProjectId: string,
    patch: { merge_by?: MergeBy; project_prompt?: string | null; auto_agent?: boolean },
  ): SocietyProject {
    const project = this.#projectByT3Id(t3ProjectId);
    if (!project) throw new SocietyError("not_found", `No project ${JSON.stringify(t3ProjectId)}`);
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.merge_by !== undefined) {
      sets.push("merge_by = ?");
      params.push(patch.merge_by);
    }
    if (patch.project_prompt !== undefined) {
      sets.push("project_prompt = ?");
      params.push(patch.project_prompt);
    }
    if (patch.auto_agent !== undefined) {
      sets.push("auto_agent = ?");
      params.push(patch.auto_agent ? 1 : 0);
    }
    if (sets.length === 0) return project;
    sets.push("updated_at = ?");
    params.push(this.#now());
    params.push(t3ProjectId);
    this.#store.db
      .prepare(`UPDATE society_projects SET ${sets.join(", ")} WHERE t3_project_id = ?`)
      .run(...params);
    const updated = this.requireProject(t3ProjectId);
    this.#events.emit("project.updated", updated);
    return updated;
  }

  listAgents(filter?: {
    kind?: AgentKind | undefined;
    project?: string | undefined;
    includeSettled?: boolean | undefined;
  }): SocietyAgent[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter?.project !== undefined) {
      const project = this.getProject(filter.project);
      if (!project) return [];
      where.push("t3_project_id = ?");
      params.push(project.t3_project_id);
    }
    if (filter?.includeSettled === false) where.push("settled = 0");
    const clause = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    return this.#store.db
      .prepare(`SELECT * FROM society_agents${clause} ORDER BY created_at ASC, id ASC`)
      .all(...params)
      .map(agentFromRow);
  }

  getAgent(ref: string): SocietyAgent | null {
    return (
      this.#agentById(ref) ?? this.#agentByAddress(ref) ?? this.#agentWhere("t3_thread_id = ?", ref)
    );
  }

  requireAgent(ref: string): SocietyAgent {
    const agent = this.getAgent(ref);
    if (!agent) throw new SocietyError("not_found", `No agent ${JSON.stringify(ref)}`);
    return agent;
  }

  findByThreadId(t3ThreadId: string): SocietyAgent | null {
    return this.#agentWhere("t3_thread_id = ?", t3ThreadId);
  }

  findMaster(): SocietyAgent | null {
    return this.#agentWhere("address = 'master'");
  }

  findProjectAgent(t3ProjectId: string): SocietyAgent | null {
    const project = this.#projectByT3Id(t3ProjectId);
    if (project?.project_agent_id) {
      const agent = this.#agentById(project.project_agent_id);
      if (agent) return agent;
    }
    return this.#agentWhere("t3_project_id = ? AND kind = 'project'", t3ProjectId);
  }

  addressOf(id: string | null): string | null {
    if (!id) return null;
    if (id === "human" || id === "system") return id;
    return this.getAgent(id)?.address ?? null;
  }

  summary(agent: SocietyAgent): SocietyAgentSummary {
    const project = agent.t3_project_id ? this.#projectByT3Id(agent.t3_project_id) : null;
    return {
      id: agent.id,
      t3_thread_id: agent.t3_thread_id,
      address: agent.address,
      kind: agent.kind,
      title: agent.title,
      parent: this.addressOf(agent.parent_id),
      project: project?.slug ?? null,
      t3_project_id: agent.t3_project_id,
      activity: agent.activity,
      settled: agent.settled,
    };
  }

  mintToken(agentId: string): string {
    const agent = this.#agentById(agentId);
    if (!agent) throw new SocietyError("not_found", `No agent ${JSON.stringify(agentId)}`);
    const token = `blt_${NodeCrypto.randomBytes(32).toString("base64url")}`;
    this.#store.db
      .prepare("UPDATE society_agents SET token_hash = ? WHERE id = ?")
      .run(hashToken(token), agent.id);
    this.#tokens.set(agent.id, token);
    return token;
  }

  ensureToken(agentId: string): string {
    const cached = this.#tokens.get(agentId);
    if (cached !== undefined) return cached;
    return this.mintToken(agentId);
  }

  resolveToken(authHeader: string | null | undefined): SocietyAgent | null {
    if (!authHeader) return null;
    const raw = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (raw.length === 0) return null;
    const agent = this.#agentWhere("token_hash = ?", hashToken(raw));
    if (!agent || agent.settled) return null;
    return agent;
  }

  async spawn(callerId: string | null, input: SpawnAgentInput): Promise<SocietyAgent> {
    const caller = this.#resolveCaller(callerId);
    const project = this.#resolveSpawnProject(input.project, caller);
    const namespace = project ? project.slug : "master";
    const slug = this.#spawnSlug(namespace, input);
    const address = specialistAddress(namespace, slug);
    this.#reservedAddresses.add(address);
    const title = input.title?.trim() || "Specialist";
    const brief = input.brief;
    const sendBrief = input.sendBrief !== false && brief.trim().length > 0;
    let launchedThreadId: string | null = null;
    try {
      const workspaceStrategy = await this.#spawnWorkspace(project, input);
      const model = input.model ?? (await this.#models.resolve("specialist"));
      // Launch idle first so the agent row and its MCP bearer token exist in society.db before T3
      // opens the first provider session and asks `getThreadInjection(thread.id)`.
      const thread = await this.#bridge.launchThread({
        projectId: project?.t3_project_id ?? null,
        title,
        workspaceStrategy,
        modelSelection: model,
      });
      launchedThreadId = thread.id;
      const now = this.#now();
      const agent: SocietyAgent = {
        id: makeId("agent"),
        t3_thread_id: thread.id,
        address,
        kind: "specialist",
        parent_id: caller?.id ?? null,
        t3_project_id: project?.t3_project_id ?? null,
        brief,
        notify_owner: caller ? (input.notify ?? true) : false,
        plan_todo_id: input.planTodoId ?? null,
        title,
        activity: "idle",
        settled: false,
        created_at: now,
        updated_at: now,
      };
      this.#insertAgent(agent);
      launchedThreadId = null;
      this.mintToken(agent.id);
      this.#events.emit("agent.created", agent);
      if (sendBrief) {
        await this.#bridge.sendTurn({
          threadId: thread.id,
          text: brief,
          delivery: "queue",
          ...(caller ? { senderThreadId: caller.t3_thread_id } : {}),
        });
      }
      return agent;
    } catch (error) {
      if (launchedThreadId !== null) {
        void this.#bridge.settleThread(launchedThreadId, true).catch(() => {});
      }
      throw error;
    } finally {
      this.#reservedAddresses.delete(address);
    }
  }

  #resolveCaller(callerId: string | null): SocietyAgent | null {
    if (callerId === null || callerId === "human" || callerId === "system") return null;
    return this.requireAgent(callerId);
  }

  #resolveSpawnProject(
    ref: string | null | undefined,
    caller: SocietyAgent | null,
  ): SocietyProject | null {
    if (ref === null) return null;
    if (ref !== undefined) return this.requireProject(ref);
    if (caller?.t3_project_id) return this.getProject(caller.t3_project_id);
    return null;
  }

  #spawnSlug(namespace: string, input: SpawnAgentInput): string {
    if (input.slug !== undefined) {
      const given = input.slug.trim();
      if (!isValidSlug(given)) {
        throw new SocietyError(
          "invalid_request",
          `Not a valid slug: ${JSON.stringify(input.slug)}`,
        );
      }
      const candidate = specialistAddress(namespace, given);
      if (this.#agentByAddress(candidate) !== null || this.#reservedAddresses.has(candidate)) {
        throw new SocietyError("conflict", `Address ${namespace}/${given} is already taken`);
      }
      return given;
    }
    const base = slugify(input.title ?? "") ?? "task";
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : `-${n}`;
      const slug = `${base.slice(0, SLUG_MAX_LENGTH - suffix.length).replace(/-+$/, "")}${suffix}`;
      const candidate = specialistAddress(namespace, slug);
      if (this.#agentByAddress(candidate) === null && !this.#reservedAddresses.has(candidate)) {
        return slug;
      }
    }
  }

  async #spawnWorkspace(
    project: SocietyProject | null,
    input: SpawnAgentInput,
  ): Promise<BridgeWorkspaceStrategy> {
    const bridgeProject = project ? await this.#bridge.getProject(project.t3_project_id) : null;
    const remembered = project ? (this.#gitProjects.get(project.t3_project_id) ?? false) : false;
    const isGit = bridgeProject?.isGit ?? remembered;
    if (input.workspace === "worktree" && (!project || !isGit)) {
      throw new SocietyError(
        "invalid_request",
        project
          ? `Cannot create a worktree for ${project.slug}: its project folder is not a Git repository`
          : "A worktree requires a registered Git project",
      );
    }
    const worktree = project !== null && isGit && input.workspace !== "root";
    if (!worktree) return { type: "root" };
    return input.baseRef !== undefined
      ? { type: "worktree", baseRef: input.baseRef }
      : { type: "worktree" };
  }

  async settle(
    agentRef: string,
    settled: boolean = true,
    options?: { readonly byOwnAgent?: boolean | undefined },
  ): Promise<SocietyAgent> {
    const agent = this.requireAgent(agentRef);
    if (agent.kind === "master") {
      throw new SocietyError("invalid_request", "The master agent cannot be settled");
    }
    const result = await this.#bridge.settleThread(agent.t3_thread_id, settled, options);
    if (settled && result?.deferred === true) {
      return this.#agentById(agent.id) ?? agent;
    }
    const activity: AgentActivity = settled ? "settled" : "idle";
    const current = this.#agentById(agent.id);
    if (current && current.settled === settled && current.activity === activity) return current;
    const updated = this.#updateAgentRow(agent.id, { settled, activity });
    this.#events.emit("agent.updated", updated);
    return updated;
  }

  async stop(agentRef: string): Promise<SocietyAgent> {
    const agent = this.requireAgent(agentRef);
    await this.#bridge.interruptThread(agent.t3_thread_id);
    const updated = this.#updateAgentRow(agent.id, { activity: "idle" });
    this.#events.emit("agent.updated", updated);
    return updated;
  }

  async updateAgent(agentRef: string, patch: UpdateAgentPatch): Promise<SocietyAgent> {
    const agent = this.requireAgent(agentRef);
    let changed = false;
    if (patch.model !== undefined) {
      await this.#bridge.updateThreadModel(agent.t3_thread_id, patch.model);
      changed = true;
    }
    const rowPatch: AgentRowPatch = {};
    if (patch.title !== undefined) {
      rowPatch.title = patch.title;
      changed = true;
    }
    if (patch.brief !== undefined) {
      rowPatch.brief = patch.brief;
      changed = true;
    }
    if (patch.activity !== undefined) {
      rowPatch.activity = patch.activity;
      changed = true;
    }
    if (patch.notifyOwner !== undefined) {
      rowPatch.notify_owner = patch.notifyOwner;
      changed = true;
    }
    if (!changed) return agent;
    const updated =
      Object.keys(rowPatch).length > 0 ? this.#updateAgentRow(agent.id, rowPatch) : agent;
    this.#events.emit("agent.updated", updated);
    return updated;
  }

  setActivity(agentId: string, activity: AgentActivity): SocietyAgent | null {
    const agent = this.getAgent(agentId);
    if (!agent) return null;
    if (agent.activity === activity) return agent;
    const updated = this.#updateAgentRow(agent.id, { activity });
    this.#events.emit("agent.updated", updated);
    return updated;
  }

  markSettledFromBridge(t3ThreadId: string, settled: boolean): SocietyAgent | null {
    const agent = this.findByThreadId(t3ThreadId);
    if (!agent) return null;
    if (!settled && !agent.settled && agent.activity !== "settled") return agent;
    const activity: AgentActivity = settled ? "settled" : "idle";
    if (agent.settled === settled && agent.activity === activity) return agent;
    const updated = this.#updateAgentRow(agent.id, { settled, activity });
    this.#events.emit("agent.updated", updated);
    return updated;
  }

  onThreadDeleted(t3ThreadId: string): void {
    const agent = this.findByThreadId(t3ThreadId);
    if (agent) this.#removeAgent(agent);
  }
}
