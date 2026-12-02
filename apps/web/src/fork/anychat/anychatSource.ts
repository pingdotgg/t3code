import type { AnychatMessage, EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { MessageId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

import type { AssistantCitationRequest } from "../../components/chat/AssistantCitationSource";
import {
  type CitedHistory,
  reportUnavailableCitation,
} from "../../components/chat/citationProcedure";
import type { TimelineEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import { isModeCard } from "../displayMode/displayModeTimeline";
import { anychatThreadPath, fetchAnychatPage, onAnychatPageSent } from "./anychatApi";
import { anychatAccess, anychatUrl, useAnychatProject } from "./anychatConnection";

const RECONNECT_MS = 3_000;

/** Scoped file reference list carried on a message loaded from `anychat-web`. */
export interface AnychatFiles {
  readonly environmentId: EnvironmentId;
  readonly project: string;
  readonly threadId: ThreadId;
  readonly names: ReadonlyArray<string>;
}

/** Live state of a Chat thread loaded from `anychat-web`. */
export interface AnychatSource {
  readonly status: "pending" | "disabled" | "loading" | "ready" | "error";
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly busy: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
}

const NO_ENTRIES: ReadonlyArray<TimelineEntry> = [];

const ROLES = new Map<string, ChatMessage["role"]>([
  ["user", "user"],
  ["agent", "assistant"],
  ["system", "system"],
]);

const sameNames = (a: ReadonlyArray<string> | undefined, b: ReadonlyArray<string>) =>
  (a?.length ?? 0) === b.length && b.every((name, index) => a?.[index] === name);

/** Converts `anychat-web` messages into timeline entries, reusing unchanged entries so rows stay stable. */
export function anychatEntries(
  previous: ReadonlyArray<TimelineEntry>,
  messages: ReadonlyArray<AnychatMessage>,
  thread: Omit<AnychatFiles, "names">,
): ReadonlyArray<TimelineEntry> {
  const known = new Map(previous.map((entry) => [entry.id, entry]));
  return messages.flatMap((message): TimelineEntry[] => {
    const role = ROLES.get(message.role);
    if (role === undefined) return [];
    const names = message.files ?? [];
    const before = known.get(message.id);
    if (
      before?.kind === "message" &&
      before.message.role === role &&
      before.message.text === message.text &&
      before.createdAt === message.ts &&
      sameNames(before.message.anychatFiles?.names, names)
    )
      return [before];
    return [
      {
        id: message.id,
        kind: "message",
        createdAt: message.ts,
        message: {
          id: MessageId.make(message.id),
          role,
          text: message.text,
          runId: null,
          streaming: false,
          createdAt: message.ts,
          updatedAt: message.ts,
          ...(names.length === 0 ? {} : { anychatFiles: { ...thread, names } }),
        },
      },
    ];
  });
}

/** Merges eligible T3 mode cards into an anychat entry list in timestamp order, keeping messages first on ties. */
export function withAnychatCards(
  entries: ReadonlyArray<TimelineEntry>,
  t3Entries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<TimelineEntry> {
  const cards = t3Entries.filter(isModeCard);
  if (cards.length === 0) return entries;
  const merged: TimelineEntry[] = [];
  let next = 0;
  for (const entry of entries) {
    const at = Date.parse(entry.createdAt);
    while (next < cards.length && Date.parse(cards[next]!.createdAt) < at) {
      merged.push(cards[next]!);
      next += 1;
    }
    merged.push(entry);
  }
  return [...merged, ...cards.slice(next)];
}

/** Builds the timeline entries, presentation flag, and cache key for an anychat thread, waiting until messages are ready before merging T3 cards. */
export function anychatTimeline(
  source: AnychatSource,
  t3Entries: ReadonlyArray<TimelineEntry>,
  activeThreadKey: string | null,
) {
  return {
    // T3's cards wait for the messages, so a thread switch keeps the remembered rows meanwhile.
    entries: source.status === "ready" ? withAnychatCards(source.entries, t3Entries) : NO_ENTRIES,
    repliesChosen: true,
    rememberKey: activeThreadKey === null ? null : `${activeThreadKey}\u0000anychat`,
  };
}

const busyOf = (data: string): boolean | null => {
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === "object" &&
      value !== null &&
      "busy" in value &&
      typeof value.busy === "boolean"
      ? value.busy
      : null;
  } catch {
    return null;
  }
};

interface Loaded {
  readonly key: string;
  readonly entries: ReadonlyArray<TimelineEntry> | null;
  readonly busy: boolean;
  readonly error: string | null;
}

/** Subscribes to a thread's `anychat-web` message page and event stream, preserving the last good page across reconnects. */
export function useAnychatSource(threadRef: ScopedThreadRef | null): AnychatSource {
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  const project = useAnychatProject(environmentId);
  const key =
    environmentId !== null && threadId !== null && typeof project === "string"
      ? `${environmentId}\u0000${project}\u0000${threadId}`
      : null;
  const [activeKey, setActiveKey] = useState<string | null>(key);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  if (activeKey !== key) {
    setActiveKey(key);
    setLoaded(null);
  }
  const reloadRef = useRef<(() => void) | null>(null);
  const refresh = () => {
    reloadRef.current?.();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the thread's anychat event stream and loads its messages
  useEffect(() => {
    if (key === null || environmentId === null || threadId === null || typeof project !== "string")
      return;
    let disposed = false;
    // Every load and event takes the next number; an answer older than what is shown is dropped.
    let latest = 0;
    const nextTick = () => {
      latest = latest + 1;
      return latest;
    };
    let messagesAt = 0;
    let busyAt = 0;
    let loading: AbortController | null = null;
    let events: EventSource | null = null;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    const thread = { environmentId, project, threadId };
    const update = (change: (current: Loaded) => Loaded) => {
      if (disposed) return;
      setLoaded((previous) =>
        change(previous?.key === key ? previous : { key, entries: null, busy: false, error: null }),
      );
    };
    const showBusy = (at: number, busy: boolean) => {
      if (at <= busyAt) return;
      busyAt = at;
      update((current) => ({ ...current, busy }));
    };
    const load = () => {
      const at = nextTick();
      loading?.abort();
      const controller = new AbortController();
      loading = controller;
      fetchAnychatPage(environmentId, project, threadId, controller.signal).then(
        (page) => {
          if (at > messagesAt) {
            messagesAt = at;
            update((current) => ({
              ...current,
              entries: anychatEntries(current.entries ?? NO_ENTRIES, page.messages, thread),
              error: null,
            }));
          }
          showBusy(at, page.thread.busy);
        },
        (error: unknown) => {
          if (controller.signal.aborted || at <= messagesAt) return;
          update((current) => ({
            ...current,
            error: error instanceof Error ? error.message : String(error),
          }));
        },
      );
    };
    const connect = async (refresh: boolean) => {
      const access = await anychatAccess(environmentId, refresh);
      if (disposed) return;
      if (access === null) {
        // A failed ticket or status read is often brief; try again rather than stay offline.
        reconnect = setTimeout(() => void connect(true), RECONNECT_MS);
        return;
      }
      const stream = new EventSource(
        anychatUrl(access, anychatThreadPath(project, threadId, "/events")),
        { withCredentials: access.credentials },
      );
      events = stream;
      const onBusy = (event: MessageEvent<string>) => {
        const busy = busyOf(event.data);
        if (busy !== null) showBusy(nextTick(), busy);
      };
      stream.addEventListener("ready", (event) => {
        onBusy(event);
        load();
      });
      stream.addEventListener("busy", onBusy);
      stream.addEventListener("sync", load);
      stream.addEventListener("error", () => {
        // The browser retries a dropped stream itself; a refused one (an expired ticket) it gives up on.
        if (stream.readyState !== EventSource.CLOSED || disposed) return;
        reconnect = setTimeout(() => void connect(true), RECONNECT_MS);
      });
    };

    reloadRef.current = () => {
      update((current) => (current.entries === null ? { ...current, error: null } : current));
      load();
    };
    load();
    void connect(false);
    // A sent message's own answer can be older than a load or event that followed it.
    const stopSent = onAnychatPageSent(environmentId, threadId, load);
    return () => {
      disposed = true;
      reloadRef.current = null;
      loading?.abort();
      events?.close();
      clearTimeout(reconnect);
      stopSent();
    };
  }, [key, environmentId, project, threadId]);

  const current = key !== null && activeKey === key && loaded?.key === key ? loaded : null;
  return {
    status:
      threadRef === null || project === null
        ? "disabled"
        : key === null
          ? "pending"
          : current?.entries
            ? "ready"
            : current?.error
              ? "error"
              : "loading",
    entries: current?.entries ?? NO_ENTRIES,
    busy: current?.busy ?? false,
    error: current?.error ?? null,
    refresh,
  };
}

/** Returns true while `anychat` reported busy with T3 idle and T3 has neither started a new run nor paused for the user. */
export function useAnychatBusyBeforeT3(input: {
  readonly busy: boolean;
  readonly t3Working: boolean;
  readonly t3RunId: string | null;
  readonly awaitingUser: boolean;
}): boolean {
  const [onset, setOnset] = useState<{
    readonly runId: string | null;
    readonly idle: boolean;
  } | null>(null);
  let current = onset;
  if (input.busy && current === null) {
    current = { runId: input.t3RunId, idle: !input.t3Working };
    setOnset(current);
  } else if (!input.busy && current !== null) {
    current = null;
    setOnset(null);
  }
  return (
    current !== null &&
    current.idle &&
    current.runId === input.t3RunId &&
    !input.t3Working &&
    !input.awaitingUser
  );
}

/** Resolves a citation request against loaded anychat entries and reports unavailable targets once per activation. */
export function useAnychatCitedHistory(
  request: AssistantCitationRequest | null,
  source: AnychatSource,
): CitedHistory {
  const history =
    request === null ? CITATION_LOADING : anychatCitedHistory(source, request.citation.messageId);
  const failedKey = request !== null && history._tag === "failed" ? request.key : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shows the imperative toast once per citation activation that cannot land
  useEffect(() => {
    if (failedKey !== null) reportUnavailableCitation();
  }, [failedKey]);
  return history;
}

const CITATION_LOADING: CitedHistory = { _tag: "loading" };

/** Maps the current anychat source state to whether a cited message ID is loading, found, or unavailable. */
export function anychatCitedHistory(source: AnychatSource, messageId: string): CitedHistory {
  if (source.status === "error" || source.status === "disabled") return { _tag: "failed" };
  if (source.status !== "ready") return { _tag: "loading" };
  return source.entries.some((entry) => entry.id === messageId)
    ? { _tag: "found" }
    : { _tag: "failed" };
}
