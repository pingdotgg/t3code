import * as Html from "effect/ui/html/Html";

import { I18n } from "../../i18n/I18n.ts";
import { AppClock } from "../../lib/appClock.ts";
import {
  StoredCollapsedGroups,
  StoredSearchHistory,
  StoredSettledShelf,
  StoredSidebarWidth,
  StoredSnoozedShelf,
  StoredWorkingShelf,
} from "./sidebarStored.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import {
  SearchThreadMessages,
  THREAD_SEARCH_DEBOUNCE,
  THREAD_SEARCH_MULTI_ENV_DEBOUNCE,
} from "../../queries/SearchThreadMessages.ts";
import { searchEnvironmentLabels } from "./sidebarDerive.ts";
import { sidebarThreadOf } from "./sidebarLogic.ts";
import { finalsOf, leasedPullRequestArgs } from "./sidebarRowLease.ts";
import {
  FinalPullRequestSummaries,
  LivePullRequestSummary,
} from "../../queries/LivePullRequestSummary.ts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { SidebarEvents, SidebarMessage, SidebarModel, SidebarProps } from "./sidebarSchema.ts";
import { StoredWrappedOpened } from "../wrapped/wrappedNotice.ts";

// Two letters reach the server only for titles below the older-settled cut.
const MESSAGE_SEARCH_MIN_LENGTH = 2;

/** The machines the message search asks for the search as typed now, one entry each. */
function messageSearchArgs(props: SidebarProps, model: SidebarModel) {
  const query = model.search.trim();
  if (query.length < MESSAGE_SEARCH_MIN_LENGTH) return [];
  const home = props.homeEnvironmentId ?? props.primaryEnvironmentId;
  const ids = new Set(props.projects.map((project) => project.environmentId));
  if (home !== null) ids.add(home);
  return [...ids].flatMap((environmentId) => {
    const scoped = model.projectScope.filter((ref) => ref.environmentId === environmentId);
    if (model.projectScope.length > 0 && scoped.length === 0) return [];
    const cut =
      props.olderSettledCuts?.find((entry) => entry.environmentId === environmentId)?.cut ??
      (environmentId === props.primaryEnvironmentId ? props.olderSettled : null) ??
      null;
    // The server matches older settled titles by this name too, as the sidebar's own ranking does.
    const label = searchEnvironmentLabels(model)?.[environmentId];
    return [
      {
        environmentId,
        query,
        ...(cut === null ? {} : { olderSettledBefore: cut.before }),
        ...(cut === null || label === undefined ? {} : { environmentLabel: label }),
        projectIds: scoped.map((ref) => ref.projectId),
      },
    ];
  });
}

/**
 * The sidebar's Schemas, reads and queries. `sidebarUpdate.ts` writes its update functions against
 * it, and `Sidebar.ts` finishes the component.
 */
export const SidebarDef = Html.component({
  name: "Sidebar",
  props: SidebarProps,
  model: SidebarModel,
  message: SidebarMessage,
  events: SidebarEvents,
  reads: {
    i18n: I18n,
    now: AppClock,
    storedWidth: StoredSidebarWidth,
    settledExpanded: StoredSettledShelf,
    snoozedExpanded: StoredSnoozedShelf,
    workingExpanded: StoredWorkingShelf,
    collapsedGroups: StoredCollapsedGroups,
    searchHistory: StoredSearchHistory,
    wrappedOpened: StoredWrappedOpened,
  },
  queries: {
    // apps/web's useThreadSearch: every machine with projects searches, each from its own older
    // settled cut and with the picked projects that are on it. Several machines wait longer
    // before they are asked.
    messageSearch: {
      queryMany: SearchThreadMessages,
      debounce: THREAD_SEARCH_DEBOUNCE,
      onChange: () => SidebarMessage.AnsweredMessageSearch(),
      args: ({ model, props }) => {
        const args = messageSearchArgs(props, model);
        return args.length === 1 ? args : [];
      },
    },
    messageSearchAcross: {
      queryMany: SearchThreadMessages,
      debounce: THREAD_SEARCH_MULTI_ENV_DEBOUNCE,
      onChange: () => SidebarMessage.AnsweredMessageSearch(),
      args: ({ model, props }) => {
        const args = messageSearchArgs(props, model);
        return args.length > 1 ? args : [];
      },
    },
    // Merged summaries, which apps/web stops refreshing.
    finalPullRequests: {
      query: FinalPullRequestSummaries,
      args: () => ({}),
      restore: false,
    },
    // apps/web's row lease: only rows near the list's visible part read their pull request live.
    livePullRequests: {
      queryMany: LivePullRequestSummary,
      args: ({ model, props, queries }) => {
        const answered = [...queries.messageSearch, ...queries.messageSearchAcross].flatMap(
          ({ result }) =>
            AsyncResult.isSuccess(result) ? result.value.threads.map(sidebarThreadOf) : [],
        );
        const leased = new Set(model.leasedRows);
        if (props.selectedThread !== null) leased.add(threadKey(props.selectedThread));
        if (model.searchHighlight !== null) leased.add(model.searchHighlight);
        return leasedPullRequestArgs({
          threads: [...props.threads, ...model.olderSettled.threads, ...answered],
          leased,
          search: model.search,
          configs: queries.configs,
          finals: finalsOf(queries.finalPullRequests),
        });
      },
      restore: false,
    },
    // The primary server's keymap, which the sidebar's shortcuts and their labels follow.
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.primaryEnvironmentId === null
          ? undefined
          : { environmentId: props.primaryEnvironmentId },
      restore: false,
    },
    // apps/web shows Pull requests while any server answers, and Issues when one supports them.
    configs: {
      queryMany: LiveServerConfig,
      args: ({ props }) => {
        const ids = new Set(props.projects.map((project) => project.environmentId));
        if (props.primaryEnvironmentId !== null) ids.add(props.primaryEnvironmentId);
        return [...ids].map((environmentId) => ({ environmentId }));
      },
      restore: false,
    },
  },
  restore: (model) => ({
    ...model,
    menu: null,
    intentThread: null,
    renaming: null,
    confirm: null,
    customSnooze: null,
    groupDialog: null,
    dragging: null,
    draggingGroup: null,
    dropSlot: null,
    jumpHints: false,
    recentSwitcher: null,
    error: null,
  }),
});
