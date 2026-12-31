/**
 * The society client store: one snapshot fed by `/api/society/state` and the event stream, shared
 * through `useSyncExternalStore`. It opens the stream with the first subscriber and closes it with
 * the last, coalescing refreshes while applying notification and to-do actions optimistically.
 */

import { useEffect, useSyncExternalStore } from "react";
import type {
  MemoryLeaf,
  MemoryScope,
  PromptChange,
  PromptInfo,
  RoleModelSelection,
  RoleModelsConfig,
  SocietyAgent,
  SocietyEvent,
  SocietyMessage,
  SocietyStateSnapshot,
  Todo,
  TodoInput,
  TodoPatch,
  TodoStart,
} from "@t3tools/society/protocol";

import * as societyApi from "./api";

export interface SocietyStoreState {
  readonly snapshot: SocietyStateSnapshot | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly connected: boolean;
}

const INITIAL_STATE: SocietyStoreState = {
  snapshot: null,
  loading: false,
  error: null,
  connected: false,
};

const REFRESH_DEBOUNCE_MS = 200;

let state: SocietyStoreState = INITIAL_STATE;
const listeners = new Set<() => void>();
const busListeners = new Set<(event: SocietyEvent) => void>();
let subscriberCount = 0;
let unsubscribeEvents: (() => void) | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;
let refreshQueued = false;

function emit(): void {
  for (const listener of listeners) listener();
}

function update(patch: Partial<SocietyStoreState>): void {
  state = { ...state, ...patch };
  emit();
}

function getSnapshot(): SocietyStoreState {
  return state;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function patchSnapshot(mutate: (snapshot: SocietyStateSnapshot) => SocietyStateSnapshot): void {
  const snapshot = state.snapshot;
  if (snapshot === null) return;
  update({ snapshot: mutate(snapshot) });
}

function isFullAgent(agent: SocietyAgent): boolean {
  return typeof (agent as Partial<SocietyAgent>).created_at === "string";
}

function upsertAgent(agent: SocietyAgent): void {
  patchSnapshot((snapshot) => {
    const index = snapshot.agents.findIndex((candidate) => candidate.id === agent.id);
    const agents = [...snapshot.agents];
    if (index === -1) agents.push(agent);
    else agents[index] = agent;
    return {
      ...snapshot,
      agents,
      master: snapshot.master?.id === agent.id ? agent : snapshot.master,
    };
  });
}

function upsertAgentIfFull(agent: SocietyAgent): void {
  if (isFullAgent(agent)) upsertAgent(agent);
}

function patchAgentOptimistic(id: string, patch: Partial<SocietyAgent>): void {
  patchSnapshot((snapshot) => {
    const index = snapshot.agents.findIndex((agent) => agent.id === id);
    const existing = index === -1 ? undefined : snapshot.agents[index];
    if (existing === undefined) return snapshot;
    const updated: SocietyAgent = { ...existing, ...patch };
    const agents = [...snapshot.agents];
    agents[index] = updated;
    return {
      ...snapshot,
      agents,
      master: snapshot.master?.id === id ? updated : snapshot.master,
    };
  });
}

function replaceTodo(todo: Todo): void {
  patchSnapshot((snapshot) => {
    const index = snapshot.todos.findIndex((candidate) => candidate.id === todo.id);
    const todos = [...snapshot.todos];
    if (index === -1) todos.unshift(todo);
    else todos[index] = todo;
    return { ...snapshot, todos };
  });
}

function patchTodoOptimistic(id: string, patch: Partial<Todo>): void {
  patchSnapshot((snapshot) => {
    const index = snapshot.todos.findIndex((todo) => todo.id === id);
    const existing = index === -1 ? undefined : snapshot.todos[index];
    if (existing === undefined) return snapshot;
    const todos = [...snapshot.todos];
    todos[index] = { ...existing, ...patch };
    return { ...snapshot, todos };
  });
}

function replacePrompt(prompt: PromptInfo): void {
  patchSnapshot((snapshot) => {
    const index = snapshot.prompts.findIndex((candidate) => candidate.name === prompt.name);
    const prompts = [...snapshot.prompts];
    if (index === -1) prompts.push(prompt);
    else prompts[index] = prompt;
    return { ...snapshot, prompts };
  });
}

function handleConnection(connected: boolean): void {
  const wasConnected = state.connected;
  if (wasConnected !== connected) {
    update({ connected });
  }
  if (connected && !wasConnected) {
    void refreshSocietyState();
  }
}

function scheduleRefresh(): void {
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void refreshSocietyState();
  }, REFRESH_DEBOUNCE_MS);
}

