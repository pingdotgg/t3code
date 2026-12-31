/**
 * Browser-side transport for the society API: same-origin or desktop-managed HTTP with cookie or
 * bearer auth, plus a resumable fetch-based SSE subscription so Electron and browser sessions
 * authenticate the same way.
 */

import {
  SOCIETY_EVENT_TYPES,
  type FeedEntry,
  type MemoryLeaf,
  type MemoryScope,
  type MemorySearchHit,
  type MemoryTreeView,
  type MemoryZoomResult,
  type PromptChange,
  type PromptInfo,
  type RoleModelSelection,
  type RoleModelsConfig,
  type SocietyAgent,
  type SocietyEvent,
  type SocietyEventType,
  type SocietyMessage,
  type SocietyStateSnapshot,
  type Todo,
  type TodoInput,
  type TodoPatch,
  type TodoStart,
} from "@t3tools/society/protocol";

import { readDesktopPrimaryBearerToken } from "~/environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";

const SOCIETY_EVENTS_PATH = "/api/society/events";
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;

type QueryParams = Record<string, string | number | undefined>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Resolves a society path against the primary environment, falling back to the page origin. */
function resolveSocietyUrl(path: string): string {
  try {
    return resolvePrimaryEnvironmentHttpUrl(path);
  } catch {
    return path;
  }
}

function buildSocietyUrl(path: string, params?: QueryParams): string {
  const base = resolveSocietyUrl(path);
  if (!params) return base;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const query = search.toString();
  if (query.length === 0) return base;
  return base.includes("?") ? `${base}&${query}` : `${base}?${query}`;
}

function isSameOriginBrowserPrimary(): boolean {
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !window.location.origin.startsWith("http")
  ) {
    return false;
  }
  try {
    return new URL(resolvePrimaryEnvironmentHttpUrl("/")).origin === window.location.origin;
  } catch {
    return true;
  }
}

function societyCredentials(): RequestCredentials {
  return isSameOriginBrowserPrimary() ? "include" : "omit";
}

async function authHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  if (!isSameOriginBrowserPrimary()) {
    let token: string | null = null;
    try {
      token = await readDesktopPrimaryBearerToken();
    } catch {
      token = null;
    }
    if (token) headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

function errorText(response: Response, body: string): string {
  const parsed = parseJson(body);
  if (isRecord(parsed)) {
    const message = parsed["message"];
    if (typeof message === "string" && message.trim().length > 0) return message;
    const code = parsed["error"];
    if (typeof code === "string" && code.length > 0) return `${code} (${response.status})`;
  }
  const trimmed = body.trim();
  if (trimmed.length > 0) return trimmed;
  return response.statusText || "society request failed";
}

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.text();
  if (!response.ok) throw new Error(errorText(response, body));
  if (body.trim().length === 0) return null as T;
  return JSON.parse(body) as T;
}

async function societyGet<T>(path: string, params?: QueryParams): Promise<T> {
  const response = await fetch(buildSocietyUrl(path, params), {
    method: "GET",
    headers: await authHeaders(),
    credentials: societyCredentials(),
    cache: "no-store",
  });
  return readJson<T>(response);
}

async function societyPost<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(buildSocietyUrl(path), {
    method: "POST",
    headers: await authHeaders({ "content-type": "application/json" }),
    credentials: societyCredentials(),
    cache: "no-store",
    body: JSON.stringify(body ?? {}),
  });
  return readJson<T>(response);
}

function isSocietyEventType(value: string): value is SocietyEventType {
  return (SOCIETY_EVENT_TYPES as readonly string[]).includes(value);
}

interface ParsedSseFrame {
  readonly id: string | null;
  readonly eventName: string | null;
  readonly event: SocietyEvent | null;
}

function parseEventFrame(frame: string): ParsedSseFrame | null {
  const data: string[] = [];
  let namedType: string | null = null;
  let frameId: string | null = null;
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const rawValue = colon === -1 ? "" : line.slice(colon + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "data") data.push(value);
    else if (field === "event") namedType = value;
    else if (field === "id") frameId = value.trim() || null;
  }
  if (data.length === 0 && frameId === null) return null;
  if (namedType === "hello") {
    return { id: frameId, eventName: namedType, event: null };
  }
  if (data.length === 0) return { id: frameId, eventName: namedType, event: null };
  const parsed = parseJson(data.join("\n"));
  if (!isRecord(parsed)) return { id: frameId, eventName: namedType, event: null };
  const seq = typeof parsed["seq"] === "number" ? parsed["seq"] : 0;
  const ts = typeof parsed["ts"] === "string" ? parsed["ts"] : "";
  const declared = typeof parsed["type"] === "string" ? parsed["type"] : namedType;
  const type: SocietyEventType =
    declared !== null && isSocietyEventType(declared) ? declared : "snapshot";
  const payload = parsed["payload"];
  const event =
    payload === undefined ? { seq, type, ts, payload: parsed } : { seq, type, ts, payload };
  return { id: frameId, eventName: namedType, event };
}

