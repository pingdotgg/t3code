import { useLocale, useMessages } from "gt-react";
import { useState } from "react";
import type { MessageResolver } from "../../i18n/messages";
import {
  computeStableMessagesTimelineRows,
  handoffRunsSignature,
  type MessagesTimelineRowsInput,
  sameRowsInput,
  deriveMessagesTimelineRowsWithState,
  type StableMessagesTimelineRowsState,
  type MessagesTimelineRow,
  applyWorkingWindow,
  applyBackgroundActivityGroups,
} from "./MessagesTimeline.logic";
import { type HandoffTimelineRun } from "./V2LifecycleRow";
import { type SlashCommandCatalog } from "./timelineSlashCommands";
import { shallow } from "zustand/vanilla/shallow";

const EMPTY_TIMELINE_RUNS: ReadonlyArray<HandoffTimelineRun> = [];

function createHandoffRunsProjector() {
  let source: ReadonlyArray<HandoffTimelineRun> | null = null;
  let signature = "";
  let value: ReadonlyArray<HandoffTimelineRun> = EMPTY_TIMELINE_RUNS;
  return (runs: ReadonlyArray<HandoffTimelineRun>): ReadonlyArray<HandoffTimelineRun> => {
    if (source === runs) return value;
    const nextSignature = handoffRunsSignature(runs);
    if (nextSignature !== signature) {
      signature = nextSignature;
      value = runs.map((run) => ({
        id: run.id,
        ordinal: run.ordinal,
        providerInstanceId: run.providerInstanceId,
        modelSelection: run.modelSelection,
      }));
    }
    source = runs;
    return value;
  };
}

export function useStableHandoffRuns(
  runs: ReadonlyArray<HandoffTimelineRun>,
): ReadonlyArray<HandoffTimelineRun> {
  const [project] = useState(createHandoffRunsProjector);
  return project(runs);
}

interface TimelineRowsEntry {
  readonly identity: string;
  readonly locale: string;
  readonly projection: ReturnType<typeof deriveMessagesTimelineRowsWithState>;
}

function createRowsProjector() {
  let current: TimelineRowsEntry | undefined;
  // Retain derived rows only while their exact timelineEntries array stays alive.
  const cachedByEntries = new WeakMap<
    MessagesTimelineRowsInput["timelineEntries"],
    TimelineRowsEntry
  >();
  return (
    identity: string,
    locale: string,
    input: MessagesTimelineRowsInput,
    resolve: MessageResolver,
  ) => {
    if (current?.identity !== identity) {
      if (current && current.projection.input.timelineEntries.length > 0) {
        cachedByEntries.set(current.projection.input.timelineEntries, current);
      }
      current = cachedByEntries.get(input.timelineEntries);
    }
    const previous =
      current?.identity === identity && current.locale === locale ? current.projection : null;
    if (previous && sameRowsInput(previous.input, input)) return previous.rows;
    const projection = deriveMessagesTimelineRowsWithState(input, previous, resolve);
    current = { identity, locale, projection };
    return projection.rows;
  };
}

/**
 * Rows derived from the previous projection of the same list, so a streamed
 * text update patches its message rows instead of deriving every row again.
 */
export function useIncrementalTimelineRows(
  identity: string,
  input: MessagesTimelineRowsInput,
): MessagesTimelineRow[] {
  // Keyed on the locale: without a GTProvider, useMessages() returns a new function every render.
  const locale = useLocale();
  const resolve = useMessages();
  const [project] = useState(createRowsProjector);
  return project(identity, locale, input, resolve);
}

function sameStableRowsInput(a: StableTimelineRowsInput, b: StableTimelineRowsInput): boolean {
  const {
    expandedWorkGroupIds: aGroups,
    pendingApprovalRequestIds: aApprovals,
    ...aRest
  } = a;
  const {
    expandedWorkGroupIds: bGroups,
    pendingApprovalRequestIds: bApprovals,
    ...bRest
  } = b;
  return shallow(aGroups, bGroups) && shallow(aApprovals, bApprovals) && shallow(aRest, bRest);
}

