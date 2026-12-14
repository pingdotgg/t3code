import type { InlineSkill } from "@t3tools/shared/inlineSkills";
import type {
  OrchestrationV2SearchThreadResult,
  ProviderInstanceId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useStore } from "zustand";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useThreadProjection } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import type { ThemeAppearance } from "~/themePalette";
import { countRenderMatches, useRenderIndex } from "./HtmlRenderFind";
import {
  buildThreadFindInput,
  type ThreadFindMatch,
  type ThreadFindStart,
  stepThreadFindIndex,
} from "./threadFind";
import {
  CLOSED_THREAD_FIND,
  closeThreadFindIn,
  setThreadFindQuery,
  threadFindStoreOf,
  useThreadFindOpen,
  type ThreadFindLocalSelection,
  type ThreadFindState,
} from "./threadFindStore";

type RefreshSource = "thread" | "visuals";

const EMPTY_SKILLS: readonly InlineSkill[] = [];

export function useThreadFind({
  thread,
  enabled,
  progressive = false,
  serverSkills = false,
  providerInstanceId = null,
  skills = EMPTY_SKILLS,
}: {
  thread: ScopedThreadRef | null;
  enabled: boolean;
  progressive?: boolean;
  serverSkills?: boolean;
  providerInstanceId?: ProviderInstanceId | null;
  skills?: readonly InlineSkill[];
}) {
  const skillsKey = serverSkills
    ? skills.map(({ name, displayName }) => `${name}\0${displayName ?? ""}`).join("\n")
    : "";
  const threadKey = thread ? scopedThreadKey(thread) : null;
  const isOpen = useThreadFindOpen(thread, enabled);
  const store = threadFindStoreOf(useOwnerWindow());
  const stored = useStore(store);
  const state = isOpen ? stored : CLOSED_THREAD_FIND;
  const trackLiveContent = isOpen && state.query.trim().length > 0;
  // Read only while find is open with a query: streamed deltas otherwise re-render
  // ThreadFindProvider on every token even while find is closed.
  const content = useThreadProjection(trackLiveContent ? thread : null)?.projection;
  const wasTrackingRef = useRef(trackLiveContent);
  const lastContentRef = useRef(content);
  const lastSkillsKeyRef = useRef(skillsKey);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshAfterSearchRef = useRef<RefreshSource | null>(null);
  const theme = useRenderedAppearance();
  const requestId =
    state.localSelection && state.localSelection.theme !== theme
      ? state.navigationId
      : state.requestId;
  const stepped = state.localSelection;
  const restart =
    stepped && stepped.theme !== theme && stepped.navigationId > state.requestId
      ? { entryId: stepped.match.entryId, occurrence: stepped.match.occurrence }
      : null;
  const setState = (update: (previous: ThreadFindState) => Partial<ThreadFindState>) =>
    store.setState((previous) => (previous.threadKey === threadKey ? update(previous) : previous));

  const renderIndex = useRenderIndex(isOpen ? threadKey : null, state.query.trim());
  const remote = useServerResults(
    isOpen ? thread : null,
    state.query,
    restart ? 0 : state.offset,
    requestId,
    restart ?? state.start,
    skills,
    serverSkills,
    providerInstanceId,
    progressive,
    theme,
    renderIndex.published,
  );
  const status: "loading" | "error" | null = remote.error
    ? "error"
    : (remote.isPending && remote.data === null) ||
        (!remote.data?.match && remote.data?.pendingRenders !== undefined)
      ? "loading"
      : null;
  const localSelection = rebaseLocalSelection(
    state.localSelection,
    remote.data,
    remote.navigationId,
    theme,
  );
  const count = remote.data?.totalMatches ?? 0;
  const activeIndex = localSelection?.activeIndex ?? remote.data?.activeIndex ?? 0;
  const selectedMatch = localSelection?.match ?? remote.data?.match;
  const entryId = selectedMatch?.entryId;
  const runId = selectedMatch?.runId;
  const occurrence = selectedMatch?.occurrence;
  const counting = remote.data?.complete === false;
  const navigationId = localSelection?.navigationId ?? remote.navigationId;
  const findExpanded = isOpen && state.query.trim().length > 0;
  // The list is per thread. Keep it while a query edit is debounced so we don't
  // restart the same sandbox scripts and their timeouts on each keystroke.
  const scanKey = findExpanded && !remote.error ? threadKey : null;
  const [scan, setScan] = useState({ key: scanKey, ids: remote.data?.pendingRenders });
  const ids =
    scan.key === scanKey && (!remote.data || counting) ? scan.ids : remote.data?.pendingRenders;
  if (scan.key !== scanKey || scan.ids !== ids) setScan({ key: scanKey, ids });
  // A silent page can occupy one slot without holding up the other visuals.
  const pendingRenders = ids?.filter((id) => !renderIndex.pages.has(id)).slice(0, 2);
  const findQuery = isOpen && remote.data?.match ? state.query : "";
  const nextTimeline: TimelineFields = {
    findOpen: isOpen,
    findExpanded,
    findQuery,
    activeFindMatch:
      entryId !== undefined && occurrence !== undefined
        ? { entryId, runId: runId ?? null, occurrence }
        : null,
    findNavigationId: navigationId,
  };
  // Keep timeline identity stable during count and response updates to avoid extra jumps.
  const [storedTimeline, setTimeline] = useState(nextTimeline);
  let timeline = storedTimeline;
  if (!sameTimeline(timeline, nextTimeline)) {
    timeline = nextTimeline;
    setTimeline(timeline);
  }
  const match = timeline.activeFindMatch;
  const step = (delta: number) => {
    if (count === 0 || counting) return;
    setState((previous) => {
      const local = rebaseLocalSelection(
        previous.localSelection,
        remote.data,
        remote.navigationId,
        theme,
      );
      const pending = previous.navigationId !== (local?.navigationId ?? remote.navigationId);
      const selected = local?.match ?? remote.data?.match;
      const nextIndex = stepThreadFindIndex(
        local?.activeIndex ?? remote.data?.activeIndex ?? 0,
        count,
        delta,
      );
      const entry = remote.data?.navigation?.find(
        (entry) => nextIndex >= entry.startIndex && nextIndex < entry.startIndex + entry.count,
      );
      const nextNavigationId = previous.navigationId + 1;
      if (
        !pending &&
        !remote.isPending &&
        entry &&
        remote.data &&
        (!local ||
          local.base === remote.data ||
          remote.data.navigation?.some(
            (entry) =>
              entry.entryId === local.match.entryId && local.match.occurrence < entry.count,
          )) &&
        refreshTimerRef.current === null &&
        lastContentRef.current === content
      ) {
        return {
          ...previous,
          navigationId: nextNavigationId,
          localSelection: {
            theme,
            base: remote.data,
            baseNavigationId: remote.navigationId,
            activeIndex: nextIndex,
            match: {
              entryId: entry.entryId,
              runId: entry.runId,
              occurrence: nextIndex - entry.startIndex,
            },
            navigationId: nextNavigationId,
          },
        };
      }
      return {
        ...previous,
        start:
          pending || !selected
            ? previous.start
            : { entryId: selected.entryId, occurrence: selected.occurrence },
        offset: pending ? previous.offset + delta : delta,
        navigationId: nextNavigationId,
        requestId: nextNavigationId,
      };
    });
  };

  const unpublished = renderIndex.pages !== renderIndex.published;
  // Runs from the refresh timer and after a coalesced search settles, against
  // the results and selection showing by then.
  const refreshLiveResults = useEffectEvent((source: RefreshSource) => {
    if (!isOpen || !state.query.trim()) return;
    // Coalesce paging updates while the server counts to avoid restarting scans.
    if (progressive && remote.isPending) {
      // Visual text can change without changing the counts in the request key.
      // A queued thread refresh must still run in that case.
      if (refreshAfterSearchRef.current !== "thread") refreshAfterSearchRef.current = source;
      return;
    }
    if (unpublished) renderIndex.publish();
    if (
      !match ||
      state.navigationId !== navigationId ||
      (state.offset === 0 &&
        state.start?.entryId === match.entryId &&
        state.start.occurrence === match.occurrence &&
        state.requestId === state.navigationId)
    ) {
      if (source === "thread") remote.refresh();
      return;
    }
    setState((previous) => ({
      ...previous,
      start: { entryId: match.entryId, occurrence: match.occurrence },
      offset: 0,
      requestId: previous.navigationId,
    }));
  });
  const scanning = Boolean(pendingRenders?.length);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fold frame reads into one search per batch, anchored to the current occurrence
  useEffect(() => {
    if (!unpublished || !state.query.trim()) return;
    const timer = setTimeout(() => refreshLiveResults("visuals"), scanning ? 150 : 0);
    return () => clearTimeout(timer);
  }, [unpublished, scanning, state.query]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reruns a live refresh that was coalesced behind a server search once that search settles
  useEffect(() => {
    const queued = refreshAfterSearchRef.current;
    if (!queued || remote.isPending) return;
    refreshAfterSearchRef.current = null;
    if (!remote.error) refreshLiveResults(queued);
  }, [remote.isPending, remote.error]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts a debounce timer to refresh find results when streamed thread content or server skill catalogs change
  useEffect(() => {
    if (!trackLiveContent) {
      wasTrackingRef.current = false;
      lastContentRef.current = undefined;
      return;
    }
    if (!wasTrackingRef.current) {
      wasTrackingRef.current = true;
      lastContentRef.current = content;
      lastSkillsKeyRef.current = skillsKey;
      return;
    }
    const contentChanged = lastContentRef.current !== content;
    const skillsChanged = serverSkills && lastSkillsKeyRef.current !== skillsKey;
    if (!contentChanged && !skillsChanged) return;
    lastContentRef.current = content;
    lastSkillsKeyRef.current = skillsKey;
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      refreshLiveResults("thread");
    }, 300);
  }, [content, serverSkills, skillsKey, trackLiveContent]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending refresh timer when the thread, open state or query changes
  useEffect(() => {
    if (!isOpen || threadKey === null || !state.query.trim()) return;
    return () => {
      if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
      refreshAfterSearchRef.current = null;
    };
  }, [threadKey, isOpen, state.query]);

  return {
    renderFind: isOpen
      ? {
          record: renderIndex.record,
          query: findQuery.trim(),
          activeRow: entryId,
          occurrence: occurrence ?? 0,
          navigationId,
        }
      : null,
    pendingRenders,
    barProps: {
      open: isOpen,
      query: state.query,
      matchCount: count,
      counting,
      activeIndex,
      status,
      navigationId: state.navigationId,
      settled:
        status === "error" || (status === null && !counting && navigationId === state.navigationId),
      focusRequestId: state.focusRequestId,
      onRetry: remote.refresh,
      onQueryChange: (query: string) => {
        if (threadKey !== null) setThreadFindQuery(threadKey, query);
      },
      onStep: step,
      onClose: () => {
        if (threadKey !== null) closeThreadFindIn(threadKey);
      },
    },
    timelineProps: timeline,
  };
}

export interface TimelineFields {
  readonly findOpen: boolean;
  readonly findExpanded: boolean;
  readonly findQuery: string;
  readonly activeFindMatch: ThreadFindMatch | null;
  readonly findNavigationId: number;
}

function sameTimeline(a: TimelineFields, b: TimelineFields) {
  const aMatch = a.activeFindMatch;
  const bMatch = b.activeFindMatch;
  return (
    a.findOpen === b.findOpen &&
    a.findExpanded === b.findExpanded &&
    a.findQuery === b.findQuery &&
    a.findNavigationId === b.findNavigationId &&
    (aMatch === null || bMatch === null
      ? aMatch === bMatch
      : aMatch.entryId === bMatch.entryId &&
        aMatch.runId === bMatch.runId &&
        aMatch.occurrence === bMatch.occurrence)
  );
}

function rebaseLocalSelection(
  selection: ThreadFindLocalSelection | null,
  data: OrchestrationV2SearchThreadResult | null,
  navigationId: number,
  theme: ThemeAppearance,
) {
  if (!selection || !data || selection.theme !== theme) return null;
  if (selection.base === data && selection.baseNavigationId === navigationId) return selection;
  if (navigationId >= selection.navigationId) return null;
  const entry = data.navigation?.find((entry) => entry.entryId === selection.match.entryId);
  // A live render can lose a hit without a new thread event.
  if (
    data.complete !== false &&
    (entry ? selection.match.occurrence >= entry.count : (data.navigation?.length ?? 17) < 17)
  )
    return null;
  if (!entry || selection.match.occurrence >= entry.count) return selection;
  const activeIndex = entry.startIndex + selection.match.occurrence;
  return activeIndex === selection.activeIndex ? selection : { ...selection, activeIndex };
}

function useServerResults(
  thread: ScopedThreadRef | null,
  query: string,
  offset: number,
  navigationId: number,
  start: ThreadFindStart | undefined,
  skills: readonly InlineSkill[],
  serverSkills: boolean,
  providerInstanceId: ProviderInstanceId | null,
  progressive: boolean,
  theme: ThemeAppearance,
  pages: ReturnType<typeof useRenderIndex>["pages"],
) {
  const skillLabels = serverSkills
    ? null
    : skills.map(({ name, displayName }) => ({ name, displayName }));
  const normalizedQuery = query.trim();
  const debouncedQuery = useDebouncedValue(normalizedQuery, 100);
  const environmentId = thread?.environmentId;
  const threadId = thread?.threadId;
  const target =
    environmentId && threadId && debouncedQuery && normalizedQuery === debouncedQuery
      ? {
          environmentId,
          input: {
            renderCounts: countRenderMatches(pages, debouncedQuery),
            ...buildThreadFindInput({
              threadId,
              query: debouncedQuery,
              theme,
              start,
              offset,
              skills: skillLabels ?? EMPTY_SKILLS,
              serverSkills,
              providerInstanceId,
            }),
          },
        }
      : null;
  const targetKey = target ? JSON.stringify([progressive, target]) : null;
  const [storedAtom, setStoredAtom] = useState(() => ({
    key: targetKey,
    atom: resolveThreadFindAtom(target, progressive),
  }));
  let atom = storedAtom.atom;
  if (storedAtom.key !== targetKey) {
    atom = resolveThreadFindAtom(target, progressive);
    setStoredAtom({ key: targetKey, atom });
  }
  const result = useEnvironmentQuery(atom);
  const key = thread
    ? JSON.stringify([
        thread.environmentId,
        thread.threadId,
        normalizedQuery,
        serverSkills ? providerInstanceId : skillLabels,
        theme,
      ])
    : null;
  const [previous, setPrevious] = useState({
    key,
    data: result.data,
    navigationId,
  });
  if (
    previous.key !== key ||
    (result.data !== null &&
      (!result.isPending || (progressive && previous.data !== result.data)) &&
      (previous.data !== result.data || previous.navigationId !== navigationId))
  ) {
    const response = result.data;
    setPrevious({
      key,
      data: response,
      navigationId,
    });
  }
  return {
    ...result,
    data: key === previous.key && !result.error ? previous.data : null,
    navigationId: previous.navigationId,
    isPending:
      thread !== null &&
      normalizedQuery.length > 0 &&
      (normalizedQuery !== debouncedQuery || result.isPending),
  };
}

function resolveThreadFindAtom(
  target: Parameters<typeof orchestrationEnvironment.threadFind>[0] | null,
  progressive: boolean,
) {
  if (!target) return null;
  return progressive
    ? orchestrationEnvironment.threadFindProgressive(target)
    : orchestrationEnvironment.threadFind(target);
}
