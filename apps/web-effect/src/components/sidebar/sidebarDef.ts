import { Html } from "effect/ui/html";

import { I18n } from "../../i18n/I18n.ts";
import { SidebarClock } from "./sidebarClock.ts";
import {
  StoredSettledShelf,
  StoredSidebarWidth,
  StoredSnoozedShelf,
  StoredWorkingShelf,
} from "./sidebarStored.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { SearchThreadMessages } from "../../queries/SearchThreadMessages.ts";
import { SidebarEvents, SidebarMessage, SidebarModel, SidebarProps } from "./sidebarSchema.ts";

// Two letters reach the server only for titles below the older-settled cut.
const MESSAGE_SEARCH_MIN_LENGTH = 2;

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
    now: SidebarClock,
    storedWidth: StoredSidebarWidth,
    settledExpanded: StoredSettledShelf,
    snoozedExpanded: StoredSnoozedShelf,
    workingExpanded: StoredWorkingShelf,
  },
  queries: {
    // Older settled threads search on the primary (with none, the first machine), as they page
    // in from it.
    messageSearch: {
      query: SearchThreadMessages,
      debounce: "200 millis",
      args: ({ model, props }) => {
        const query = model.search.trim();
        const environmentId = props.homeEnvironmentId ?? props.primaryEnvironmentId;
        return query.length < MESSAGE_SEARCH_MIN_LENGTH || environmentId === null
          ? undefined
          : {
              environmentId,
              query,
              ...(props.olderSettled == null
                ? {}
                : { olderSettledBefore: props.olderSettled.before }),
              projectIds: model.projectScope.map((ref) => ref.projectId),
            };
      },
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
    dragging: null,
    jumpHints: false,
    error: null,
  }),
});