async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: ParsedSseFrame) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let match = /\r?\n\r?\n/.exec(buffer);
      while (match !== null) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseEventFrame(frame);
        if (parsed !== null) onFrame(parsed);
        match = /\r?\n\r?\n/.exec(buffer);
      }
    }
    const tail = parseEventFrame(buffer);
    if (tail !== null) onFrame(tail);
  } finally {
    reader.releaseLock();
  }
}

/**
 * Opens the society event stream with `fetch` and reconnects with exponential backoff, passing
 * the last seen cursor (`<instanceId>:<seq>`) so a reconnect replays what it missed and resets
 * cleanly across server restarts.
 */
export function subscribeSocietyEvents(
  onEvent: (event: SocietyEvent) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let lastEventId: string | null = null;
  let lastSeq = 0;

  function scheduleReconnect(): void {
    if (stopped) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(attempt, 4));
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    controller = new AbortController();
    try {
      const cursor = lastEventId ?? (lastSeq > 0 ? String(lastSeq) : null);
      const url = buildSocietyUrl(
        SOCIETY_EVENTS_PATH,
        cursor !== null ? { after: cursor } : undefined,
      );
      const response = await fetch(url, {
        method: "GET",
        headers: await authHeaders({
          Accept: "text/event-stream",
          ...(cursor !== null ? { "Last-Event-ID": cursor } : {}),
        }),
        credentials: societyCredentials(),
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) {
        throw new Error(errorText(response, ""));
      }
      attempt = 0;
      onStatus?.(true);
      await readEventStream(response.body, (frame) => {
        attempt = 0;
        if (frame.id !== null) lastEventId = frame.id;
        if (frame.event !== null) {
          if (frame.event.seq > lastSeq) lastSeq = frame.event.seq;
          onEvent(frame.event);
        }
      });
      onStatus?.(false);
    } catch {
      if (stopped) return;
      onStatus?.(false);
    }
    scheduleReconnect();
  }

  void connect();

  return () => {
    stopped = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    controller?.abort();
    controller = null;
    onStatus?.(false);
  };
}

export async function fetchSocietyState(): Promise<SocietyStateSnapshot> {
  return societyGet<SocietyStateSnapshot>("/api/society/state");
}

export async function dismissNotification(input: {
  id?: string;
  threadId?: string;
}): Promise<void> {
  await societyPost<unknown>("/api/society/notifications/dismiss", input);
}

export async function bootstrapMaster(): Promise<{ agent: SocietyAgent }> {
  return societyPost<{ agent: SocietyAgent }>("/api/society/agents/bootstrap-master");
}

export async function spawnAgent(input: Record<string, unknown>): Promise<{ agent: SocietyAgent }> {
  return societyPost<{ agent: SocietyAgent }>("/api/society/agents/spawn", input);
}

export async function settleAgent(agent: string, settled = true): Promise<{ agent: SocietyAgent }> {
  return societyPost<{ agent: SocietyAgent }>("/api/society/agents/settle", { agent, settled });
}

export async function stopAgent(agent: string): Promise<{ agent: SocietyAgent }> {
  return societyPost<{ agent: SocietyAgent }>("/api/society/agents/stop", { agent });
}

export async function releaseHeldMessage(id: string): Promise<{ message: SocietyMessage }> {
  return societyPost<{ message: SocietyMessage }>("/api/society/messages/release", { id });
}

export async function cancelHeldMessage(id: string): Promise<{ message: SocietyMessage }> {
  return societyPost<{ message: SocietyMessage }>("/api/society/messages/cancel", { id });
}

export async function addTodo(input: TodoInput): Promise<{ todo: Todo }> {
  return societyPost<{ todo: Todo }>("/api/society/todos/add", input);
}

export async function updateTodo(id: string, patch: TodoPatch): Promise<{ todo: Todo }> {
  return societyPost<{ todo: Todo }>("/api/society/todos/update", { ...patch, id });
}

