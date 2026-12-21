import { msg } from "gt-i18n";

// Matches apps/mobile's exact source strings (ASCII `...`) and context tags so existing catalogs resolve unchanged.
export const PULL_REQUEST_COMPLETION_COPY = {
  mention: {
    pending: msg("Searching users..."),
    failed: msg("Couldn't search users on the host"),
    none: msg("No matching users"),
  },
  reference: {
    pending: msg("Searching..."),
    failed: msg("Couldn't search the host"),
    none: msg("No matching issues or change requests"),
  },
} as const;

export const PULL_REQUEST_COMPLETION_STATE = {
  open: msg({ context: "issue or pull request state" })`Open`,
  closed: msg({ context: "issue or pull request state" })`Closed`,
  merged: msg({ context: "issue or pull request state" })`Merged`,
} as const;
