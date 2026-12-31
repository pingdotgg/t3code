import * as NodePath from "node:path";

import type { BridgeEvent, BridgeThread, T3Bridge } from "../bridge.ts";
import {
  feedText,
  isAgentRecipient,
  isMemoryScope,
  isNotifyHumanKind,
  normalizeHeadline,
  pickFallbackModel,
  REASONING_OPTION_IDS,
  type BridgeProviderModels,
  type MemoryScope,
  type MemorySourceType,
  type PrState,
  type RoleModelSelection,
  type RoleModelsConfig,
  type SocietyAgent,
  type SocietyRole,
  type SocietyStateSnapshot,
  type Todo,
  type TodoInput,
  type TodoPatch,
  type TodoView,
  type TurnStatus,
} from "../protocol/index.ts";
import { SocietyError } from "./errors.ts";
import { SocietyEventBus } from "./events.ts";
import { handleApiRequest, type ApiHttpRequest, type ApiHttpResponse } from "./httpApi.ts";
import { SocietyMailbox } from "./mailbox.ts";
import { handleMcpRequest, type McpHttpRequest, type McpHttpResponse } from "./mcp.ts";
import { MemoryEngine } from "./memory.ts";
import { RoleModelsManager } from "./models.ts";
import { NotificationManager } from "./notifications.ts";
import { ProcessesService } from "./processes.ts";
import { PromptStore } from "./prompt-store.ts";
import { buildAgentInstructions, type PlanTodoFacts } from "./prompts.ts";
import { SocietyRegistry } from "./registry.ts";
import { SocietyStore } from "./store.ts";
import { TodoManager, todoText, type TodoLiveContext } from "./todos.ts";
import { WatchManager } from "./watches.ts";

/**
 * The society's facade: owns every subsystem, wires T3's events into them, answers `/mcp/base`
 * tool calls and the desktop's `/api/society/*` requests, and assembles what a society chat is
 * told when it opens (instructions + its own bearer token for the MCP server).
 */

export interface ThreadInjection {
  readonly agent: SocietyAgent;
  readonly instructions: string;
  readonly mcpServer: {
    readonly name: "base";
    readonly url: string;
    readonly authorizationHeader: string;
  } | null;
}

export interface SocietyEngineOptions {
  readonly bridge: T3Bridge;
  readonly dbPath?: string | undefined;
  readonly bundledPromptsDir?: string | undefined;
  readonly enableDetachedDiscovery?: boolean | undefined;
  readonly unassignedSweepIntervalMs?: number | undefined;
}

/** What `spawn` accepts from a tool call or the API, before the registry's own input shape. */
export interface SpawnSpecialistInput {
  readonly brief: string;
  readonly title?: string | undefined;
  readonly project?: string | null | undefined;
  readonly model?: string | RoleModelSelection | null | undefined;
  readonly effort?: string | undefined;
  readonly workspace?: "root" | "worktree" | undefined;
  readonly todo?: string | boolean | undefined;
  readonly notify?: boolean | undefined;
}

export interface SpawnSpecialistResult {
  readonly agent: SocietyAgent;
  readonly todo: Todo | null;
}

const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const MEMORY_SOURCE_TYPES: readonly MemorySourceType[] = [
  "message",
  "turn",
  "inter_agent",
  "pr_merge",
  "todo_done",
  "note",
  "system",
];

function requireStringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new SocietyError("invalid_request", `\`${key}\` must be a string`);
  }
  return value;
}

function optionalStringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new SocietyError("invalid_request", `\`${key}\` must be a string`);
  }
  return value;
}

function optionalBooleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new SocietyError("invalid_request", `\`${key}\` must be a boolean`);
  }
  return value;
}

function optionalIntegerArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SocietyError("invalid_request", `\`${key}\` must be a number`);
  }
  return Math.trunc(value);
}

function requireIntegerArg(args: Record<string, unknown>, key: string): number {
  const value = optionalIntegerArg(args, key);
  if (value === undefined) throw new SocietyError("invalid_request", `\`${key}\` is required`);
  return value;
}

function projectArg(args: Record<string, unknown>, key: string): string | null | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new SocietyError("invalid_request", `\`${key}\` must be a string or null`);
  }
  return value;
}

function memoryScopeArg(args: Record<string, unknown>, key = "scope"): MemoryScope | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!isMemoryScope(value)) {
    throw new SocietyError("invalid_request", `Invalid memory scope: ${String(value)}`);
  }
  return value;
}

function workspaceArg(
  args: Record<string, unknown>,
  key = "workspace",
): "root" | "worktree" | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value !== "root" && value !== "worktree") {
    throw new SocietyError("invalid_request", `\`${key}\` must be "root" or "worktree"`);
  }
  return value;
}

function sourceTypeArg(
  args: Record<string, unknown>,
  key = "source_type",
): MemorySourceType | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(MEMORY_SOURCE_TYPES as readonly string[]).includes(value)) {
    throw new SocietyError(
      "invalid_request",
      `\`${key}\` must be one of ${MEMORY_SOURCE_TYPES.join(", ")}`,
    );
  }
  return value as MemorySourceType;
}

/** `todo` on spawn: a to-do id, `false` for no to-do, `true`/omitted for a tracking to-do. */
function todoOptOf(value: unknown): string | false | undefined {
  if (value === false) return false;
  if (typeof value === "string" && value.trim().length > 0) return value;
  return undefined;
}

