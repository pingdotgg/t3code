import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { Building2Icon, ChevronRightIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { openCommandPalette } from "../commandPaletteBus";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { DiscoveryList, DiscoveryListRow } from "../components/ui/discovery-list";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/ui/input-group";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useAllEnvironmentShellsBootstrapped, useVisibleThreadShells } from "../state/entities";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { usePrimaryUiSurfaces } from "../uiSurfaces";
import { usePlanaProperties } from "./useActiveProperty";
import { useOpenPropertyOverview } from "./useOpenPropertyOverview";

type PropertySort = "recent" | "name";

interface PropertyRowSummary {
  readonly project: EnvironmentProject;
  readonly key: string;
  readonly threadCount: number;
  readonly workingCount: number;
  readonly lastActivityMs: number;
}

function formatLastActivity(timestampMs: number, messages: ReturnType<typeof useMessages>): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  return formatRelativeTimeLabel(new Date(timestampMs).toISOString(), undefined, messages);
}

/* oxlint-disable t3code/no-untranslated-copy -- Plana Swedish domain copy */
export function PlanaPropertiesPage(): ReactNode {
  const messages = useMessages();
  const { properties } = usePlanaProperties();
  const threads = useVisibleThreadShells();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const openProperty = useOpenPropertyOverview();
  const devVisible = usePrimaryUiSurfaces().visible("dev");

  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<PropertySort>("recent");

  if (properties.length === 0 && !bootstrapped) {
    return null;
  }

  const statsByProjectKey = new Map<
    string,
    { threadCount: number; workingCount: number; lastActivityMs: number }
  >();
  for (const thread of threads) {
    const key = scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
    const current = statsByProjectKey.get(key) ?? {
      threadCount: 0,
      workingCount: 0,
      lastActivityMs: 0,
    };
    const updatedMs = Date.parse(thread.updatedAt);
    statsByProjectKey.set(key, {
      threadCount: current.threadCount + 1,
      workingCount: current.workingCount + (isThreadWorking(thread) ? 1 : 0),
      lastActivityMs: Number.isFinite(updatedMs)
        ? Math.max(current.lastActivityMs, updatedMs)
        : current.lastActivityMs,
    });
  }

  const normalizedQuery = query.trim().toLocaleLowerCase("sv-SE");
  const rows: PropertyRowSummary[] = properties
    .map((project) => {
      const key = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
      const stats = statsByProjectKey.get(key);
      const projectUpdatedMs = Date.parse(project.updatedAt);
      const fallbackMs = Number.isFinite(projectUpdatedMs) ? projectUpdatedMs : 0;
      return {
        project,
        key,
        threadCount: stats?.threadCount ?? 0,
        workingCount: stats?.workingCount ?? 0,
        lastActivityMs: Math.max(stats?.lastActivityMs ?? 0, fallbackMs),
      };
    })
    .filter((row) => {
      if (!normalizedQuery) return true;
      return (
        row.project.title.toLocaleLowerCase("sv-SE").includes(normalizedQuery) ||
        (devVisible &&
          row.project.workspaceRoot.toLocaleLowerCase("sv-SE").includes(normalizedQuery))
      );
    })
    .toSorted((a, b) => {
      if (sort === "name") {
        return a.project.title.localeCompare(b.project.title, "sv-SE");
      }
      if (b.lastActivityMs !== a.lastActivityMs) {
        return b.lastActivityMs - a.lastActivityMs;
      }
      return a.project.title.localeCompare(b.project.title, "sv-SE");
    });

  const contentArea = workspaceAreaProps("home", 1, "Fastigheter");

  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="wide" className="min-h-full">
            <header className="flex flex-wrap items-end justify-between gap-4 pt-2">
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2.5">
                  <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                    Fastigheter
                  </h1>
                  {properties.length > 0 ? (
                    <Badge size="sm" variant="secondary">
                      {properties.length}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-sm text-muted-foreground">
                  Välj en fastighet för att arbeta med samtal och underlag.
                </p>
              </div>
              <Button
                onClick={() => openCommandPalette({ open: "add-project" })}
                size="sm"
                type="button"
              >
                <PlusIcon className="size-4" />
                Lägg till fastighet
              </Button>
            </header>

            {properties.length === 0 ? (
              <Empty size="hero" className="flex-1">
                <EmptyHeader className="max-w-md">
                  <EmptyTitle>Inga fastigheter ännu</EmptyTitle>
                  <EmptyDescription>
                    Lägg till en fastighetsmapp för att komma igång med utredningar, handlingar och
                    samtal.
                  </EmptyDescription>
                  <div className="mt-5 flex justify-center">
                    <Button
                      onClick={() => openCommandPalette({ open: "add-project" })}
                      size="sm"
                      type="button"
                    >
                      <PlusIcon className="size-4" />
                      Lägg till fastighet
                    </Button>
                  </div>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="min-w-56 flex-1">
                    <InputGroup>
                      <InputGroupAddon align="inline-start">
                        <SearchIcon className="size-4 text-muted-foreground" />
                      </InputGroupAddon>
                      <InputGroupInput
                        aria-label="Sök fastighet"
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={devVisible ? "Sök fastighet eller sökväg…" : "Sök fastighet…"}
                        type="text"
                        value={query}
                      />
                      {query ? (
                        <InputGroupAddon align="inline-end">
                          <Button
                            aria-label="Rensa sökning"
                            onClick={() => setQuery("")}
                            size="icon-xs"
                            type="button"
                            variant="ghost"
                          >
                            <XIcon className="size-3.5" />
                          </Button>
                        </InputGroupAddon>
                      ) : null}
                    </InputGroup>
                  </div>
                  <div className="flex items-center gap-1" role="group" aria-label="Sortera">
                    <Button
                      onClick={() => setSort("recent")}
                      size="sm"
                      type="button"
                      variant={sort === "recent" ? "secondary" : "ghost"}
                    >
                      Senast aktiv
                    </Button>
                    <Button
                      onClick={() => setSort("name")}
                      size="sm"
                      type="button"
                      variant={sort === "name" ? "secondary" : "ghost"}
                    >
                      Namn A–Ö
                    </Button>
                  </div>
                </div>

                {rows.length === 0 ? (
                  <Empty>
                    <EmptyHeader>
                      <EmptyDescription>
                        Inga fastigheter matchar ”{query.trim()}”.
                      </EmptyDescription>
                      <div className="mt-3 flex justify-center">
                        <Button
                          onClick={() => setQuery("")}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          Rensa sökning
                        </Button>
                      </div>
                    </EmptyHeader>
                  </Empty>
                ) : (
                  <DiscoveryList>
                    {rows.map((row) => (
                      <DiscoveryListRow
                        action={
                          <span className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
                            {row.workingCount > 0 ? (
                              <Badge size="sm" variant="info">
                                Pågår
                              </Badge>
                            ) : null}
                            <span className="hidden tabular-nums sm:inline">
                              {row.threadCount === 0
                                ? "Inga samtal"
                                : row.threadCount === 1
                                  ? "1 samtal"
                                  : `${row.threadCount} samtal`}
                            </span>
                            <span className="hidden w-24 text-right tabular-nums sm:inline">
                              {formatLastActivity(row.lastActivityMs, messages)}
                            </span>
                            <ChevronRightIcon aria-hidden="true" className="size-4" />
                          </span>
                        }
                        description={devVisible ? row.project.workspaceRoot : null}
                        icon={
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
                            <Building2Icon className="size-4" />
                          </span>
                        }
                        key={row.key}
                        onClick={() => openProperty(row.project)}
                        title={row.project.title}
                      />
                    ))}
                  </DiscoveryList>
                )}
              </>
            )}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}
/* oxlint-enable t3code/no-untranslated-copy */
