import { msg } from "gt-react";

import type { SettingsSearchItem } from "./settingsSearch";

export const NEW_PROJECTS_SETTINGS_SEARCH_ITEMS = [
  {
    id: "new-projects-directory",
    title: msg("New projects directory"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [
      msg("New projects"),
      msg("new project directory folder browser root path default scaffold repository"),
    ],
  },
  {
    id: "add-project-starts-in",
    title: msg("Add project starts in"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [msg("New projects"), msg("base directory folder browser path home")],
  },
  {
    id: "ghq-clone-layout",
    title: msg("Clone into host folders"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [
      msg("New projects"),
      msg("ghq clone destination host owner repository root layout"),
    ],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