function buildTodoPatch(body: Record<string, unknown>): TodoPatch {
  const patch: TodoPatch = {};
  if (body["title"] !== undefined) {
    if (typeof body["title"] !== "string") {
      throw new SocietyError("invalid_request", "`title` must be a string");
    }
    patch.title = body["title"];
  }
  if (body["body"] !== undefined) {
    if (typeof body["body"] !== "string") {
      throw new SocietyError("invalid_request", "`body` must be a string");
    }
    patch.body = body["body"];
  }
  if (body["project"] !== undefined) {
    const project = body["project"];
    if (project !== null && typeof project !== "string") {
      throw new SocietyError("invalid_request", "`project` must be a string or null");
    }
    patch.project = project;
  }
  if (body["state"] !== undefined) {
    if (body["state"] !== "open" && body["state"] !== "done") {
      throw new SocietyError("invalid_request", "`state` must be open or done");
    }
    patch.state = body["state"];
  }
  if (body["outcome"] !== undefined) {
    if (typeof body["outcome"] !== "string") {
      throw new SocietyError("invalid_request", "`outcome` must be a string");
    }
    patch.outcome = body["outcome"];
  }
  if (body["agent"] !== undefined) {
    const agent = body["agent"];
    if (agent !== null && typeof agent !== "string") {
      throw new SocietyError("invalid_request", "`agent` must be a string or null");
    }
    patch.agent = agent;
  }
  if (typeof body["touch"] === "boolean") patch.touch = body["touch"];
  if (typeof body["ask_master"] === "boolean") patch.ask_master = body["ask_master"];
  if (typeof body["no_finish"] === "boolean") patch.no_finish = body["no_finish"];
  if (body["undo_done"] === true) patch.undo_done = true;
  if (body["undo_assign"] === true) patch.undo_assign = true;
  return patch;
}

function parseModelString(
  value: string,
  fallbackProvider: string,
): { providerInstanceId: string; model: string } {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      providerInstanceId: trimmed.slice(0, slash).trim(),
      model: trimmed.slice(slash + 1).trim(),
    };
  }
  return { providerInstanceId: fallbackProvider, model: trimmed };
}

export class SocietyEngine {
  readonly bridge: T3Bridge;
  readonly store: SocietyStore;
  readonly events: SocietyEventBus;
  readonly models: RoleModelsManager;
  readonly registry: SocietyRegistry;
  readonly notifications: NotificationManager;
  readonly mailbox: SocietyMailbox;
  readonly watches: WatchManager;
  readonly memory: MemoryEngine;
  readonly prompts: PromptStore;
  readonly todos: TodoManager;
  readonly processes: ProcessesService;

  /** T3 threads with requests still waiting on a person. */
  readonly pendingRequestThreadIds = new Set<string>();
  /** Each agent's pull request while live, by T3 thread id (and by agent id when known). */
  readonly prStates = new Map<string, { url: string; state: PrState }>();
  /** Per-thread PR state keyed by URL, so only genuine transitions into `merged` fire completion. */
  readonly #prStatesByThread = new Map<string, Map<string, PrState>>();
  /** How each agent's last finished turn ended, by T3 thread id (and by agent id when known). */
  readonly lastTurnStatuses = new Map<string, TurnStatus>();
  /** Each agent's last finished turn's final text, by T3 thread id (and by agent id when known). */
  readonly lastTurnText = new Map<string, string>();

  #sweepIntervalMs: number;
  #unsubscribe: (() => void) | null = null;
  #bridgeEvents: Promise<void> = Promise.resolve();
  #sweepTimer: ReturnType<typeof setInterval> | null = null;
  #bootstrapped = false;

  constructor(options: SocietyEngineOptions) {
    this.bridge = options.bridge;
    const dbPath =
      options.dbPath ??
      (options.bridge.dataDir ? NodePath.join(options.bridge.dataDir, "society.db") : ":memory:");
    this.store = new SocietyStore(dbPath);
    this.events = new SocietyEventBus();
    this.models = new RoleModelsManager(this.store, this.bridge, this.events);
    this.registry = new SocietyRegistry(this.store, this.bridge, this.events, this.models);
    this.notifications = new NotificationManager(this.store, this.events, this.registry);
    this.mailbox = new SocietyMailbox(
      this.store,
      this.bridge,
      this.events,
      this.registry,
      this.notifications,
    );
    this.watches = new WatchManager(this.store, this.events, this.registry, this.mailbox);
    this.memory = new MemoryEngine(this.store, this.bridge, this.events, this.models);
    this.prompts = new PromptStore(this.store, this.events, {
      dataDir: this.bridge.dataDir,
      ...(options.bundledPromptsDir !== undefined ? { bundledDir: options.bundledPromptsDir } : {}),
      onAgentPromptWrite: (agentId, change) => {
        this.#onAgentPromptWrite(agentId, change.name, change.by, change.note);
      },
    });
    this.todos = new TodoManager(
      this.store,
      this.bridge,
      this.events,
      this.registry,
      this.mailbox,
      this.models,
    );
    this.processes = new ProcessesService(this.bridge, this.registry, {
      enableDetachedDiscovery: options.enableDetachedDiscovery,
    });
    const sweep = options.unassignedSweepIntervalMs;
    this.#sweepIntervalMs =
      sweep === undefined
        ? DEFAULT_SWEEP_INTERVAL_MS
        : Number.isFinite(sweep)
          ? Math.trunc(sweep)
          : 0;
  }

