import { useLocale, useMessages } from "gt-react";
import { useState } from "react";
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
import { visibleSwitchRunId, type HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import type { RunId } from "@t3tools/contracts";
import type { TimelineEntry } from "../../session-logic";
import { type SlashCommandCatalog } from "./timelineSlashCommands";
import { shallow } from "zustand/vanilla/shallow";

const EMPTY_TIMELINE_RUNS: ReadonlyArray<HandoffTimelineRun> = [];

export function useStableHandoffRuns(
  runs: ReadonlyArray<HandoffTimelineRun>,
  timelineEntries: ReadonlyArray<TimelineEntry>,
) {
  const [state, setState] = useState(() => ({
    source: null as ReadonlyArray<HandoffTimelineRun> | null,
    entries: null as ReadonlyArray<TimelineEntry> | null,
    signature: "",
    value: { runs: EMPTY_TIMELINE_RUNS, shownRunIds: new Set<RunId>() },
  }));
  if (state.source === runs && state.entries === timelineEntries) return state.value;
  const shownRunIds = new Set<RunId>();
  for (const entry of timelineEntries) {
    if (entry.kind !== "event" && entry.kind !== "message") continue;
    const runId = entry.projectedItem ? visibleSwitchRunId(entry.projectedItem.item) : null;
    if (runId !== null) shownRunIds.add(runId);
  }
  const signature = handoffRunsSignature(runs, shownRunIds);
  const value =
    signature === state.signature
      ? state.value
      : {
          runs: runs.map(({ id, ordinal, providerInstanceId, modelSelection, status }) => ({
            id,
            ordinal,
            providerInstanceId,
            modelSelection,
            status,
          })),
          shownRunIds,
        };
  setState({ source: runs, entries: timelineEntries, signature, value });
  return value;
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
  const [state, setState] = useState(() => ({
    identity,
    input,
    locale,
    projection: deriveMessagesTimelineRowsWithState(input, null, resolve),
  }));
  const reusable = state.identity === identity && state.locale === locale;
  if (reusable && sameRowsInput(state.input, input)) {
    return state.projection.rows;
  }
  const projection = deriveMessagesTimelineRowsWithState(
    input,
    reusable ? state.projection : null,
    resolve,
  );
  setState({ identity, input, locale, projection });
  return projection.rows;
}

export function useStableRows(
  rows: MessagesTimelineRow[],
  identity: string,
  input: StableTimelineRowsInput,
): MessagesTimelineRow[] {
  const [state, setState] = useState<{
    readonly identity: string;
    readonly source: MessagesTimelineRow[] | null;
    readonly input: StableTimelineRowsInput | null;
    readonly stable: StableMessagesTimelineRowsState;
    readonly holdAnswers: boolean;
  }>({
    identity,
    source: null,
    input: null,
    stable: { byId: new Map(), result: [] },
    holdAnswers: false,
  });
  if (state.identity === identity && state.source === rows && state.input !== null) {
    const {
      expandedWorkGroupIds: previousGroups,
      pendingApprovalRequestIds: previousApprovals,
      childApprovalThreadIds: previousChildApprovals,
      ...previousInput
    } = state.input;
    const {
      expandedWorkGroupIds: nextGroups,
      pendingApprovalRequestIds: nextApprovals,
      childApprovalThreadIds: nextChildApprovals,
      ...nextInput
    } = input;
    if (
      shallow(previousGroups, nextGroups) &&
      shallow(previousApprovals, nextApprovals) &&
      shallow(previousChildApprovals, nextChildApprovals) &&
      shallow(previousInput, nextInput)
    ) {
      return state.stable.result;
    }
  }
  const previous = state.identity === identity ? state.stable : { byId: new Map(), result: [] };
  // Labs fold off: the running turn streams in place and wake-ups keep their rows, like main.
  if (!input.turnWorkFold) {
    const stable = computeStableMessagesTimelineRows(rows, previous);
    setState({ identity, source: rows, input, stable, holdAnswers: false });
    return stable.result;
  }
  const windowed = input.windowlessCitation
    ? rows
    : applyWorkingWindow(rows, input, input.workingHistoryKey);
  const visibleRows =
    input.activeFindEntryId !== null &&
    windowed.some(
      (row) =>
        row.kind === "working" &&
        (row.window?.items.some((item) => item.id === input.activeFindEntryId) ||
          row.window?.warnings.some((warning) => warning.id === input.activeFindEntryId)),
    )
      ? rows
      : windowed;
  // Read when the timeline changes, so returning to the end does not pull an answer from view.
  const holdAnswers =
    state.identity === identity && state.input?.timelineEntries === input.timelineEntries
      ? state.holdAnswers
      : !input.following;
  const groupedRows = applyBackgroundActivityGroups(
    visibleRows,
    { ...input, holdAnswers },
    previous.result,
  );
  const stable = computeStableMessagesTimelineRows(groupedRows, previous);
  setState({ identity, source: rows, input, stable, holdAnswers });
  return stable.result;
}

type StableTimelineRowsInput = Parameters<typeof applyBackgroundActivityGroups>[1] & {
  readonly pendingApprovalRequestIds: NonNullable<
    MessagesTimelineRowsInput["pendingApprovalRequestIds"]
  >;
  readonly childApprovalThreadIds: NonNullable<MessagesTimelineRowsInput["childApprovalThreadIds"]>;
  readonly isWorking: boolean;
  readonly runlessWorkActive: boolean;
  readonly toolCallVisibility: Exclude<MessagesTimelineRowsInput["toolCallVisibility"], undefined>;
  readonly revealedMessageId: Exclude<MessagesTimelineRowsInput["revealedMessageId"], undefined>;
  readonly workingHistoryKey: string | null;
  readonly windowlessCitation: boolean;
  readonly activeFindEntryId: string | null;
  readonly turnWorkFold: boolean;
  readonly following: boolean;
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
