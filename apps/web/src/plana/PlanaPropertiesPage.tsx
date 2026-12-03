import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { Building2Icon, ChevronRightIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { openCommandPalette } from "../commandPaletteBus";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/ui/input-group";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useAllEnvironmentShellsBootstrapped, useVisibleThreadShells } from "../state/entities";
import { usePrimaryPlanaCapabilities } from "./capabilities";
import { usePlanaProperties } from "./useActiveProperty";

type PropertySort = "recent" | "name";

interface PropertyRowSummary {
  readonly project: EnvironmentProject;
  readonly key: string;
  readonly threadCount: number;
  readonly workingCount: number;
  readonly lastActivityMs: number;
}

const DATE_FORMATTER = new Intl.DateTimeFormat("sv-SE", { dateStyle: "medium" });

function formatLastActivity(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  return DATE_FORMATTER.format(new Date(timestampMs));
}

/* oxlint-disable t3code/no-untranslated-copy -- Plana Swedish domain copy */
export function PlanaPropertiesPage(): ReactNode {
  const { properties } = usePlanaProperties();
  const threads = useVisibleThreadShells();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const handleNewThread = useNewThreadHandler();
  const capabilities = usePrimaryPlanaCapabilities();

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
        row.project.workspaceRoot.toLocaleLowerCase("sv-SE").includes(normalizedQuery)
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

  const openProperty = (project: EnvironmentProject) => {
    void handleNewThread(scopeProjectRef(project.environmentId, project.id));
  };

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
              {capabilities.devCommands ? (
                <Button
                  onClick={() => openCommandPalette({ open: "add-project" })}
                  size="sm"
                  type="button"
                >
                  <PlusIcon className="size-4" />
                  Lägg till fastighet
                </Button>
              ) : null}
            </header>

            {properties.length === 0 ? (
              <Empty size="hero" className="flex-1">
                <EmptyHeader className="max-w-md">
                  <EmptyTitle>Inga fastigheter ännu</EmptyTitle>
                  <EmptyDescription>
                    Lägg till en fastighetsmapp för att komma igång med utredningar, handlingar och
                    samtal.
                  </EmptyDescription>
                  {capabilities.devCommands ? (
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
                  ) : null}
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
                        placeholder="Sök fastighet eller sökväg…"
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
                  <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-card px-6 py-12 text-center">
                    <p className="text-sm text-muted-foreground">
                      Inga fastigheter matchar ”{query.trim()}”.
                    </p>
                    <Button onClick={() => setQuery("")} size="xs" type="button" variant="outline">
                      Rensa sökning
                    </Button>
                  </div>
                ) : (
                  <div className="overflow-hidden rounded-xl border border-border bg-card">
                    <div className="hidden grid-cols-[minmax(0,1fr)_9rem_8rem_1.5rem] items-center gap-4 border-b border-border px-4 py-2.5 text-xs font-medium text-muted-foreground sm:grid">
                      <span>Fastighet</span>
                      <span>Samtal</span>
                      <span>Senast aktiv</span>
                      <span className="sr-only">Öppna</span>
                    </div>
                    <ul className="divide-y divide-border">
                      {rows.map((row) => (
                        <li key={row.key}>
                          <button
                            className="group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:grid-cols-[minmax(0,1fr)_9rem_8rem_1.5rem] sm:gap-4"
                            onClick={() => openProperty(row.project)}
                            type="button"
                          >
                            <div className="flex min-w-0 items-center gap-3">
                              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
                                <Building2Icon className="size-4" />
                              </span>
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-sm font-medium text-foreground">
                                  {row.project.title}
                                </p>
                                <p className="truncate text-xs text-muted-foreground">
                                  {row.project.workspaceRoot}
                                </p>
                              </div>
                            </div>

                            <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
                              <span className="tabular-nums">
                                {row.threadCount === 0
                                  ? "Inga samtal"
                                  : row.threadCount === 1
                                    ? "1 samtal"
                                    : `${row.threadCount} samtal`}
                              </span>
                              {row.workingCount > 0 ? (
                                <Badge size="sm" variant="info">
                                  Pågår
                                </Badge>
                              ) : null}
                            </div>

                            <span className="hidden text-xs text-muted-foreground tabular-nums sm:block">
                              {formatLastActivity(row.lastActivityMs)}
                            </span>

                            <ChevronRightIcon
                              aria-hidden="true"
                              className="size-4 justify-self-end text-muted-foreground/70 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                            />
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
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
