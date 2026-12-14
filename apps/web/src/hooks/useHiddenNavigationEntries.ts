import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { useLocalStorage } from "./useLocalStorage";

export const WEB_OPTIONAL_NAVIGATION_ENTRIES = [
  ...OPTIONAL_NAVIGATION_ENTRIES,
  "automations",
] as const;
export const WEB_NAVIGATION_ENTRY_LABELS = {
  ...NAVIGATION_ENTRY_LABELS,
  automations: msg("Automations"),
};

const HiddenNavigationEntries = Schema.Array(Schema.Literals(WEB_OPTIONAL_NAVIGATION_ENTRIES));
const DEFAULT_HIDDEN_ENTRIES: typeof HiddenNavigationEntries.Type = [];

export function useHiddenNavigationEntries() {
  return useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    HiddenNavigationEntries,
  );
}
