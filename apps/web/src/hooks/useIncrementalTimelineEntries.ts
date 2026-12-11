import { useLocale, useMessages } from "gt-react";
import { useState } from "react";
import {
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  type TimelineEntriesInput,
  type TimelineEntriesProjection,
  type TimelineEntry,
} from "../session-logic";

function sameOptionalArray<T>(
  left: ReadonlyArray<T> | undefined,
  right: ReadonlyArray<T> | undefined,
): boolean {
  return left === right || ((left?.length ?? 0) === 0 && (right?.length ?? 0) === 0);
}

function sameOptionalMap<K, V>(
  left: ReadonlyMap<K, V> | undefined,
  right: ReadonlyMap<K, V> | undefined,
): boolean {
  return left === right || ((left?.size ?? 0) === 0 && (right?.size ?? 0) === 0);
}

function sameInput(left: TimelineEntriesInput, right: TimelineEntriesInput): boolean {
  return (
    left.visibleTurnItems === right.visibleTurnItems &&
    sameOptionalArray(left.optimisticMessages, right.optimisticMessages) &&
    sameOptionalArray(left.anchoredMessages, right.anchoredMessages) &&
    sameOptionalMap(left.attachmentUrlById, right.attachmentUrlById) &&
    left.attempts === right.attempts &&
    left.nodes === right.nodes &&
    left.plans === right.plans
  );
}

interface ProjectedTimeline {
  readonly threadKey: string | null;
  readonly locale: string;
  readonly customResolve: TimelineEntriesInput["resolve"];
  readonly projection: TimelineEntriesProjection;
}

function createTimelineProjector() {
  let current: ProjectedTimeline | undefined;
  // Retain derived entries only while their exact snapshot rows stay alive (and, when a
  // caller passes a remembered timeline, while both stay alive so neither extends the other).
  const byRows = new WeakMap<TimelineEntriesInput["visibleTurnItems"], ProjectedTimeline>();
  const byRowsAndRemembered = new WeakMap<
    TimelineEntriesInput["visibleTurnItems"],
    WeakMap<ReadonlyArray<TimelineEntry>, ProjectedTimeline>
  >();
  return (
    threadKey: string | null,
    locale: string,
    customResolve: TimelineEntriesInput["resolve"],
    input: TimelineEntriesInput,
    remembered: ReadonlyArray<TimelineEntry> | null | undefined,
  ) => {
    if (current?.threadKey !== threadKey) {
      if (current) {
        const { input: before, entries } = current.projection;
        if (
          entries.length > 0 &&
          before.optimisticMessages.length === 0 &&
          (before.anchoredMessages?.length ?? 0) === 0 &&
          (before.attachmentUrlById?.size ?? 0) === 0
        ) {
          if (remembered !== undefined) {
            byRowsAndRemembered.set(before.visibleTurnItems, new WeakMap([[entries, current]]));
          } else {
            byRows.set(before.visibleTurnItems, current);
          }
        }
      }
      const cached =
        remembered !== undefined
          ? remembered
            ? byRowsAndRemembered.get(input.visibleTurnItems)?.get(remembered)
            : undefined
          : byRows.get(input.visibleTurnItems);
      current =
        cached &&
        cached.threadKey === threadKey &&
        cached.locale === locale &&
        cached.customResolve === customResolve
          ? cached
          : undefined;
    }
    const previous =
      current?.threadKey === threadKey &&
      current.locale === locale &&
      current.customResolve === customResolve
        ? current.projection
        : null;
    if (previous && sameInput(previous.input, input)) return previous.entries;
    const projection = deriveTimelineEntriesFromVisibleTurnItemsWithState(input, previous);
    current = { threadKey, locale, customResolve, projection };
    return projection.entries;
  };
}

export function useIncrementalTimelineEntries(
  threadKey: string | null,
  timelineInput: TimelineEntriesInput,
  remembered?: ReadonlyArray<TimelineEntry> | null,
): TimelineEntriesProjection["entries"] {
  // Keyed on the locale: without a GTProvider, useMessages() returns a new function every render.
  const locale = useLocale();
  const resolve = useMessages();
  const [project] = useState(createTimelineProjector);
  return project(
    threadKey,
    locale,
    timelineInput.resolve,
    {
      ...timelineInput,
      resolve: timelineInput.resolve ?? resolve,
    },
    remembered,
  );
}