function createStableRowsProjector() {
  let currentIdentity = "";
  let currentSource: MessagesTimelineRow[] | null = null;
  let currentInput: StableTimelineRowsInput | null = null;
  let currentStable: StableMessagesTimelineRowsState = { byId: new Map(), result: [] };
  const cachedBySource = new WeakMap<
    MessagesTimelineRow[],
    {
      readonly identity: string;
      readonly input: StableTimelineRowsInput;
      readonly stable: StableMessagesTimelineRowsState;
    }
  >();
  return (
    rows: MessagesTimelineRow[],
    identity: string,
    input: StableTimelineRowsInput,
  ): MessagesTimelineRow[] => {
    if (
      currentIdentity === identity &&
      currentSource === rows &&
      currentInput !== null &&
      sameStableRowsInput(currentInput, input)
    ) {
      return currentStable.result;
    }
    if (currentIdentity !== identity) {
      if (currentSource && currentSource.length > 0 && currentInput !== null) {
        cachedBySource.set(currentSource, {
          identity: currentIdentity,
          input: currentInput,
          stable: currentStable,
        });
      }
      const restored = cachedBySource.get(rows);
      if (
        restored &&
        restored.identity === identity &&
        sameStableRowsInput(restored.input, input)
      ) {
        currentIdentity = identity;
        currentSource = rows;
        currentInput = input;
        currentStable = restored.stable;
        return currentStable.result;
      }
    }
    const previous = currentIdentity === identity ? currentStable : { byId: new Map(), result: [] };
    const windowed = input.windowlessCitation
      ? rows
      : applyWorkingWindow(rows, input, input.workingHistoryKey);
    const visibleRows =
      input.activeFindEntryId !== null &&
      windowed.some(
        (row) =>
          row.kind === "working" &&
          row.window?.items.some((item) => item.id === input.activeFindEntryId),
      )
        ? rows
        : windowed;
    const groupedRows = applyBackgroundActivityGroups(visibleRows, input, previous.result);
    const stable = computeStableMessagesTimelineRows(groupedRows, previous);
    currentIdentity = identity;
    currentSource = rows;
    currentInput = input;
    currentStable = stable;
    return stable.result;
  };
}

export function useStableRows(
  rows: MessagesTimelineRow[],
  identity: string,
  input: StableTimelineRowsInput,
): MessagesTimelineRow[] {
  const [project] = useState(createStableRowsProjector);
  return project(rows, identity, input);
}

type StableTimelineRowsInput = Parameters<typeof applyBackgroundActivityGroups>[1] & {
  readonly pendingApprovalRequestIds: NonNullable<
    MessagesTimelineRowsInput["pendingApprovalRequestIds"]
  >;
  readonly isWorking: boolean;
  readonly runlessWorkActive: boolean;
  readonly toolCallVisibility: Exclude<MessagesTimelineRowsInput["toolCallVisibility"], undefined>;
  readonly revealedMessageId: Exclude<MessagesTimelineRowsInput["revealedMessageId"], undefined>;
  readonly workingHistoryKey: string | null;
  readonly windowlessCitation: boolean;
  readonly activeFindEntryId: string | null;
};

export function useTimelineSlashCommandCatalog(
  commands: SlashCommandCatalog["commands"],
  skills: SlashCommandCatalog["skills"],
): SlashCommandCatalog {
  // Projection only reads names; provider pushes must not invalidate streaming rows.
  const key = JSON.stringify([
    commands.map((command) => command.name),
    skills.map((skill) => skill.name),
  ]);
  const [state, setState] = useState({ key, catalog: { commands, skills } });
  if (state.key === key) return state.catalog;
  const catalog = { commands, skills };
  setState({ key, catalog });
  return catalog;
}