function start(): void {
  if (unsubscribeEvents === null) {
    unsubscribeEvents = societyApi.subscribeSocietyEvents((event) => {
      for (const listener of busListeners) {
        try {
          listener(event);
        } catch {
          // One broken listener must not break store refreshes.
        }
      }
      scheduleRefresh();
    }, handleConnection);
  }
  void refreshSocietyState();
}

function stop(): void {
  unsubscribeEvents?.();
  unsubscribeEvents = null;
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (state.connected) update({ connected: false });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  subscriberCount += 1;
  if (subscriberCount === 1) {
    queueMicrotask(() => {
      if (subscriberCount > 0) start();
    });
  }
  return () => {
    listeners.delete(listener);
    subscriberCount = Math.max(0, subscriberCount - 1);
    if (subscriberCount === 0) stop();
  };
}

function refreshSocietyState(): Promise<void> {
  if (inFlight !== null) {
    refreshQueued = true;
    return inFlight;
  }
  const run = (async () => {
    if (state.snapshot === null && !state.loading) update({ loading: true });
    try {
      const snapshot = await societyApi.fetchSocietyState();
      update({ snapshot, loading: false, error: null });
    } catch (error) {
      update({ loading: false, error: describeError(error) });
    } finally {
      inFlight = null;
      if (refreshQueued) {
        refreshQueued = false;
        void refreshSocietyState();
      }
    }
  })();
  inFlight = run;
  return run;
}

export function subscribeSocietyBusEvent(listener: (event: SocietyEvent) => void): () => void {
  busListeners.add(listener);
  return () => {
    busListeners.delete(listener);
  };
}

export function useSocietyStore(): SocietyStoreState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Refreshes the shared society snapshot when a view mounts so out-of-band T3 changes (newly
 * discovered or authenticated provider models, T3 default model edits, live processes, disk
 * prompt edits) appear immediately even when the sidebar already keeps the store subscribed.
 */
export function useSocietyRefreshOnMount(): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches fresh society state when navigating into a society view
  useEffect(() => {
    void refreshSocietyState();
  }, []);
}

export function useSocietyState(): SocietyStateSnapshot | null {
  return useSocietyStore().snapshot;
}

export function useSocietyAgentByThread(threadId: string | null | undefined): SocietyAgent | null {
  const snapshot = useSocietyState();
  if (!threadId || snapshot === null) return null;
  return snapshot.agents.find((agent) => agent.t3_thread_id === threadId) ?? null;
}

async function runAction<T>(action: () => Promise<T>, refreshOnError = true): Promise<T> {
  try {
    return await action();
  } catch (error) {
    update({ error: describeError(error) });
    if (refreshOnError) void refreshSocietyState();
    throw error;
  }
}

