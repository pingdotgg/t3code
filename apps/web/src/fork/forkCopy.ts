// The fork does not translate: upstream files take the fork's English text from here.

export const FORK_SETTING_TITLES = {
  worktreeReflink: "Reflink worktrees",
  previewBrowserMode: "Preview browser",
  rightPanel: "Right panel",
  fileLinkPathDepth: "File link folders",
};

export const COMPACT_WHEN_IDLE_LABEL = "Compact when idle";
export const COMPACT_IDLE_THREADS_DESCRIPTION =
  "When to compact a large idle Claude thread: after you return, just before its prompt cache expires, when idle, or never. Each Claude provider can override this.";

export const OLD_READING_LABEL = "As of";
export const WORKERS_SHELF_LABEL = "Workers";

export const RIGHT_PANEL_SETTINGS_COPY = {
  intro:
    "These choices apply to this browser and override this machine's defaults. Letters work while the + menu or an empty panel is open.",
  section: "Menu items",
  resetAll: "Reset all",
  shown: "Shown",
  hidden: "Hidden",
  noLetter: "No letter",
  none: "none",
  byDefault: (value: string) => `Default (${value})`,
  resetItem: (label: string) => `Reset ${label} to default`,
  visibilityOf: (label: string) => `${label}: shown or hidden`,
  letterOf: (label: string) => `${label}: menu letter`,
};

export const SIDEBAR_LINKS_COPY = {
  title: "Pull requests and Issues",
  description:
    "Show the Pull requests and Issues buttons in the sidebar for this browser only. You can still open both pages from the command palette.",
  reset: "Reset Pull requests and Issues buttons to default",
  switchLabel: "Show Pull requests and Issues sidebar buttons",
  searchTerms:
    "pull requests pr prs issues sidebar buttons links show hide hidden whiteboard board",
};

export const TERMINAL_DRAWER_BUTTON_COPY = {
  section: "Top bar",
  title: "Terminal drawer button",
  description:
    "Show the terminal drawer button in the top-right bar for this browser only. You can still toggle the terminal drawer with its keyboard shortcut.",
  reset: "Reset terminal drawer button to default",
  switchLabel: "Show terminal drawer button in top bar",
  searchTerms: "terminal drawer button top bar titlebar toggle show hide hidden whiteboard board",
};
