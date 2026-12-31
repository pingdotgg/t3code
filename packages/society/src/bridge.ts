import type {
  BridgeProviderModels,
  PrState,
  RoleModelSelection,
  SocietyProcess,
} from "./protocol/index.ts";

/**
 * The single seam between the society core and T3 Code.
 *
 * Everything in `packages/society` talks to T3 through {@link T3Bridge} and never imports a T3
 * module, so upstream T3 changes touch only the adapter that implements this interface. The
 * society speaks in T3's own ids (`threadId`, `projectId`) and keeps its own rows keyed by them.
 */

/** A T3 project as the society sees it: the folder its threads work in. */
export interface BridgeProject {
  id: string;
  title: string;
  /** The project's folder on disk. */
  workspaceRoot: string;
  isGit?: boolean;
  createdAt?: string;
}

/** A T3 thread as the society sees it: where it works, which model it runs and its PR. */
export interface BridgeThread {
  id: string;
  projectId: string | null;
  title: string;
  /** The folder the thread runs in. */
  cwd: string | null;
  branch: string | null;
  worktreePath: string | null;
  /** Settled threads sit in T3's bottom drawer; the society's replacement for `archived`. */
  settled: boolean;
  modelSelection: RoleModelSelection | null;
  prUrl?: string | null;
  prState?: PrState | null;
  pullRequests?: ReadonlyArray<{ readonly url: string; readonly state: PrState }>;
  updatedAt: string;
}

/** One line of a thread's transcript, for reading state back when society.db is empty. */
export interface BridgeTranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: string;
}

/** Where a new thread works: the project root, or a fresh git worktree cut from a ref. */
export type BridgeWorkspaceStrategy =
  | { type: "root"; branch?: string }
  | { type: "worktree"; baseRef?: string; branch?: string };

/** Everything needed to launch a thread: the same shape T3's own launch takes. */
export interface BridgeLaunchThreadInput {
  projectId: string | null;
  title: string;
  workspaceStrategy?: BridgeWorkspaceStrategy;
  modelSelection?: RoleModelSelection | null;
  initialMessage?: string;
  metadata?: Record<string, string>;
}

/** Events T3 emits that the society reacts to (or replays in tests). */
export type BridgeEvent =
  | { type: "turn.started"; threadId: string; turnId: string; ts: string }
  | {
      type: "turn.delta";
      threadId: string;
      turnId: string;
      kind: "text" | "thought";
      text: string;
      ts: string;
    }
  | {
      type: "turn.completed";
      threadId: string;
      turnId: string;
      finalText: string;
      status: "completed" | "failed" | "interrupted";
      error?: string;
      ts: string;
    }
  | { type: "request.pending"; threadId: string; requestId: string; summary: string; ts: string }
  | { type: "request.resolved"; threadId: string; requestId: string; ts: string }
  | {
      type: "user.message";
      threadId: string;
      messageId: string;
      text: string;
      createdBy?: "user" | "agent" | "system";
      senderThreadId?: string | null;
      ts: string;
    }
  | { type: "pr.updated"; threadId: string; prUrl: string; prState: PrState; ts: string }
  | {
      type: "pr.synced";
      threadId: string;
      pullRequests: ReadonlyArray<{ readonly url: string; readonly state: PrState }>;
      ts: string;
    }
  | { type: "pr.cleared"; threadId: string; ts: string }
  | { type: "project.created"; project: BridgeProject; ts: string }
  | {
      type: "project.updated";
      projectId: string;
      title?: string;
      workspaceRoot?: string;
      isGit?: boolean;
      ts: string;
    }
  | { type: "project.deleted"; projectId: string; ts: string }
  | { type: "thread.settled"; threadId: string; settled: boolean; ts: string }
  | { type: "thread.deleted"; threadId: string; ts: string };

/** A message sent into a thread: steering interrupts the current turn, queue waits for it. */
export interface BridgeSendTurnInput {
  threadId: string;
  text: string;
  delivery: "steer" | "queue";
  /** The society thread that sent it, when another agent did; absent for the person. */
  senderThreadId?: string;
}

/** One-shot completion on a fast model (memory compaction, summaries). */
export interface BridgeCompleteFastInput {
  system: string;
  prompt: string;
  model?: RoleModelSelection | null;
  maxTokens?: number;
}

export interface T3Bridge {
  /** Where society.db lives; T3's own database is never touched. */
  readonly dataDir: string;

  /** The loopback URL of `/mcp/base`, or null when the server has not mounted it. */
  mcpBaseUrl(): string | null;

