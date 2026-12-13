import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../../lib/utils";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../../state/environments";
import { CapyPageHeader, CapyPageShell } from "../CapyPage";
import { ExploreNotice } from "./ExploreKit";
import { PluginsTab } from "./PluginsTab";
import { SkillsTab } from "./SkillsTab";
import { ThemesTab } from "./ThemesTab";

export type ExploreTab = "plugins" | "skills" | "themes";

export function readExploreTab(raw: unknown): ExploreTab {
  return raw === "skills" || raw === "themes" ? raw : "plugins";
}

/** Capy's Explore page: MCP servers as plugins, provider skills, and the theme gallery. */
export function ExplorePage({ tab }: { tab: ExploreTab }) {
  const gt = useGT();
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const environmentId =
    primaryEnvironmentId !== null && connectedIds.includes(primaryEnvironmentId)
      ? primaryEnvironmentId
      : (connectedIds[0] ?? null);
  const [query, setQuery] = useState("");
  const setTab = (next: ExploreTab) => {
    setQuery("");
    void navigate({ to: "/explore", search: { tab: next }, replace: true });
  };

  const tabs: ReadonlyArray<{ value: ExploreTab; label: string }> = [
    { value: "plugins", label: gt`Plugins` },
    { value: "skills", label: gt`Skills` },
    { value: "themes", label: gt`Themes` },
  ];
  const heading = {
    plugins: {
      title: gt`Plugins`,
      subtitle: gt`Extend what your agents can do with your tools`,
      search: gt`Search plugins`,
    },
    skills: {
      title: gt`Skills`,
      subtitle: gt`Instructions agents use when a task matches`,
      search: gt`Search skills`,
    },
    themes: {
      title: gt`Themes`,
      subtitle: gt`Pick the colors for every window on this device`,
      search: gt`Search themes`,
    },
  }[tab];

  return (
    <CapyPageShell>
      <CapyPageHeader
        crumbs={[{ id: "explore", label: gt`Explore`, onClick: () => setTab("plugins") }]}
        title={heading.title}
      />
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto flex w-full max-w-200 flex-col gap-8 px-6 pt-14 pb-16">
          <div className="flex flex-col gap-5">
            <div className="flex items-start justify-between gap-6">
              <div className="flex min-w-0 flex-col gap-1">
                <h1 className="text-2xl font-medium text-foreground">{heading.title}</h1>
                <p className="text-ui text-muted-foreground">{heading.subtitle}</p>
              </div>
              <label className="flex h-8 w-56 shrink-0 items-center gap-2 rounded-md border border-input bg-card px-2.5 text-ui focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset">
                <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  placeholder={heading.search}
                  aria-label={heading.search}
                  className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
                />
              </label>
            </div>
            <div className="-mx-2 flex items-center gap-1" role="tablist">
              {tabs.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="tab"
                  aria-selected={option.value === tab}
                  onClick={() => setTab(option.value)}
                  className={cn(
                    "h-7 rounded-md px-2.5 text-ui font-medium transition-colors",
                    option.value === tab
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          {tab === "themes" ? (
            <ThemesTab query={query} />
          ) : environmentId === null ? (
            <ExploreNotice>{gt`Connect an environment to see its plugins and skills.`}</ExploreNotice>
          ) : tab === "plugins" ? (
            <PluginsTab key={environmentId} environmentId={environmentId} query={query} />
          ) : (
            <SkillsTab key={environmentId} environmentId={environmentId} query={query} />
          )}
        </div>
      </div>
    </CapyPageShell>
  );
}