export async function startTodo(
  id: string,
  input?: TodoStart,
): Promise<{ todo: Todo; agent?: SocietyAgent; message?: SocietyMessage }> {
  return societyPost<{ todo: Todo; agent?: SocietyAgent; message?: SocietyMessage }>(
    "/api/society/todos/start",
    { ...input, id },
  );
}

export async function removeTodo(id: string): Promise<{ removed: string; done_total: number }> {
  return societyPost<{ removed: string; done_total: number }>("/api/society/todos/remove", {
    id,
  });
}

export async function ensureTodoPlan(
  id: string,
  model?: RoleModelSelection | null,
): Promise<{ todo: Todo; agent: SocietyAgent; created: boolean }> {
  return societyPost<{ todo: Todo; agent: SocietyAgent; created: boolean }>(
    "/api/society/todos/plan",
    { ...(model !== undefined ? { model } : {}), id },
  );
}

export async function fetchTodoFeed(
  ids: readonly string[],
  limit?: number,
): Promise<{ feeds: Record<string, FeedEntry[]> }> {
  return societyGet<{ feeds: Record<string, FeedEntry[]> }>("/api/society/todos/feed", {
    ids: ids.join(","),
    limit,
  });
}

async function fetchPrompts(): Promise<{ prompts: PromptInfo[] }> {
  return societyGet<{ prompts: PromptInfo[] }>("/api/society/prompts");
}

export async function fetchPromptHistory(name: string): Promise<{ changes: PromptChange[] }> {
  return societyGet<{ changes: PromptChange[] }>("/api/society/prompts/history", { name });
}

interface PromptMutationResponse {
  readonly name?: string;
  readonly change?: PromptChange | null;
  readonly prompt?: PromptInfo;
}

async function promptAfterMutation(
  name: string,
  response: PromptMutationResponse,
): Promise<{ change: PromptChange | null; prompt: PromptInfo }> {
  const change = response.change ?? null;
  if (response.prompt) return { change, prompt: response.prompt };
  const { prompts } = await fetchPrompts();
  const prompt = prompts.find((candidate) => candidate.name === name);
  if (!prompt) throw new Error(`the society API did not return prompt ${name} after saving`);
  return { change, prompt };
}

export async function writePrompt(input: {
  name: string;
  text: string | null;
  note: string;
}): Promise<{ change: PromptChange | null; prompt: PromptInfo }> {
  const response = await societyPost<PromptMutationResponse>("/api/society/prompts/write", input);
  return promptAfterMutation(input.name, response);
}

export async function restorePrompt(input: {
  name: string;
  changeId: string;
}): Promise<{ change: PromptChange | null; prompt: PromptInfo }> {
  const response = await societyPost<PromptMutationResponse>("/api/society/prompts/restore", input);
  return promptAfterMutation(input.name, response);
}

export async function updateRoleModels(patch: RoleModelsConfig): Promise<{
  roleModels: RoleModelsConfig;
  updatedAgents?: string[];
  busyAgents?: string[];
  failedAgents?: Array<{ agent: string; error: string }>;
}> {
  return societyPost<{
    roleModels: RoleModelsConfig;
    updatedAgents?: string[];
    busyAgents?: string[];
    failedAgents?: Array<{ agent: string; error: string }>;
  }>("/api/society/models/update", patch);
}

export async function fetchMemoryTree(
  scope?: MemoryScope,
): Promise<{ tree: MemoryTreeView; scopes: MemoryScope[] }> {
  return societyGet<{ tree: MemoryTreeView; scopes: MemoryScope[] }>("/api/society/memory/tree", {
    scope,
  });
}

export async function zoomMemoryNode(nodeId: number, depth?: number): Promise<MemoryZoomResult> {
  return societyPost<MemoryZoomResult>("/api/society/memory/zoom", {
    ...(depth !== undefined ? { depth } : {}),
    nodeId,
  });
}

export async function searchMemory(
  query: string,
  scope?: MemoryScope,
  limit?: number,
): Promise<{ hits: MemorySearchHit[] }> {
  return societyPost<{ hits: MemorySearchHit[] }>("/api/society/memory/search", {
    query,
    ...(scope !== undefined ? { scope } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
}

export async function addMemoryNote(
  text: string,
  scope?: MemoryScope,
): Promise<{ leaf: MemoryLeaf }> {
  return societyPost<{ leaf: MemoryLeaf }>("/api/society/memory/note", {
    text,
    ...(scope !== undefined ? { scope } : {}),
  });
}

export async function stopProcess(id: string): Promise<{ stopped: boolean }> {
  return societyPost<{ stopped: boolean }>("/api/society/processes/stop", { id });
}