  listProjects(): Promise<BridgeProject[]>;
  getProject(projectId: string): Promise<BridgeProject | null>;

  listThreads(): Promise<BridgeThread[]>;
  getThread(threadId: string): Promise<BridgeThread | null>;
  readThreadMessages(threadId: string, opts?: { limit?: number }): Promise<BridgeTranscriptEntry[]>;

  launchThread(input: BridgeLaunchThreadInput): Promise<BridgeThread>;
  sendTurn(input: BridgeSendTurnInput): Promise<void>;
  interruptThread(threadId: string): Promise<void>;
  settleThread(
    threadId: string,
    settled: boolean,
    options?: { readonly byOwnAgent?: boolean | undefined },
  ): Promise<{ readonly deferred?: boolean } | void>;
  updateThreadModel(threadId: string, model: RoleModelSelection): Promise<void>;

  getDefaultModel(): Promise<RoleModelSelection | null>;
  listAvailableModels(): Promise<BridgeProviderModels[]>;

  listProcesses(): Promise<SocietyProcess[]>;
  /** Stop one running command/terminal/subagent; false when it was already gone. */
  stopProcess(processId: string): Promise<boolean>;

  /** A quick one-shot completion on a cheap model. */
  completeFast(input: BridgeCompleteFastInput): Promise<string>;

  /** Subscribe to T3 events; the returned function unsubscribes. */
  subscribe(listener: (event: BridgeEvent) => void): () => void;
}

/** What a test can configure on {@link FakeT3Bridge}. */
export interface FakeT3BridgeOptions {
  dataDir?: string;
  /** Defaults to a loopback placeholder; pass null to simulate a server without `/mcp/base`. */
  mcpBaseUrl?: string | null;
  defaultModel?: RoleModelSelection | null;
  availableModels?: BridgeProviderModels[];
  /** Clock for event and entry timestamps; tests may pin it for stable snapshots. */
  now?: () => string;
}

/** What {@link FakeT3Bridge.setCompleteFastHandler} accepts. */
export type FakeCompleteFastHandler = (input: BridgeCompleteFastInput) => string | Promise<string>;

/**
 * An in-memory {@link T3Bridge} for fast offline unit and E2E tests: no T3 server, no disk, no
 * network. Tests drive T3's side with the `emit*`, `completeTurn`, `mergePr` and `updatePr`
 * helpers, and inspect what the society asked for in `sentTurns`, `interruptedThreadIds` and
 * `settledChanges`.
 */
export class FakeT3Bridge implements T3Bridge {
  readonly dataDir: string;

  readonly projects = new Map<string, BridgeProject>();
  readonly threads = new Map<string, BridgeThread>();
  readonly transcripts = new Map<string, BridgeTranscriptEntry[]>();
  /** Every `sendTurn` call, in order. */
  readonly sentTurns: BridgeSendTurnInput[] = [];
  /** Every thread `interruptThread` was called on, in order. */
  readonly interruptedThreadIds: string[] = [];
  /** Every `settleThread` call, in order. */
  readonly settledChanges: Array<{ threadId: string; settled: boolean }> = [];

  processes: SocietyProcess[] = [];
  defaultModel: RoleModelSelection | null = null;
  availableModels: BridgeProviderModels[] = [];

  readonly #mcpBaseUrl: string | null;
  readonly #clock: () => string;
  readonly #listeners = new Set<(event: BridgeEvent) => void>();
  readonly #counters = new Map<string, number>();
  readonly #activeTurns = new Map<string, string>();
  #completeFastHandler: FakeCompleteFastHandler | null = null;

  constructor(options: FakeT3BridgeOptions = {}) {
    this.dataDir = options.dataDir ?? "";
    this.#mcpBaseUrl =
      options.mcpBaseUrl !== undefined ? options.mcpBaseUrl : "http://127.0.0.1:0/mcp/base";
    this.defaultModel = options.defaultModel ?? null;
    this.availableModels = [...(options.availableModels ?? [])];
    this.#clock = options.now ?? (() => new Date().toISOString());
  }

  mcpBaseUrl(): string | null {
    return this.#mcpBaseUrl;
  }

  async listProjects(): Promise<BridgeProject[]> {
    return [...this.projects.values()].map((project) => ({ ...project }));
  }

  async getProject(projectId: string): Promise<BridgeProject | null> {
    const project = this.projects.get(projectId);
    return project ? { ...project } : null;
  }

