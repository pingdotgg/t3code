import { AnychatThreadPage, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { anychatAccess, anychatUrl } from "./anychatConnection";

const decodePage = Schema.decodeUnknownPromise(AnychatThreadPage);

/** Fetches `path` under `/api/anychat`. Retries once with a fresh media ticket when a ticketed request returns 401. */
async function anychatFetch(
  environmentId: EnvironmentId,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  for (const refresh of [false, true]) {
    const access = await anychatAccess(environmentId, refresh);
    if (access === null) throw new Error("This environment is not connected.");
    const response = await fetch(anychatUrl(access, path), {
      ...init,
      credentials: access.credentials ? "include" : "same-origin",
    });
    if (response.status !== 401 || access.credentials || refresh) return response;
  }
  throw new Error("Unreachable");
}

/** Builds the `/v1` API path for a thread in `project`, with an optional `rest` suffix. */
export const anychatThreadPath = (project: string, threadId: ThreadId, rest = "") =>
  `/v1/projects/${encodeURIComponent(project)}/threads/${encodeURIComponent(threadId)}${rest}`;

async function readPage(response: Response): Promise<AnychatThreadPage> {
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(detail.trim() || `Chat request failed: ${response.status}`);
  }
  return decodePage(await response.json());
}

/** Loads a Chat thread's current state and messages from `anychat-web`. */
export async function fetchAnychatPage(
  environmentId: EnvironmentId,
  project: string,
  threadId: ThreadId,
  signal: AbortSignal,
): Promise<AnychatThreadPage> {
  return readPage(
    await anychatFetch(environmentId, anychatThreadPath(project, threadId, "/messages"), {
      signal,
    }),
  );
}

type PageListener = (page: AnychatThreadPage) => void;
const pageListeners = new Map<string, Set<PageListener>>();
const listenerKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}`;

/** Subscribes `listener` to thread pages returned by `postAnychatMessage` for this thread, and returns an unsubscribe function. */
export function onAnychatPageSent(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  listener: PageListener,
): () => void {
  const key = listenerKey(environmentId, threadId);
  const listeners = pageListeners.get(key) ?? new Set();
  listeners.add(listener);
  pageListeners.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) pageListeners.delete(key);
  };
}

/** Request body for posting a user message to a Chat thread. */
export interface AnychatPostBody {
  readonly text: string;
  readonly session_id: string;
  readonly title?: string;
}

/** Posts a user message to `anychat-web` and notifies listeners with the updated thread page. */
export async function postAnychatMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly project: string;
  readonly threadId: ThreadId;
  readonly body: AnychatPostBody;
}): Promise<AnychatThreadPage> {
  const page = await readPage(
    await anychatFetch(
      input.environmentId,
      anychatThreadPath(input.project, input.threadId, "/messages"),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input.body),
      },
    ),
  );
  for (const listener of pageListeners.get(listenerKey(input.environmentId, input.threadId)) ??
    []) {
    listener(page);
  }
  return page;
}