export const societyActions = {
  refresh: refreshSocietyState,

  async dismissNotification(input: { id?: string; threadId?: string }): Promise<void> {
    patchSnapshot((snapshot) => ({
      ...snapshot,
      notifications: snapshot.notifications.filter((notification) =>
        input.id !== undefined
          ? notification.id !== input.id
          : input.threadId !== undefined && notification.t3_thread_id !== input.threadId,
      ),
    }));
    try {
      await societyApi.dismissNotification(input);
    } catch (error) {
      update({ error: describeError(error) });
    }
    scheduleRefresh();
  },

  async bootstrapMaster(): Promise<{ agent: SocietyAgent }> {
    const result = await runAction(() => societyApi.bootstrapMaster());
    upsertAgent(result.agent);
    patchSnapshot((snapshot) => ({ ...snapshot, master: result.agent }));
    scheduleRefresh();
    return result;
  },

  async spawnAgent(input: Record<string, unknown>): Promise<{ agent: SocietyAgent }> {
    const result = await runAction(() => societyApi.spawnAgent(input));
    upsertAgentIfFull(result.agent);
    scheduleRefresh();
    return result;
  },

  async settleAgent(agent: string, settled = true): Promise<{ agent: SocietyAgent }> {
    patchAgentOptimistic(agent, {
      settled,
      activity: settled ? "settled" : "idle",
    });
    const result = await runAction(() => societyApi.settleAgent(agent, settled));
    upsertAgentIfFull(result.agent);
    scheduleRefresh();
    return result;
  },

  async stopAgent(agent: string): Promise<{ agent: SocietyAgent }> {
    patchAgentOptimistic(agent, { activity: "idle" });
    const result = await runAction(() => societyApi.stopAgent(agent));
    upsertAgentIfFull(result.agent);
    scheduleRefresh();
    return result;
  },

  async releaseHeldMessage(id: string): Promise<{ message: SocietyMessage }> {
    patchSnapshot((snapshot) => ({
      ...snapshot,
      heldMessages: snapshot.heldMessages.filter((message) => message.id !== id),
    }));
    const result = await runAction(() => societyApi.releaseHeldMessage(id));
    scheduleRefresh();
    return result;
  },

  async cancelHeldMessage(id: string): Promise<{ message: SocietyMessage }> {
    patchSnapshot((snapshot) => ({
      ...snapshot,
      heldMessages: snapshot.heldMessages.filter((message) => message.id !== id),
    }));
    const result = await runAction(() => societyApi.cancelHeldMessage(id));
    scheduleRefresh();
    return result;
  },

  async addTodo(input: TodoInput): Promise<{ todo: Todo }> {
    const result = await runAction(() => societyApi.addTodo(input));
    replaceTodo(result.todo);
    scheduleRefresh();
    return result;
  },

  async updateTodo(id: string, patch: TodoPatch): Promise<{ todo: Todo }> {
    const optimistic: Partial<Todo> = {};
    if (patch.title !== undefined) optimistic.title = patch.title;
    if (patch.body !== undefined) optimistic.body = patch.body;
    if (patch.state !== undefined) {
      optimistic.state = patch.state;
      if (patch.state === "done") {
        optimistic.done_at = new Date().toISOString();
        optimistic.done_by = "human";
        optimistic.outcome = patch.outcome ?? null;
      } else {
        optimistic.done_at = null;
        optimistic.done_by = null;
        optimistic.outcome = null;
      }
    }
    if (Object.keys(optimistic).length > 0) patchTodoOptimistic(id, optimistic);
    const result = await runAction(() => societyApi.updateTodo(id, patch));
    replaceTodo(result.todo);
    scheduleRefresh();
    return result;
  },

  async startTodo(
    id: string,
    input?: TodoStart,
  ): Promise<{ todo: Todo; agent?: SocietyAgent; message?: SocietyMessage }> {
    patchTodoOptimistic(id, { state: "active", started_at: new Date().toISOString() });
    const result = await runAction(() => societyApi.startTodo(id, input));
    replaceTodo(result.todo);
    if (result.agent) upsertAgentIfFull(result.agent);
    scheduleRefresh();
    return result;
  },

  async removeTodo(id: string): Promise<{ removed: string; done_total: number }> {
    patchSnapshot((snapshot) => ({
      ...snapshot,
      todos: snapshot.todos.filter((todo) => todo.id !== id),
    }));
    const result = await runAction(() => societyApi.removeTodo(id));
    patchSnapshot((snapshot) => ({ ...snapshot, doneTotal: result.done_total }));
    scheduleRefresh();
    return result;
  },

  async ensureTodoPlan(
    id: string,
    model?: RoleModelSelection | null,
  ): Promise<{ todo: Todo; agent: SocietyAgent; created: boolean }> {
    const result = await runAction(() => societyApi.ensureTodoPlan(id, model));
    replaceTodo(result.todo);
    upsertAgentIfFull(result.agent);
    scheduleRefresh();
    return result;
  },

  async writePrompt(input: {
    name: string;
    text: string | null;
    note: string;
  }): Promise<{ change: PromptChange | null; prompt: PromptInfo }> {
    const result = await runAction(() => societyApi.writePrompt(input));
    replacePrompt(result.prompt);
    scheduleRefresh();
    return result;
  },

  async restorePrompt(input: {
    name: string;
    changeId: string;
  }): Promise<{ change: PromptChange | null; prompt: PromptInfo }> {
    const result = await runAction(() => societyApi.restorePrompt(input));
    replacePrompt(result.prompt);
    scheduleRefresh();
    return result;
  },

  async updateRoleModels(patch: RoleModelsConfig): Promise<{
    roleModels: RoleModelsConfig;
    updatedAgents?: string[];
    busyAgents?: string[];
    failedAgents?: Array<{ agent: string; error: string }>;
  }> {
    const result = await runAction(() => societyApi.updateRoleModels(patch));
    patchSnapshot((snapshot) => ({ ...snapshot, roleModels: result.roleModels }));
    scheduleRefresh();
    return result;
  },

  async addMemoryNote(text: string, scope?: MemoryScope): Promise<{ leaf: MemoryLeaf }> {
    const result = await runAction(() => societyApi.addMemoryNote(text, scope));
    scheduleRefresh();
    return result;
  },

  async stopProcess(id: string): Promise<{ stopped: boolean }> {
    patchSnapshot((snapshot) => ({
      ...snapshot,
      processes: snapshot.processes.map((process) =>
        process.id === id ? { ...process, status: "stopping" } : process,
      ),
    }));
    const result = await runAction(() => societyApi.stopProcess(id));
    scheduleRefresh();
    return result;
  },
};