  async listThreads(): Promise<BridgeThread[]> {
    return [...this.threads.values()].map((thread) => ({ ...thread }));
  }

  async getThread(threadId: string): Promise<BridgeThread | null> {
    const thread = this.threads.get(threadId);
    return thread ? { ...thread } : null;
  }

  async readThreadMessages(
    threadId: string,
    opts?: { limit?: number },
  ): Promise<BridgeTranscriptEntry[]> {
    const all = this.transcripts.get(threadId) ?? [];
    const limit = opts?.limit;
    const entries =
      limit !== undefined && limit >= 0 && limit < all.length ? all.slice(all.length - limit) : all;
    return entries.map((entry) => ({ ...entry }));
  }

  async launchThread(input: BridgeLaunchThreadInput): Promise<BridgeThread> {
    const id = this.#nextId("thr");
    const ts = this.#now();
    const project = input.projectId !== null ? this.projects.get(input.projectId) : undefined;
    const cwd = project?.workspaceRoot ?? null;
    const strategy = input.workspaceStrategy;
    const branch = strategy?.branch ?? null;
    const worktreePath =
      strategy?.type === "worktree"
        ? cwd !== null
          ? `${cwd}/.worktrees/${id}`
          : `.worktrees/${id}`
        : null;
    const thread: BridgeThread = {
      id,
      projectId: input.projectId,
      title: input.title,
      cwd,
      branch,
      worktreePath,
      settled: false,
      modelSelection: input.modelSelection ?? this.defaultModel ?? null,
      prUrl: null,
      prState: null,
      updatedAt: ts,
    };
    this.threads.set(id, thread);
    this.transcripts.set(id, []);
    if (input.initialMessage !== undefined && input.initialMessage.length > 0) {
      this.emitUserMessage(id, input.initialMessage, { createdBy: "system" });
    }
    return { ...thread };
  }

  async sendTurn(input: BridgeSendTurnInput): Promise<void> {
    this.sentTurns.push({
      threadId: input.threadId,
      text: input.text,
      delivery: input.delivery,
      ...(input.senderThreadId !== undefined ? { senderThreadId: input.senderThreadId } : {}),
    });
    this.emitUserMessage(input.threadId, input.text, {
      createdBy: input.senderThreadId !== undefined ? "agent" : "system",
      senderThreadId: input.senderThreadId ?? null,
    });
  }

  async interruptThread(threadId: string): Promise<void> {
    this.interruptedThreadIds.push(threadId);
  }

  async settleThread(
    threadId: string,
    settled: boolean,
    _options?: { readonly byOwnAgent?: boolean | undefined },
  ): Promise<{ readonly deferred?: boolean } | void> {
    const ts = this.#now();
    const thread = this.threads.get(threadId);
    if (thread) {
      thread.settled = settled;
      thread.updatedAt = ts;
    }
    this.settledChanges.push({ threadId, settled });
    this.emitEvent({ type: "thread.settled", threadId, settled, ts });
  }

