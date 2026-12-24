import {
  type MobileSettingsPage,
  searchMobileSettings,
} from "@t3tools/client-runtime/mobile-settings-search";
import type { Msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

interface SettingsSearchRow {
  readonly id: string;
  readonly title: string;
  /** What the page holds besides its title and its single settings: `msg()` keywords. */
  readonly terms?: ReadonlyArray<string | Msg>;
}

const PAGES: ReadonlySet<string> = new Set<MobileSettingsPage>([
  "notifications",
  "general",
  "appearance",
  "thread-rows",
  "chat",
  "keyboard",
  "voice",
  "threads",
  "source-control",
  "worktrees",
  "maintenance",
  "labs",
  "about",
]);

const isPage = (id: string): id is MobileSettingsPage => PAGES.has(id);

export const searchSettings = <
  Row extends SettingsSearchRow,
  Section extends { readonly title?: string; readonly rows: ReadonlyArray<Row> },
>(
  sections: ReadonlyArray<Section>,
  query: string,
  resolve: MessageResolver,
) =>
  searchMobileSettings<Row, Section>(
    sections,
    ({ id, title, terms }) => ({ title, page: isPage(id) ? id : undefined, terms }),
    query,
    "nitro",
    resolve,
  );
