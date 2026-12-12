import { msg } from "gt-i18n";

export const OPTIONAL_NAVIGATION_ENTRIES = [
  "pullRequests",
  "issues",
  "workflows",
  "usage",
] as const;

export const NAVIGATION_ENTRY_LABELS = {
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "sidebar link to the list of issues" })`Issues`,
  workflows: msg("Workflows"),
  usage: msg("Usage"),
};
