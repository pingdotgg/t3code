import { msg } from "gt-i18n";

export const OPTIONAL_NAVIGATION_ENTRIES = ["tasks", "pullRequests", "issues", "usage"] as const;

export const NAVIGATION_ENTRY_LABELS = {
  tasks: msg({ context: "sidebar link to tasks a manager thread runs with worker threads" })`Tasks`,
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "sidebar link to the list of issues" })`Issues`,
  usage: msg("Usage"),
};
