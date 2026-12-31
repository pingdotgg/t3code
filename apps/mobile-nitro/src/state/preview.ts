import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  continueWatchedTabs,
  environmentOrigin,
} from "@t3tools/client-runtime/preview/moved-thread-tabs";
import { PREVIEW_STREAM_BASE_PATH } from "@t3tools/client-runtime/preview/server-browser-stream";
import { createPreviewEnvironmentAtoms } from "@t3tools/client-runtime/state/preview";
import { createPreviewTunnelUrlReader } from "@t3tools/client-runtime/state/previewTunnel";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { allowsPreviewTunnel } from "@t3tools/contracts/managedPolicy";
import type {
  PreviewEvent,
  PreviewListResult,
  PreviewSessionSnapshot,
} from "@t3tools/contracts/preview";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useMessages } from "../i18n/messages.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment } from "./server.ts";

// apps/mobile's state/preview.ts and state/previewTunnel.ts: the thread's server browser tabs, the
// stream's access and the local preview's tunnel URL.

export const previewEnvironment = createPreviewEnvironmentAtoms(connectionAtomRuntime);

interface ThreadPreviewTabs {
  readonly serverEpoch: string | null;
  readonly revision: number;
  readonly sessions: ReadonlyArray<PreviewSessionSnapshot>;
  readonly listed: boolean;
}

const EMPTY_TABS: ThreadPreviewTabs = {
  serverEpoch: null,
  revision: 0,
  sessions: [],
  listed: false,
};
const emptyTabsAtom = Atom.make(EMPTY_TABS).pipe(Atom.withLabel("nitro-preview-tabs:empty"));

const MAX_REPLAY_EVENTS = 200;

function applyEvent(current: ThreadPreviewTabs, event: PreviewEvent): ThreadPreviewTabs {
  if (event.revision <= current.revision) return current;
  const index = current.sessions.findIndex((session) => session.tabId === event.tabId);
  const sessions = [...current.sessions];
  if (event.type === "closed") {
    if (index !== -1) sessions.splice(index, 1);
  } else if (event.type === "failed") {
    const existing = sessions[index];
    if (existing) {
      sessions[index] = {
        ...existing,
        navStatus: {
          _tag: "LoadFailed",
          url: event.url,
          title: event.title,
          code: event.code,
          description: event.description,
        },
        canGoBack: event.canGoBack ?? existing.canGoBack,
        canGoForward: event.canGoForward ?? existing.canGoForward,
        updatedAt: event.createdAt,
      };
    }
  } else {
    sessions[index === -1 ? sessions.length : index] = event.snapshot;
  }
  return { ...current, serverEpoch: event.serverEpoch, revision: event.revision, sessions };
}

const PREVIEW_TABS_IDLE_TTL_MS = 5 * 60_000;

const threadPreviewTabsAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  if (ref === null) return emptyTabsAtom;
  const listAtom = previewEnvironment.list({
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId },
  });
  const eventsAtom = previewEnvironment.events({ environmentId: ref.environmentId, input: {} });
  return Atom.make((get) => {
    let disposed = false;
    let sawLiveList = false;
    let state = EMPTY_TABS;
    // Lists can land after events they predate; replay newer events on each list.
    let list: PreviewListResult | null = null;
    let events: ReadonlyArray<PreviewEvent> = [];
    const publish = (next: ThreadPreviewTabs) => {
      if (next === state) return;
      state = next;
      get.setSelf(next);
    };
    const applyList = (result: PreviewListResult) => {
      if (list?.serverEpoch === result.serverEpoch && result.revision < list.revision) return;
      list = result;
      events = events.filter(
        (event) => event.serverEpoch === result.serverEpoch && event.revision > result.revision,
      );
      return events.reduce<ThreadPreviewTabs>(applyEvent, { ...result, listed: true });
    };
    get.addFinalizer(() => {
      disposed = true;
    });
    get.subscribe(listAtom, (result) => {
      if (!AsyncResult.isSuccess(result)) return;
      sawLiveList = true;
      const next = applyList(result.value);
      if (next) publish(next);
    });
    get.subscribe(eventsAtom, (result) => {
      if (!AsyncResult.isSuccess(result) || result.value.threadId !== ref.threadId) return;
      const event = result.value;
      if (list?.serverEpoch === event.serverEpoch && event.revision <= list.revision) return;
      events = [...events.slice(1 - MAX_REPLAY_EVENTS), event];
      // A restarted server resets revisions; only a fresh list is authoritative.
      if (state.serverEpoch !== null && event.serverEpoch !== state.serverEpoch) {
        get.refresh(listAtom);
        return;
      }
      publish(applyEvent(state, event));
    });
    get.mount(listAtom);
    get.mount(eventsAtom);
    const cached = get.once(listAtom);
    if (AsyncResult.isSuccess(cached)) state = applyList(cached.value) ?? state;
    if (!sawLiveList && !AsyncResult.isInitial(cached) && !cached.waiting) {
      queueMicrotask(() => {
        if (disposed || sawLiveList) return;
        const current = get.once(listAtom);
        if (!AsyncResult.isInitial(current) && !current.waiting) get.refresh(listAtom);
      });
    }
    return state;
  }).pipe(
    Atom.setIdleTTL(PREVIEW_TABS_IDLE_TTL_MS),
    Atom.withLabel(`nitro-preview-tabs:${threadKey}`),
  );
});

