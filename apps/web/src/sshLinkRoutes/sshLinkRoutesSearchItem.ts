import { msg } from "gt-react";

import type { SettingsSearchItem } from "../components/settings/settingsSearch";

export const SSH_LINK_ROUTES_SEARCH_ITEM = {
  id: "ssh-link-routes",
  title: msg("Keep SSH machines linked"),
  to: "/settings/connections",
  searchTerms: [msg("ssh devbox link move thread continue another machine tunnel route")],
  desktopOnly: true,
} as const satisfies SettingsSearchItem;
