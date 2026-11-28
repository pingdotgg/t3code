import { msg } from "gt-i18n";

export const OPTIONAL_NAVIGATION_ENTRIES = ["pullRequests", "issues", "usage"] as const;

export const NAVIGATION_ENTRY_LABELS = {
  pullRequests: msg("Pull requests"),
  issues: msg("Issues", { $context: "sidebar link to the list of issues" }),
  usage: msg("Usage"),
};