  async start(options?: { readonly bootstrapMaster?: boolean | undefined }): Promise<void> {
    if (this.#unsubscribe === null) {
      this.#unsubscribe = this.bridge.subscribe((event) => {
        this.#onBridgeEvent(event);
      });
    }
    if (this.#sweepTimer === null && this.#sweepIntervalMs > 0) {
      this.#sweepTimer = setInterval(() => {
        void this.#sweepUnassigned();
      }, this.#sweepIntervalMs);
      this.#sweepTimer.unref?.();
    }
    if (this.#bootstrapped) return;
    if (options?.bootstrapMaster === false) {
      await this.registry.syncProjects();
      await this.#hydrateFromThreads();
      return;
    }
    await this.registry.ensureMaster();
    await this.registry.syncProjects();
    await this.#hydrateFromThreads();
    this.#bootstrapped = true;
  }

  async #hydrateFromThreads(): Promise<void> {
    try {
      const threads = await this.bridge.listThreads();
      for (const thread of threads) {
        const entries =
          thread.pullRequests !== undefined && thread.pullRequests.length > 0
            ? thread.pullRequests
            : thread.prUrl && thread.prState
              ? [{ url: thread.prUrl, state: thread.prState }]
              : [];
        if (entries.length === 0) continue;
        let byUrl = this.#prStatesByThread.get(thread.id);
        if (!byUrl) {
          byUrl = new Map();
          this.#prStatesByThread.set(thread.id, byUrl);
        }
        for (const entry of entries) {
          byUrl.set(entry.url, entry.state);
        }
        const pr = this.#primaryPrOf(byUrl);
        if (pr !== null) {
          this.prStates.set(thread.id, pr);
          const agent = this.registry.findByThreadId(thread.id);
          if (agent) this.prStates.set(agent.id, pr);
        }
      }
    } catch {
      // Best-effort hydration: live events will still populate PR states.
    }
  }

  #primaryPrOf(
    byUrl: ReadonlyMap<string, PrState>,
    preferredUrl?: string,
  ): { url: string; state: PrState } | null {
    if (preferredUrl !== undefined) {
      const preferredState = byUrl.get(preferredUrl);
      if (preferredState === "open" || preferredState === "draft") {
        return { url: preferredUrl, state: preferredState };
      }
    }
    for (const [url, state] of byUrl.entries()) {
      if (state === "open" || state === "draft") return { url, state };
    }
    if (preferredUrl !== undefined) {
      const preferredState = byUrl.get(preferredUrl);
      if (preferredState !== undefined) return { url: preferredUrl, state: preferredState };
    }
    const first = byUrl.entries().next();
    return first.done ? null : { url: first.value[0], state: first.value[1] };
  }

  async #onPrMerged(threadId: string, agent: SocietyAgent | null, prUrl: string): Promise<void> {
    await this.todos.onPrMerged(threadId, prUrl);
    const content = `Pull request merged: ${prUrl}`;
    const author = agent?.address ?? "system";
    try {
      this.memory.appendLeaf({
        scope: "global",
        sourceType: "pr_merge",
        sourceRef: prUrl,
        author,
        content,
      });
      if (agent?.t3_project_id) {
        this.memory.appendLeaf({
          scope: `project:${agent.t3_project_id}`,
          sourceType: "pr_merge",
          sourceRef: prUrl,
          author,
          content,
        });
      }
    } catch {
      // Memory is best-effort.
    }
  }

  async stop(): Promise<void> {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    if (this.#sweepTimer !== null) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    await this.#drainBridgeEvents();
    await this.memory.awaitIdle();
    this.store.close();
    this.#bootstrapped = false;
  }

  /** Waits until every T3 event received so far has been handled and memory compaction is idle. */
  async flush(): Promise<void> {
    await this.#drainBridgeEvents();
    await this.memory.awaitIdle();
  }

  async #drainBridgeEvents(): Promise<void> {
    let current = this.#bridgeEvents;
    for (;;) {
      await current;
      if (this.#bridgeEvents === current) return;
      current = this.#bridgeEvents;
    }
  }

  async #sweepUnassigned(): Promise<void> {
    try {
      await this.todos.sweepUnassignedToMaster();
    } catch {
      // Best-effort maintenance: a failed sweep retries on the next tick.
    }
  }

  #onBridgeEvent(event: BridgeEvent): void {
    this.#bridgeEvents = this.#bridgeEvents
      .then(() => this.#handleBridgeEvent(event))
      .catch(() => {
        // A broken handler must never break the bridge subscription or the events after it.
      });
  }

  async #handleBridgeEvent(event: BridgeEvent): Promise<void> {
    switch (event.type) {
      case "turn.started": {
        const agent = this.registry.findByThreadId(event.threadId);
        if (agent) this.registry.setActivity(agent.id, "working");
        return;
      }
      case "turn.delta": {
        this.todos.upsertTurnFeedEntry(
          event.threadId,
          event.turnId,
          event.kind === "thought" ? "thought" : "said",
          event.text,
          event.ts,
        );
        return;
      }
      case "turn.completed": {
        this.todos.clearTurnFeedSlots(event.threadId, event.turnId);
        const agent = this.registry.findByThreadId(event.threadId);
        this.#rememberTurn(event.threadId, agent, event.status, event.finalText);
        if (!agent) return;
        this.registry.setActivity(agent.id, event.status === "failed" ? "error" : "idle");
        this.#appendMemoryForAgent(agent, {
          sourceType: "turn",
          sourceRef: event.turnId,
          content: event.finalText,
        });
        if (event.status === "failed") {
          const text = feedText(event.error ?? "The turn failed.");
          if (text) {
            this.todos.recordFeedEntry(event.threadId, {
              ts: event.ts,
              kind: "error",
              text,
            });
          }
          try {
            this.notifications.raiseSystemAttention({
              agentId: agent.id,
              threadId: event.threadId,
              kind: "error",
              headline: normalizeHeadline(event.error?.trim() || `${agent.address}'s turn failed`),
              turnId: event.turnId,
            });
          } catch {
            // Notifications are best-effort here; the failed turn itself is already recorded.
          }
        }
        await this.watches.onAgentIdle(agent.id, event.finalText);
        this.events.emit("turn.completed", {
          threadId: event.threadId,
          agentId: agent.id,
          turnId: event.turnId,
          status: event.status,
          finalText: event.finalText,
        });
        return;
      }
      case "request.pending": {
        this.pendingRequestThreadIds.add(event.threadId);
        const agent = this.registry.findByThreadId(event.threadId);
        if (!agent) return;
        this.registry.setActivity(agent.id, "waiting");
        try {
          this.notifications.raiseSystemAttention({
            agentId: agent.id,
            threadId: event.threadId,
            kind: "approval",
            headline: normalizeHeadline(
              event.summary.trim() || `${agent.address} is waiting for you`,
            ),
          });
        } catch {
          // See above: a failed notification must not break the event stream.
        }
        return;
      }
      case "request.resolved": {
        this.pendingRequestThreadIds.delete(event.threadId);
        this.notifications.dismissByThread(event.threadId, ["approval"]);
        const agent = this.registry.findByThreadId(event.threadId);
        if (agent && agent.activity === "waiting") {
          this.registry.setActivity(agent.id, "working");
        }
        return;
      }
      case "user.message": {
        const isHuman =
          (event.createdBy === undefined || event.createdBy === "user") &&
          (event.senderThreadId === undefined || event.senderThreadId === null);
        if (!isHuman) return;
        this.notifications.dismissByThread(event.threadId);
        const agent = this.registry.findByThreadId(event.threadId);
        if (agent) {
          this.#appendMemoryForAgent(agent, {
            sourceType: "message",
            sourceRef: event.messageId,
            author: "human",
            content: event.text,
            verbatim: true,
          });
        }
        const text = feedText(event.text);
        if (text) {
          this.todos.recordFeedEntry(event.threadId, {
            ts: event.ts,
            kind: "you",
            text,
          });
        }
        return;
      }
      case "pr.updated": {
        const agent = this.registry.findByThreadId(event.threadId);
        let byUrl = this.#prStatesByThread.get(event.threadId);
        if (!byUrl) {
          byUrl = new Map();
          this.#prStatesByThread.set(event.threadId, byUrl);
        }
        const previousState = byUrl.get(event.prUrl);
        byUrl.set(event.prUrl, event.prState);
        const pr = this.#primaryPrOf(byUrl, event.prUrl) ?? {
          url: event.prUrl,
          state: event.prState,
        };
        this.prStates.set(event.threadId, pr);
        if (agent) this.prStates.set(agent.id, pr);
        this.events.emit("pr.updated", {
          threadId: event.threadId,
          agentId: agent?.id ?? null,
          prUrl: event.prUrl,
          prState: event.prState,
        });
        if (event.prState === "merged" && previousState !== "merged") {
          await this.#onPrMerged(event.threadId, agent, event.prUrl);
        }
        return;
      }
      case "pr.synced": {
        const agent = this.registry.findByThreadId(event.threadId);
        const previousByUrl =
          this.#prStatesByThread.get(event.threadId) ?? new Map<string, PrState>();
        const nextByUrl = new Map<string, PrState>();
        for (const entry of event.pullRequests) {
          nextByUrl.set(entry.url, entry.state);
        }
        if (nextByUrl.size === 0) {
          this.#prStatesByThread.delete(event.threadId);
          this.prStates.delete(event.threadId);
          if (agent) this.prStates.delete(agent.id);
          this.events.emit("pr.updated", {
            threadId: event.threadId,
            agentId: agent?.id ?? null,
            prUrl: null,
            prState: null,
          });
          return;
        }
        this.#prStatesByThread.set(event.threadId, nextByUrl);
        const pr = this.#primaryPrOf(nextByUrl);
        if (pr !== null) {
          this.prStates.set(event.threadId, pr);
          if (agent) this.prStates.set(agent.id, pr);
        }
        const mergedUrls: string[] = [];
        let emitted = false;
        for (const [url, state] of nextByUrl.entries()) {
          const previousState = previousByUrl.get(url);
          if (previousState !== state) {
            this.events.emit("pr.updated", {
              threadId: event.threadId,
              agentId: agent?.id ?? null,
              prUrl: url,
              prState: state,
            });
            emitted = true;
          }
          if (state === "merged" && previousState !== "merged") {
            mergedUrls.push(url);
          }
        }
        const removedAny = [...previousByUrl.keys()].some((url) => !nextByUrl.has(url));
        if (!emitted && removedAny && pr !== null) {
          this.events.emit("pr.updated", {
            threadId: event.threadId,
            agentId: agent?.id ?? null,
            prUrl: pr.url,
            prState: pr.state,
          });
        }
        for (const url of mergedUrls) {
          await this.#onPrMerged(event.threadId, agent, url);
        }
        return;
      }
      case "pr.cleared": {
        const agent = this.registry.findByThreadId(event.threadId);
        this.#prStatesByThread.delete(event.threadId);
        this.prStates.delete(event.threadId);
        if (agent) this.prStates.delete(agent.id);
        this.events.emit("pr.updated", {
          threadId: event.threadId,
          agentId: agent?.id ?? null,
          prUrl: null,
          prState: null,
        });
        return;
      }
      case "project.created": {
        await this.registry.ensureProject(event.project);
        return;
      }
      case "project.updated": {
        this.registry.onProjectUpdated(event);
        return;
      }
      case "project.deleted": {
        this.registry.onProjectDeleted(event.projectId);
        return;
      }
      case "thread.settled": {
        this.registry.markSettledFromBridge(event.threadId, event.settled);
        return;
      }
      case "thread.deleted": {
        this.registry.onThreadDeleted(event.threadId);
        return;
      }
    }
  }

  #rememberTurn(
    threadId: string,
    agent: SocietyAgent | null,
    status: TurnStatus,
    finalText: string,
  ): void {
    this.lastTurnStatuses.set(threadId, status);
    this.lastTurnText.set(threadId, finalText);
    if (agent) {
      this.lastTurnStatuses.set(agent.id, status);
      this.lastTurnText.set(agent.id, finalText);
    }
  }

  /**
   * Resolves `global`, `project:<t3_project_id>`, or `project:<slug>` into the canonical stored
   * memory scope so agents can name projects by slug while storage stays keyed by T3 project id.
   */
  resolveMemoryScope(raw: string): MemoryScope {
    if (raw === "global") return "global";
    if (!isMemoryScope(raw)) {
      throw new SocietyError("invalid_request", `Invalid memory scope: ${raw}`);
    }
    const ref = raw.slice("project:".length);
    const project = this.registry.getProject(ref);
    return project ? `project:${project.t3_project_id}` : raw;
  }

  #resolveMemoryScopeArg(args: Record<string, unknown>, key = "scope"): MemoryScope | undefined {
    const raw = memoryScopeArg(args, key);
    return raw === undefined ? undefined : this.resolveMemoryScope(raw);
  }
  #memoryScopeOf(agent: SocietyAgent): MemoryScope | null {
    if (agent.kind === "master") return "global";
    if (agent.t3_project_id) return `project:${agent.t3_project_id}`;
    return null;
  }

  #appendMemoryForAgent(
    agent: SocietyAgent,
    input: {
      readonly sourceType: MemorySourceType;
      readonly sourceRef: string | null;
      readonly content: string;
      readonly author?: string;
      readonly verbatim?: boolean;
    },
  ): void {
    const scope = this.#memoryScopeOf(agent);
    if (scope === null) return;
    const content = input.verbatim === true ? input.content : input.content.trim();
    if (content.trim().length === 0) return;
    try {
      this.memory.appendLeaf({
        scope,
        sourceType: input.sourceType,
        sourceRef: input.sourceRef,
        author: input.author ?? agent.address,
        content,
      });
    } catch {
      // Memory is best-effort: a failed note must not break turn handling.
    }
  }

  #onAgentPromptWrite(agentId: string, promptName: string, by: string, note: string): void {
    const agent = this.registry.getAgent(agentId);
    if (!agent) return;
    try {
      this.notifications.raiseSystemAttention({
        agentId: agent.id,
        threadId: agent.t3_thread_id,
        kind: "system",
        headline: normalizeHeadline(
          `Prompt "${promptName}" changed by ${by}: ${note || "no note"}`,
        ),
      });
    } catch {
      // A failed notification must not undo the prompt change.
    }
  }

  async getThreadInjection(t3ThreadId: string): Promise<ThreadInjection | null> {
    const agent = this.registry.findByThreadId(t3ThreadId);
    if (!agent || agent.settled) return null;

    const promptVariables = await this.models.formatPromptVariables();
    const projects = this.registry.listProjects();
    const project = agent.t3_project_id ? this.registry.getProject(agent.t3_project_id) : null;
    const thread: BridgeThread | null = await this.bridge.getThread(t3ThreadId);

    let memoryView: string | null = null;
    if (agent.kind === "master") {
      memoryView = this.memory.renderForMaster(projects);
    } else if (agent.kind === "project" && agent.t3_project_id) {
      memoryView = this.memory.renderForProject(agent.t3_project_id);
    }

    const parent = agent.parent_id ? this.registry.getAgent(agent.parent_id) : null;
    const planTodo = this.#planTodoFacts(agent);
    const linkedTodo =
      agent.kind === "specialist"
        ? (this.todos.list({ state: "active" }).find((todo) => todo.agent_id === agent.id) ?? null)
        : null;
    const fromTodo = linkedTodo !== null && !linkedTodo.tracked;

    const cwd = thread?.worktreePath ?? thread?.cwd ?? project?.root_path ?? "";
    const branch = thread?.branch ?? null;
    const isWorktree = thread?.worktreePath !== null && thread?.worktreePath !== undefined;
    const hasProjectAgent = project
      ? this.registry.findProjectAgent(project.t3_project_id) !== null
      : false;

    const instructions = buildAgentInstructions(this.prompts, {
      agent,
      parentAddress: parent?.address ?? null,
      project,
      cwd,
      branch,
      isWorktree,
      hasProjectAgent,
      fromTodo,
      planTodo,
      promptVariables,
      memoryView,
    });

    const token = this.registry.ensureToken(agent.id);
    const mcpUrl = this.bridge.mcpBaseUrl();
    return {
      agent,
      instructions,
      mcpServer: mcpUrl
        ? { name: "base", url: mcpUrl, authorizationHeader: `Bearer ${token}` }
        : null,
    };
  }

  #planTodoFacts(agent: SocietyAgent): PlanTodoFacts | null {
    if (!agent.plan_todo_id) return null;
    const todo = this.todos.get(agent.plan_todo_id);
    if (!todo) return null;
    const project = todo.t3_project_id ? this.registry.getProject(todo.t3_project_id) : null;
    const projectAgent = todo.t3_project_id
      ? this.registry.findProjectAgent(todo.t3_project_id)
      : null;
    return {
      id: todo.id,
      state: todo.state,
      text: todoText(todo),
      project: project?.slug ?? null,
      projectAgent: projectAgent?.address ?? null,
    };
  }

  /**
   * Turns `model` (`provider/model` or a bare model name) and `effort` into a selection, falling
   * back to `baseOverride` (when provided) or the specialist role's default provider. `undefined`
   * when neither was given.
   */
  async resolveModelSelection(
    model?: string,
    effort?: string,
    baseOverride?: RoleModelSelection | null,
  ): Promise<RoleModelSelection | null | undefined> {
    if (model === undefined && effort === undefined) return undefined;
    const base =
      baseOverride !== undefined ? baseOverride : await this.models.resolve("specialist");
    const needsCatalog =
      effort !== undefined ||
      base === null ||
      (model !== undefined && !model.includes("/") && base.providerInstanceId.length === 0);
    let availableModels: BridgeProviderModels[] = [];
    if (needsCatalog) {
      try {
        availableModels = await this.bridge.listAvailableModels();
      } catch {
        availableModels = [];
      }
    }
    const effectiveBase = base ?? pickFallbackModel(availableModels);
    if (model === undefined && effectiveBase === null) return undefined;

    let fallbackProvider = effectiveBase?.providerInstanceId ?? "";
    if (model !== undefined && !model.includes("/") && base === null) {
      const bare = model.trim();
      const matchingProvider =
        availableModels.find(
          (provider) =>
            provider.available && provider.models.some((candidate) => candidate.slug === bare),
        ) ??
        availableModels.find((provider) =>
          provider.models.some((candidate) => candidate.slug === bare),
        );
      if (matchingProvider !== undefined) {
        fallbackProvider = matchingProvider.providerInstanceId;
      }
    }

    const parsed =
      model !== undefined
        ? parseModelString(model, fallbackProvider)
        : {
            providerInstanceId: fallbackProvider,
            model: effectiveBase?.model ?? "",
          };
    if (parsed.model.length === 0) return null;

    const sameAsBase =
      effectiveBase !== null &&
      parsed.providerInstanceId === effectiveBase.providerInstanceId &&
      parsed.model === effectiveBase.model;
    const options: Record<string, unknown> =
      sameAsBase && effectiveBase.options ? { ...effectiveBase.options } : {};
    if (effort !== undefined) {
      const provider = availableModels.find(
        (candidate) => candidate.providerInstanceId === parsed.providerInstanceId,
      );
      const info = provider?.models.find((candidate) => candidate.slug === parsed.model);
      const effortOptionId = info?.effortOptionId ?? "effort";
      for (const key of REASONING_OPTION_IDS) delete options[key];
      options[effortOptionId] = effort;
    }
    return {
      providerInstanceId: parsed.providerInstanceId,
      model: parsed.model,
      ...(Object.keys(options).length > 0 ? { options } : {}),
    };
  }

  /**
   * Resolves a model/effort update for an existing agent using its thread's current model
   * selection as the base, so effort-only updates keep the agent's current provider and model.
   */
  async resolveAgentModelSelection(
    agentRef: string,
    model?: string,
    effort?: string,
  ): Promise<RoleModelSelection | null | undefined> {
    if (model === undefined && effort === undefined) return undefined;
    const agent = this.registry.requireAgent(agentRef);
    const thread = await this.bridge.getThread(agent.t3_thread_id);
    const roleForAgent: SocietyRole =
      agent.kind === "master"
        ? "master"
        : agent.kind === "project"
          ? "project"
          : agent.plan_todo_id !== null
            ? "plan"
            : "specialist";
    const base = thread?.modelSelection ?? (await this.models.resolve(roleForAgent));
    return this.resolveModelSelection(model, effort, base);
  }

  /**
   * Saves per-role model overrides and reconciles idle persistent (`master` / `project`) agents
   * so changes take effect on existing persistent chats immediately.
   */
  async updateRoleModels(patch: RoleModelsConfig): Promise<{
    roleModels: RoleModelsConfig;
    updatedAgents: string[];
    busyAgents: string[];
    failedAgents?: Array<{ agent: string; error: string }>;
  }> {
    const roleModels = this.models.updateConfig(patch);
    const updatedAgents: string[] = [];
    const busyAgents: string[] = [];
    const failedAgents: Array<{ agent: string; error: string }> = [];

    const reconcileRole = async (role: "master" | "project", targets: SocietyAgent[]) => {
      if (targets.length === 0) return;
      let nextModel = await this.models.resolve(role);
      if (nextModel === null) {
        try {
          nextModel = pickFallbackModel(await this.bridge.listAvailableModels());
        } catch {
          nextModel = null;
        }
      }
      if (nextModel === null) return;
      for (const agent of targets) {
        if (agent.settled) continue;
        if (agent.activity === "working" || agent.activity === "waiting") {
          busyAgents.push(agent.address);
          continue;
        }
        try {
          await this.registry.updateAgent(agent.id, { model: nextModel });
          updatedAgents.push(agent.address);
        } catch (error) {
          failedAgents.push({
            agent: agent.address,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };

    if ("master" in patch) {
      const master = this.registry.findMaster();
      await reconcileRole("master", master ? [master] : []);
    }
    if ("project" in patch) {
      const projectAgents = this.registry
        .listAgents({ includeSettled: false })
        .filter((agent) => agent.kind === "project");
      await reconcileRole("project", projectAgents);
    }

    return {
      roleModels,
      updatedAgents,
      busyAgents,
      ...(failedAgents.length > 0 ? { failedAgents } : {}),
    };
  }

  async spawnSpecialist(
    callerId: string | null,
    input: SpawnSpecialistInput,
  ): Promise<SpawnSpecialistResult> {
    if (typeof input.brief !== "string" || input.brief.trim().length === 0) {
      throw new SocietyError("invalid_request", "A specialist needs a brief");
    }
    const todoOpt = todoOptOf(input.todo);
    if (typeof todoOpt === "string" && todoOpt.trim() !== "") {
      // Validate the referenced to-do before launching a thread so invalid IDs never orphan work.
      this.todos.require(todoOpt);
    }
    let selection: RoleModelSelection | null | undefined;
    if (typeof input.model === "string") {
      selection = await this.resolveModelSelection(input.model, input.effort);
    } else if (input.model !== undefined) {
      selection = input.model;
    } else if (input.effort !== undefined) {
      selection = await this.resolveModelSelection(undefined, input.effort);
    }
    const agent = await this.registry.spawn(callerId, {
      brief: input.brief,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.project !== undefined ? { project: input.project } : {}),
      ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
      ...(selection !== undefined ? { model: selection } : {}),
      ...(input.notify !== undefined ? { notify: input.notify } : {}),
    });
    const todo = this.todos.trackSpawnedAgent(agent, input.brief, todoOpt);
    return { agent, todo };
  }

  async callTool(
    callerAgentId: string,
    name: string,
    rawArgs: Record<string, unknown>,
  ): Promise<unknown> {
    const caller = this.registry.requireAgent(callerAgentId);
    const args = rawArgs;

    switch (name) {
      case "list_agents": {
        const includeSettled = optionalBooleanArg(args, "include_settled") ?? true;
        const agents = this.registry.listAgents({ includeSettled });
        return { agents: agents.map((agent) => this.registry.summary(agent)) };
      }

      case "read_agent": {
        const target = this.registry.requireAgent(requireStringArg(args, "agent"));
        const status =
          this.lastTurnStatuses.get(target.id) ??
          this.lastTurnStatuses.get(target.t3_thread_id) ??
          null;
        const finalText =
          this.lastTurnText.get(target.id) ?? this.lastTurnText.get(target.t3_thread_id) ?? null;
        const pr = this.prStates.get(target.id) ?? this.prStates.get(target.t3_thread_id) ?? null;
        const out: Record<string, unknown> = {
          agent: { ...this.registry.summary(target), brief: target.brief },
          last_turn:
            status !== null || finalText !== null ? { status, final_text: finalText } : null,
          pr: pr ?? null,
        };
        if (optionalBooleanArg(args, "transcript") === true) {
          out["transcript"] = await this.bridge.readThreadMessages(target.t3_thread_id);
        }
        return out;
      }

      case "send": {
        const to = requireStringArg(args, "to");
        const body = requireStringArg(args, "body");
        const replyTo = optionalStringArg(args, "reply_to");
        if (!isAgentRecipient(to)) {
          const reason =
            to === "human" || to === "system"
              ? `send is agent-to-agent only: ${JSON.stringify(to)} is not a recipient. Write your answer as your normal chat reply and call notify_human({ kind, headline }) to alert the user.`
              : `Not an agent address or agt_ id: ${JSON.stringify(to)}`;
          throw new SocietyError("invalid_request", reason);
        }
        const message = await this.mailbox.send(caller.id, {
          to,
          body,
          ...(replyTo !== undefined ? { reply_to: replyTo } : {}),
        });
        return { message };
      }

      case "notify_human": {
        const kind = requireStringArg(args, "kind");
        if (!isNotifyHumanKind(kind)) {
          throw new SocietyError(
            "invalid_request",
            `\`kind\` must be one of decision, blocked, done, fyi (got ${JSON.stringify(kind)})`,
          );
        }
        const headline = requireStringArg(args, "headline");
        const notification = this.notifications.notifyHuman(caller.id, { kind, headline });
        return { notification };
      }

      case "spawn": {
        const brief = requireStringArg(args, "brief");
        const title = optionalStringArg(args, "title");
        const project = projectArg(args, "project");
        const model = optionalStringArg(args, "model");
        const effort = optionalStringArg(args, "effort");
        const workspace = workspaceArg(args);
        const notify = optionalBooleanArg(args, "notify");
        const todoArg = args["todo"];
        if (todoArg !== undefined && typeof todoArg !== "string" && typeof todoArg !== "boolean") {
          throw new SocietyError("invalid_request", "`todo` must be a to-do id or a boolean");
        }
        const result = await this.spawnSpecialist(caller.id, {
          brief,
          ...(title !== undefined ? { title } : {}),
          ...(project !== undefined ? { project } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
          ...(todoArg !== undefined ? { todo: todoArg as string | boolean } : {}),
          ...(notify !== undefined ? { notify } : {}),
        });
        return {
          agent: this.registry.summary(result.agent),
          todo: result.todo ? this.todos.view(result.todo, this.liveContext()) : null,
        };
      }

      case "watch": {
        const target = this.registry.requireAgent(requireStringArg(args, "agent"));
        const watches = this.watches.watch(caller.id, [target.id]);
        return { watches };
      }

      case "update_agent": {
        const ref = requireStringArg(args, "agent");
        const title = optionalStringArg(args, "title");
        const modelArg = optionalStringArg(args, "model");
        const effortArg = optionalStringArg(args, "effort");
        const notify = optionalBooleanArg(args, "notify");
        const selection =
          modelArg !== undefined || effortArg !== undefined
            ? await this.resolveAgentModelSelection(ref, modelArg, effortArg)
            : undefined;
        const updated = await this.registry.updateAgent(ref, {
          ...(title !== undefined ? { title } : {}),
          ...(selection !== undefined && selection !== null ? { model: selection } : {}),
          ...(notify !== undefined ? { notifyOwner: notify } : {}),
        });
        return { agent: this.registry.summary(updated) };
      }

      case "stop": {
        const ref = requireStringArg(args, "agent");
        const stopped = await this.registry.stop(ref);
        return { agent: this.registry.summary(stopped) };
      }

      case "settle":
      case "archive": {
        const ref = requireStringArg(args, "agent");
        const target = this.registry.requireAgent(ref);
        const settled = await this.registry.settle(ref, true, {
          byOwnAgent: target.id === caller.id,
        });
        return { agent: this.registry.summary(settled) };
      }

      case "memory_zoom": {
        const nodeId = requireIntegerArg(args, "node_id");
        const depth = optionalIntegerArg(args, "depth");
        this.#resolveMemoryScopeArg(args);
        return this.memory.zoom(nodeId, depth);
      }

      case "memory_view": {
        const scope = this.#resolveMemoryScopeArg(args) ?? "global";
        const maxTokens = optionalIntegerArg(args, "max_tokens");
        const bounded = this.memory.view(scope, maxTokens);
        const tree = this.memory.getTree(scope);
        // Only top-level roots (`O(log N)`) plus the bounded logarithmic outline: never dump the whole DB.
        const shallowRoots = tree.roots.map((root) => ({
          id: root.id,
          scope: root.scope,
          level: root.level,
          left_id: root.left_id,
          right_id: root.right_id,
          leaf_id: root.leaf_id,
          parent_id: root.parent_id,
          summary: root.summary,
          span_start: root.span_start,
          span_end: root.span_end,
          created_at: root.created_at,
        }));
        return {
          scope: bounded.scope,
          totalLeaves: bounded.totalLeaves,
          totalNodes: bounded.totalNodes,
          uncompactedLeaves: tree.uncompactedLeaves,
          roots: shallowRoots,
          rendered: bounded.view,
        };
      }

      case "memory_search": {
        const query = requireStringArg(args, "query");
        const scope = this.#resolveMemoryScopeArg(args);
        const limit = optionalIntegerArg(args, "limit");
        const hits = this.memory.search(query, scope, limit);
        return { hits };
      }

      case "memory_note": {
        const content = optionalStringArg(args, "content") ?? optionalStringArg(args, "text");
        if (content === undefined) {
          throw new SocietyError("invalid_request", "`content` must be a string");
        }
        const scope = this.#resolveMemoryScopeArg(args) ?? "global";
        const sourceType = sourceTypeArg(args) ?? "note";
        const leaf = this.memory.appendLeaf({
          scope,
          sourceType,
          author: caller.address,
          content,
        });
        return { leaf };
      }

      case "add_todo": {
        const title = requireStringArg(args, "title");
        const body = optionalStringArg(args, "body");
        const project = projectArg(args, "project");
        const input: TodoInput = {
          title,
          ...(body !== undefined ? { body } : {}),
          ...(project !== undefined ? { project } : {}),
        };
        const todo = this.todos.add(input, caller.address);
        return { todo: this.todos.view(todo, this.liveContext()) };
      }

      case "list_todos": {
        const stateArg = args["state"];
        if (
          stateArg !== undefined &&
          stateArg !== "open" &&
          stateArg !== "active" &&
          stateArg !== "done" &&
          stateArg !== "all"
        ) {
          throw new SocietyError("invalid_request", "`state` must be open, active, done or all");
        }
        const project = optionalStringArg(args, "project");
        const unassigned = optionalBooleanArg(args, "unassigned");
        const todos = this.todos.list({
          ...(stateArg !== undefined ? { state: stateArg } : {}),
          ...(project !== undefined ? { project } : {}),
          ...(unassigned !== undefined ? { unassigned } : {}),
        });
        const ctx = this.liveContext();
        return { todos: todos.map((todo) => this.todos.view(todo, ctx)) };
      }

      case "update_todo": {
        const id = requireStringArg(args, "id");
        const patch = buildTodoPatch(args);
        const updated = this.todos.update(id, patch, caller.address);
        return { todo: this.todos.view(updated, this.liveContext()) };
      }

      case "start_todo": {
        const id = requireStringArg(args, "id");
        const via = args["via"];
        if (via !== undefined && via !== "owner" && via !== "direct") {
          throw new SocietyError("invalid_request", "`via` must be owner or direct");
        }
        const agentRef = optionalStringArg(args, "agent");
        const started = await this.todos.start(
          id,
          {
            ...(via !== undefined ? { via } : {}),
            ...(agentRef !== undefined ? { agent: agentRef } : {}),
          },
          caller.address,
        );
        return {
          todo: this.todos.view(started.todo, this.liveContext()),
          ...(started.agent ? { agent: this.registry.summary(started.agent) } : {}),
          ...(started.message ? { message: started.message } : {}),
        };
      }

      case "remove_todo": {
        const id = requireStringArg(args, "id");
        return this.todos.remove(id, caller.address);
      }

      case "read_prompt": {
        return this.prompts.get(requireStringArg(args, "name"));
      }

      case "write_prompt": {
        const name = requireStringArg(args, "name");
        const text = requireStringArg(args, "text");
        const note = requireStringArg(args, "note").trim();
        if (note.length === 0) {
          throw new SocietyError(
            "invalid_request",
            "A prompt change needs a note saying what changed and why",
          );
        }
        const change = this.prompts.set(name, text, caller.address, note, caller.id);
        return {
          name,
          change_id: change?.id ?? null,
          changed: change !== null,
          change,
        };
      }

      default:
        throw new SocietyError("not_found", `No tool ${JSON.stringify(name)}`);
    }
  }

  liveContext(): TodoLiveContext {
    const prStates: Record<string, { url: string; state: PrState }> = {};
    for (const [key, value] of this.prStates) prStates[key] = value;
    const lastTurnStatuses: Record<string, TurnStatus> = {};
    for (const [key, value] of this.lastTurnStatuses) lastTurnStatuses[key] = value;
    return {
      pendingRequestThreadIds: this.pendingRequestThreadIds,
      prStates,
      lastTurnStatuses,
    };
  }

  async getStateSnapshot(): Promise<SocietyStateSnapshot> {
    const [defaultModel, availableModels, processes] = await Promise.all([
      this.bridge.getDefaultModel(),
      this.bridge.listAvailableModels(),
      this.processes.list(),
    ]);
    const ctx = this.liveContext();
    const todos: TodoView[] = this.todos
      .list({ state: "all" })
      .map((todo) => this.todos.view(todo, ctx));
    return {
      master: this.registry.findMaster(),
      projects: this.registry.listProjects(),
      agents: this.registry.listAgents(),
      notifications: this.notifications.listActive(),
      todos,
      doneTotal: this.todos.doneTotal(),
      heldMessages: this.mailbox.listHeld(),
      processes,
      prompts: this.prompts.list(),
      roleModels: this.models.getConfig(),
      defaultModel,
      availableModels,
      pendingRequestThreadIds: [...this.pendingRequestThreadIds],
      prStates: Object.fromEntries(this.prStates),
      lastTurnStatuses: Object.fromEntries(this.lastTurnStatuses),
    };
  }

  async handleMcpRequest(req: McpHttpRequest): Promise<McpHttpResponse> {
    return handleMcpRequest(this, req);
  }

  async handleApiRequest(req: ApiHttpRequest): Promise<ApiHttpResponse> {
    return handleApiRequest(this, req);
  }
}

export function createSocietyEngine(options: SocietyEngineOptions): SocietyEngine {
  return new SocietyEngine(options);
}
