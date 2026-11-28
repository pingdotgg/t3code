import { msg } from "gt-react";
import type { SettingsSearchItem } from "../components/settings/settingsSearch";

// Separate items, not one array: each sits at its original slot so search tie order is unchanged.
export const COMPANION_PET_SEARCH_ITEM = {
  id: "companion-pet",
  title: msg("Companion pet"),
  to: "/settings/appearance",
  searchTerms: [msg("ascii blob floating drag mood companion")],
} as const satisfies SettingsSearchItem;

export const EMPTY_CHAT_ANIMATION_SEARCH_ITEM = {
  id: "empty-chat-animation",
  title: msg("Empty chat animation"),
  to: "/settings/appearance",
  searchTerms: [msg("ascii jcode blob logo idle")],
} as const satisfies SettingsSearchItem;
