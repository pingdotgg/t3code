import { Link } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";

import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { SettingsSearch } from "./SettingsSearchField";
import { SettingsAccount, SettingsAttention } from "./SettingsSidebarNav";
import {
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_SUMMARIES,
  settingsNavGroups,
} from "./settingsSearch";
import { SETTINGS_SECTION_ICONS } from "./settingsSectionIcons";
import { focusSettingsPageTitle, settingsPageTitleRef } from "./settingsPageTitle";
import { handleSettingsSectionKeyDown } from "./settingsSectionNavigation";
import { useHasSecretProvidersEnvironment } from "./useAvailableSettingsSearchItems";
import { useSettingsSectionPrefetch } from "./useSettingsSectionPrefetch";

/** The start page of the overview layout: every settings page, by group, and search over them. */
export function SettingsOverview() {
  const m = useMessages();
  const preloadSection = useSettingsSectionPrefetch();
  const groups = settingsNavGroups(useHasSecretProvidersEnvironment());
  return (
    <div className="topbar-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto">
      <WorkspacePageContainer width="wide" className="gap-8">
        <h1
          ref={settingsPageTitleRef}
          tabIndex={-1}
          data-settings-page-title="/settings"
          data-workspace-focus-default=""
          className="-mx-1 w-fit rounded-sm px-1 text-2xl font-semibold tracking-tight outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <T>Settings</T>
        </h1>
        <SettingsSearch pathname="/settings" variant="page">
          <div className="flex flex-col gap-8 pt-3" onKeyDown={handleSettingsSectionKeyDown}>
            <SettingsAttention />
            <div className="gap-x-12 @3xl/settings-page:columns-2">
              {groups.map((group) => (
                <section
                  key={group.id}
                  aria-labelledby={`settings-overview-${group.id}`}
                  className="mb-9 break-inside-avoid"
                >
                  <h2
                    id={`settings-overview-${group.id}`}
                    className="border-b border-border/60 px-2 pb-2 text-sm font-medium text-foreground"
                  >
                    {m(group.heading)}
                  </h2>
                  <ul className="mt-1.5 flex flex-col">
                    {group.paths.map((to) => {
                      const Icon = SETTINGS_SECTION_ICONS[to];
                      return (
                        <li key={to}>
                          <Link
                            to={to}
                            data-settings-section={to}
                            onClick={(event) => {
                              if (event.detail === 0) focusSettingsPageTitle(to);
                            }}
                            onPointerEnter={() => preloadSection(to)}
                            onFocus={() => preloadSection(to)}
                            className="group/section flex items-start gap-3 rounded-lg px-2 py-2.5 outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground group-hover/section:text-foreground" />
                            <span className="min-w-0">
                              <span className="block text-sm font-medium text-foreground">
                                {m(SETTINGS_NAV_LABELS[to])}
                              </span>
                              <span className="mt-0.5 block text-pretty text-xs text-muted-foreground">
                                {m(SETTINGS_SECTION_SUMMARIES[to])}
                              </span>
                            </span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
            <SettingsAccount />
          </div>
        </SettingsSearch>
      </WorkspacePageContainer>
    </div>
  );
}