  async updateThreadModel(threadId: string, model: RoleModelSelection): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    thread.modelSelection = model;
    thread.updatedAt = this.#now();
  }

  async getDefaultModel(): Promise<RoleModelSelection | null> {
    return this.defaultModel;
  }

  async listAvailableModels(): Promise<BridgeProviderModels[]> {
    return this.availableModels.map((provider) => ({ ...provider }));
  }

  async listProcesses(): Promise<SocietyProcess[]> {
    return [...this.processes];
  }

  async stopProcess(processId: string): Promise<boolean> {
    const index = this.processes.findIndex((process) => process.id === processId);
    if (index === -1) return false;
    this.processes.splice(index, 1);
    return true;
  }

  async completeFast(input: BridgeCompleteFastInput): Promise<string> {
    if (!this.#completeFastHandler) return "";
    return await this.#completeFastHandler(input);
  }

  subscribe(listener: (event: BridgeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Deliver an event to every subscriber, as T3 would. */
  emitEvent(event: BridgeEvent): void {
    for (const listener of Array.from(this.#listeners)) listener(event);
  }

  /** Add a project and announce it with `project.created`. */
  addProject(project: BridgeProject): BridgeProject {
    this.projects.set(project.id, { ...project });
    this.emitEvent({ type: "project.created", project: { ...project }, ts: this.#now() });
    return { ...project };
  }

  /** Remove a project and announce it with `project.deleted`; false when it was not there. */
  removeProject(projectId: string): boolean {
    if (!this.projects.delete(projectId)) return false;
    this.emitEvent({ type: "project.deleted", projectId, ts: this.#now() });
    return true;
  }

  setDefaultModel(model: RoleModelSelection | null): void {
    this.defaultModel = model;
  }

  setAvailableModels(models: BridgeProviderModels[]): void {
    this.availableModels = [...models];
  }

  setProcesses(processes: SocietyProcess[]): void {
    this.processes = [...processes];
  }

  setCompleteFastHandler(handler: FakeCompleteFastHandler | null): void {
    this.#completeFastHandler = handler;
  }

  /** Start a turn on a thread and announce `turn.started`; returns its turn id. */
  startTurn(threadId: string, turnId?: string): string {
    const id = turnId ?? this.#nextId("turn");
    this.#activeTurns.set(threadId, id);
    this.emitEvent({ type: "turn.started", threadId, turnId: id, ts: this.#now() });
    return id;
  }

  /** Stream a piece of a turn's text or thought. */
  emitDelta(threadId: string, text: string, kind: "text" | "thought" = "text"): void {
    const turnId = this.#activeTurns.get(threadId) ?? this.startTurn(threadId);
    this.emitEvent({ type: "turn.delta", threadId, turnId, kind, text, ts: this.#now() });
  }

  /**
   * Finish the thread's active turn (starting one when none was begun), append the final text to
   * the transcript as an assistant entry and announce `turn.completed`.
   */
  completeTurn(
    threadId: string,
    finalText: string,
    status: "completed" | "failed" | "interrupted" = "completed",
    error?: string,
  ): void {
    const turnId = this.#activeTurns.get(threadId) ?? this.#nextId("turn");
    this.#activeTurns.delete(threadId);
    const ts = this.#now();
    const entries = this.transcripts.get(threadId) ?? [];
    entries.push({ id: this.#nextId("msg"), role: "assistant", text: finalText, createdAt: ts });
    this.transcripts.set(threadId, entries);
    const thread = this.threads.get(threadId);
    if (thread) thread.updatedAt = ts;
    this.emitEvent({
      type: "turn.completed",
      threadId,
      turnId,
      finalText,
      status,
      ...(error !== undefined ? { error } : {}),
      ts,
    });
  }

  /** Append a user message to a thread and announce `user.message`; returns its message id. */
  emitUserMessage(
    threadId: string,
    text: string,
    options?: {
      readonly createdBy?: "user" | "agent" | "system";
      readonly senderThreadId?: string | null;
    },
  ): string {
    const ts = this.#now();
    const messageId = this.#nextId("msg");
    const entries = this.transcripts.get(threadId) ?? [];
    entries.push({ id: messageId, role: "user", text, createdAt: ts });
    this.transcripts.set(threadId, entries);
    const thread = this.threads.get(threadId);
    if (thread) thread.updatedAt = ts;
    this.emitEvent({
      type: "user.message",
      threadId,
      messageId,
      text,
      ...(options?.createdBy !== undefined ? { createdBy: options.createdBy } : {}),
      ...(options?.senderThreadId !== undefined ? { senderThreadId: options.senderThreadId } : {}),
      ts,
    });
    return messageId;
  }

  /** Announce an approval or user question waiting on the person. */
  emitRequestPending(threadId: string, requestId: string, summary: string): void {
    this.emitEvent({ type: "request.pending", threadId, requestId, summary, ts: this.#now() });
  }

  /** Announce that a pending request was answered or withdrawn. */
  emitRequestResolved(threadId: string, requestId: string): void {
    this.emitEvent({ type: "request.resolved", threadId, requestId, ts: this.#now() });
  }

  /** Record a thread's pull request and announce `pr.updated`. */
  updatePr(threadId: string, prUrl: string, prState: PrState): void {
    const ts = this.#now();
    const thread = this.threads.get(threadId);
    if (thread) {
      thread.prUrl = prUrl;
      thread.prState = prState;
      thread.updatedAt = ts;
    }
    this.emitEvent({ type: "pr.updated", threadId, prUrl, prState, ts });
  }

  /** Mark a thread's pull request merged and announce `pr.updated`. */
  mergePr(threadId: string, prUrl: string): void {
    this.updatePr(threadId, prUrl, "merged");
  }

  #nextId(prefix: string): string {
    const next = (this.#counters.get(prefix) ?? 0) + 1;
    this.#counters.set(prefix, next);
    return `${prefix}_${next}`;
  }

  #now(): string {
    return this.#clock();
  }
}