interface ServerBrowserTabs {
  readonly tabs: ReadonlyArray<PreviewSessionSnapshot>;
  readonly loaded: boolean;
}

const sameServerBrowserTabs = (previous: ServerBrowserTabs, next: ServerBrowserTabs) =>
  previous.loaded === next.loaded &&
  previous.tabs.length === next.tabs.length &&
  previous.tabs.every((tab, index) => tab === next.tabs[index]);

// A list or event that leaves the thread's server tabs as they were notifies no one, so the
// thread screen does not re-render each time it reads the list again.
const serverBrowserTabsAtom = Atom.family((threadKey: string) =>
  Atom.make((get): ServerBrowserTabs => {
    const tabs = get(threadPreviewTabsAtom(threadKey));
    return {
      tabs: tabs.sessions.filter((session) => session.runtime === "server"),
      loaded: tabs.listed,
    };
  }).pipe(Atom.withEquality(sameServerBrowserTabs), Atom.setIdleTTL(1_000)),
);
const emptyServerBrowserTabsAtom = Atom.make<ServerBrowserTabs>({ tabs: [], loaded: false });
const serverBrowserTabCountAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => get(serverBrowserTabsAtom(threadKey)).tabs.length),
);
const noServerBrowserTabsAtom = Atom.make(0);

export function useThreadServerBrowserTabs(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly enabled: boolean;
}): ServerBrowserTabs {
  return useAtomValue(
    input.enabled
      ? serverBrowserTabsAtom(
          scopedThreadKey({ environmentId: input.environmentId, threadId: input.threadId }),
        )
      : emptyServerBrowserTabsAtom,
  );
}

/** How many server browser tabs the thread has, for screens that only show the count. */
export function useThreadServerBrowserTabCount(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly enabled: boolean;
}): number {
  return useAtomValue(
    input.enabled
      ? serverBrowserTabCountAtom(
          scopedThreadKey({ environmentId: input.environmentId, threadId: input.threadId }),
        )
      : noServerBrowserTabsAtom,
  );
}

/** Whether the environment serves the streamed browser (apps/mobile's `serverBrowser` check). */
export function useServerBrowserEnabled(environmentId: EnvironmentId): boolean {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.serverBrowser === true,
  );
}

/** Whether the environment's preview tunnel is off, so its localhost cannot open on this device. */
export function useEnvironmentPreviewTunnelOff(environmentId: EnvironmentId): boolean {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config !== null && !allowsPreviewTunnel(config),
  );
}

export function readEnvironmentPreviewTunnelOff(environmentId: EnvironmentId): boolean {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  return config !== null && !allowsPreviewTunnel(config);
}

/** Takes the tabs this device watches along when it follows a thread to the machine it moved to. */
export function continueThreadBrowserTabs(from: ScopedThreadRef, to: ScopedThreadRef) {
  const prepared = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(from.environmentId)),
  );
  return continueWatchedTabs({
    from,
    to,
    tabs: appAtomRegistry.get(serverBrowserTabsAtom(scopedThreadKey(from))).tabs,
    ownOrigin: environmentOrigin(prepared?.httpBaseUrl),
    open: (target) =>
      runAtomCommand(appAtomRegistry, previewEnvironment.open, target, {
        reportFailure: false,
      }).then((result) => result._tag === "Success"),
    close: (target) =>
      runAtomCommand(appAtomRegistry, previewEnvironment.close, target, { reportFailure: false }),
  });
}

// The earliest time the next access request may go out.
const previewStreamNotBeforeAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.withLabel(`nitro-preview-stream-retry:${environmentId}`)),
);

const previewStreamAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      const notBefore = get(previewStreamNotBeforeAtom(environmentId));
      if (prepared === null) return Effect.never;
      const resolve = resolveDeviceHubAccess({ prepared, hubBasePath: PREVIEW_STREAM_BASE_PATH });
      // A recompute interrupts the wait, so only the newest retry resolves.
      const wait = notBefore - Date.now();
      return wait > 0 ? Effect.andThen(Effect.sleep(wait), resolve) : resolve;
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`nitro-preview-stream-access:${environmentId}`)),
);

/** The stream's access for the environment, with its error text and ways to ask again. */
export function usePreviewStreamAccess(environmentId: EnvironmentId) {
  const atom = previewStreamAccessAtom(environmentId);
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const m = useMessages();
  const prepared = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const failure = result._tag === "Failure" ? Cause.squash(result.cause) : null;
  const error =
    failure === null
      ? null
      : failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : String(failure);
  const data = AsyncResult.getOrElse(result, () => null);
  return {
    access: data !== null && error === null && Option.isSome(prepared) ? data : null,
    error,
    refresh,
    /** Resolves fresh stream access once `delayMs` has passed. */
    retryAfter: (delayMs: number) =>
      appAtomRegistry.set(previewStreamNotBeforeAtom(environmentId), Date.now() + delayMs),
  };
}

/** The environment's tunnel WebSocket URL with a live media ticket, or null when unreachable. */
export const readPreviewTunnelUrl = createPreviewTunnelUrlReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});
