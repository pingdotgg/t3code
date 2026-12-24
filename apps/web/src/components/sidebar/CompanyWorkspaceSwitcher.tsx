import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, plural, part } from "gt-react";
import {
  BuildingIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  Code2Icon,
  FolderIcon,
  FolderPlusIcon,
  LayersIcon,
  Link2Icon,
  MessageSquareIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import { memo, useState } from "react";

import {
  resolveCompanyHierarchy,
  setActiveCompanyKey,
  useActiveCompanyKey,
} from "~/companyWorkspace";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { companyProjectOf } from "../companyHub/CompanySetup";
import {
  AddCompanyProjectDialog,
  CreateCompanyDialog,
} from "../companyHub/CompanyWorkspaceDialogs";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebar } from "../ui/sidebar";

export const CompanyWorkspaceSwitcher = memo(function CompanyWorkspaceSwitcher(props: {
  readonly projectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly selectedProjectScopeKeys?: ReadonlyArray<string> | undefined;
  readonly onSelectProjectScope?: ((keys: readonly string[]) => void) | undefined;
  readonly onWorkspaceChanged?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const handleNewThread = useNewThreadHandler();

  const activeCompanyKey = useActiveCompanyKey();
  const hierarchy = resolveCompanyHierarchy(props.projectGroups);
  const activeEntry =
    activeCompanyKey !== null ? (hierarchy.byCompanyKey.get(activeCompanyKey) ?? null) : null;

  const [createCompanyOpen, setCreateCompanyOpen] = useState(false);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectMode, setAddProjectMode] = useState<"create" | "attach" | "codebase">("create");

  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  const selectCompany = (projectKey: string | null) => {
    setActiveCompanyKey(projectKey);
    props.onWorkspaceChanged?.();
  };

  const openCompanySettings = (projectKey?: string) => {
    closeMobile();
    if (projectKey !== undefined) {
      setActiveCompanyKey(projectKey);
    }
    void navigate({
      to: "/settings/company",
      search: { project: projectKey, machine: undefined, checkout: undefined },
    });
  };

  const startThreadInGroup = (group: SidebarProjectSnapshot) => {
    closeMobile();
    const target = companyProjectOf(group);
    void handleNewThread(scopeProjectRef(target.environmentId, target.id));
  };

  const selectedKeys = props.selectedProjectScopeKeys ?? [];
  const isScopeSelected = (projectKey: string) =>
    selectedKeys.length === 1 && selectedKeys[0] === projectKey;

  const toggleProjectScope = (group: SidebarProjectSnapshot) => {
    if (!props.onSelectProjectScope) {
      startThreadInGroup(group);
      return;
    }
    props.onSelectProjectScope(isScopeSelected(group.projectKey) ? [] : [group.projectKey]);
  };

  const isOnActiveCompanySettings = activeEntry !== null && pathname === "/settings/company";

  return (
    <div className="flex flex-col gap-1">
      <div className="group/company-switcher relative flex items-center">
        <Menu>
          <MenuTrigger
            render={
              <button
                type="button"
                aria-label={gt`Switch company workspace`}
                data-testid="company-workspace-switcher"
                className={cn(
                  "flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left text-sm font-medium text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  activeEntry ? "pr-7" : undefined,
                )}
              />
            }
          >
            {activeEntry ? (
              <ProjectFavicon project={activeEntry.company} className="size-4 shrink-0" />
            ) : (
              <LayersIcon className="size-4 shrink-0 text-sidebar-muted-foreground" aria-hidden />
            )}
            <span className="min-w-0 flex-1 truncate">
              {activeEntry ? activeEntry.company.displayName : <T>All workspaces</T>}
            </span>
            <ChevronsUpDownIcon
              className="size-3.5 shrink-0 text-sidebar-muted-foreground"
              aria-hidden
            />
          </MenuTrigger>
          <MenuPopup align="start" className="w-[min(16rem,var(--available-width))]">
            <MenuItem onClick={() => selectCompany(null)}>
              <LayersIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate">
                <T>All workspaces</T>
              </span>
              {activeEntry === null ? (
                <CheckIcon className="size-3.5 shrink-0" aria-hidden />
              ) : null}
            </MenuItem>

            {hierarchy.companies.length > 0 ? <MenuSeparator /> : null}

            {hierarchy.companies.map((entry) => {
              const isSelected = activeEntry?.company.projectKey === entry.company.projectKey;
              return (
                <MenuItem
                  key={entry.company.projectKey}
                  onClick={() => selectCompany(entry.company.projectKey)}
                >
                  <ProjectFavicon project={entry.company} className="size-4 shrink-0" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm">{entry.company.displayName}</span>
                    <span className="truncate text-2xs text-muted-foreground">
                      {entry.codebase
                        ? `${entry.codebase.displayName} · ${gt`${plural(
                            { count: entry.projects.length },
                            {
                              one: part`${{ count: entry.projects.length }} project`,
                              other: part`${{ count: entry.projects.length }} projects`,
                            },
                          )}`}`
                        : gt`${plural(
                            { count: entry.projects.length },
                            {
                              one: part`${{ count: entry.projects.length }} project`,
                              other: part`${{ count: entry.projects.length }} projects`,
                            },
                          )}`}
                    </span>
                  </span>
                  {isSelected ? <CheckIcon className="size-3.5 shrink-0" aria-hidden /> : null}
                </MenuItem>
              );
            })}

            <MenuSeparator />

            {activeEntry ? (
              <MenuItem onClick={() => openCompanySettings(activeEntry.company.projectKey)}>
                <SettingsIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">
                  <T>Company settings</T>
                </span>
              </MenuItem>
            ) : null}

            <MenuItem onClick={() => openCompanySettings(undefined)}>
              <BuildingIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">
                <T>Manage companies</T>
              </span>
            </MenuItem>

            <MenuItem onClick={() => setCreateCompanyOpen(true)}>
              <PlusIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">
                <T>New company</T>
              </span>
            </MenuItem>
          </MenuPopup>
        </Menu>

        {activeEntry ? (
          <span
            className={cn(
              "absolute inset-y-0 right-1 flex items-center transition-opacity",
              isOnActiveCompanySettings
                ? "opacity-100"
                : "opacity-0 focus-within:opacity-100 group-hover/company-switcher:opacity-100 pointer-coarse:opacity-100",
            )}
          >
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Company settings for ${{ company: activeEntry.company.displayName }}`}
                  aria-current={isOnActiveCompanySettings ? "page" : undefined}
                  onClick={() => openCompanySettings(activeEntry.company.projectKey)}
                />
              }
              label={<T>Company settings</T>}
            >
              <SettingsIcon aria-hidden />
            </SharedTooltipTrigger>
          </span>
        ) : null}
      </div>

      {activeEntry ? (
        <div className="flex flex-col gap-0.5 pl-1">
          <div className="group/company-general relative flex items-center">
            <button
              type="button"
              onClick={() => toggleProjectScope(activeEntry.company)}
              aria-pressed={isScopeSelected(activeEntry.company.projectKey)}
              className={cn(
                "flex h-7 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) pr-7 text-left text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isScopeSelected(activeEntry.company.projectKey)
                  ? "bg-sidebar-row-hover font-medium text-sidebar-foreground"
                  : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
              )}
            >
              <MessageSquareIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate">
                <T>General</T>
              </span>
            </button>
            <span className="absolute inset-y-0 right-1 flex items-center opacity-0 focus-within:opacity-100 group-hover/company-general:opacity-100 pointer-coarse:opacity-100">
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`New general thread in ${{ company: activeEntry.company.displayName }}`}
                    onClick={() => startThreadInGroup(activeEntry.company)}
                  />
                }
                label={<T>New general thread</T>}
              >
                <PlusIcon aria-hidden />
              </SharedTooltipTrigger>
            </span>
          </div>

          {activeEntry.codebase ? (
            <div className="group/company-codebase relative flex items-center">
              <button
                type="button"
                onClick={() => toggleProjectScope(activeEntry.codebase!)}
                aria-pressed={isScopeSelected(activeEntry.codebase.projectKey)}
                className={cn(
                  "flex h-7 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) pr-7 text-left text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  isScopeSelected(activeEntry.codebase.projectKey)
                    ? "bg-sidebar-row-hover font-medium text-sidebar-foreground"
                    : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
                )}
              >
                <Code2Icon className="size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{activeEntry.codebase.displayName}</span>
                <span className="shrink-0 text-3xs uppercase tracking-wider text-sidebar-muted-foreground/70 group-hover/company-codebase:hidden">
                  <T>Codebase</T>
                </span>
              </button>
              <span className="absolute inset-y-0 right-1 flex items-center opacity-0 focus-within:opacity-100 group-hover/company-codebase:opacity-100 pointer-coarse:opacity-100">
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`New coding thread in ${{ codebase: activeEntry.codebase.displayName }}`}
                      onClick={() => startThreadInGroup(activeEntry.codebase!)}
                    />
                  }
                  label={<T>New coding thread</T>}
                >
                  <PlusIcon aria-hidden />
                </SharedTooltipTrigger>
              </span>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setAddProjectMode("codebase");
                setAddProjectOpen(true);
              }}
              className="flex h-7 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left text-xs text-sidebar-muted-foreground/80 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Link2Icon className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate">
                <T>Link codebase</T>
              </span>
            </button>
          )}

          <div className="mt-1 flex items-center justify-between px-(--sidebar-row-content-inset) py-0.5">
            <span className="text-3xs font-medium uppercase tracking-wider text-sidebar-muted-foreground/70">
              <T>Projects</T>
            </span>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  className="size-5"
                  aria-label={gt`Add project to ${{ company: activeEntry.company.displayName }}`}
                  onClick={() => {
                    setAddProjectMode("create");
                    setAddProjectOpen(true);
                  }}
                />
              }
              label={<T>Add project</T>}
            >
              <FolderPlusIcon className="size-3" aria-hidden />
            </SharedTooltipTrigger>
          </div>

          {activeEntry.projects.length > 0 ? (
            activeEntry.projects.map((project) => {
              const selected = isScopeSelected(project.projectKey);
              return (
                <div
                  key={project.projectKey}
                  className="group/company-project relative flex items-center"
                >
                  <button
                    type="button"
                    onClick={() => toggleProjectScope(project)}
                    aria-pressed={selected}
                    className={cn(
                      "flex h-7 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) pr-7 text-left text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected
                        ? "bg-sidebar-row-hover font-medium text-sidebar-foreground"
                        : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
                    )}
                  >
                    <FolderIcon className="size-3.5 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{project.displayName}</span>
                  </button>
                  <span className="absolute inset-y-0 right-1 flex items-center opacity-0 focus-within:opacity-100 group-hover/company-project:opacity-100 pointer-coarse:opacity-100">
                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={gt`New thread in ${{ project: project.displayName }}`}
                          onClick={() => startThreadInGroup(project)}
                        />
                      }
                      label={<T>New thread</T>}
                    >
                      <PlusIcon aria-hidden />
                    </SharedTooltipTrigger>
                  </span>
                </div>
              );
            })
          ) : (
            <button
              type="button"
              onClick={() => {
                setAddProjectMode("create");
                setAddProjectOpen(true);
              }}
              className="flex h-6 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left text-xs text-sidebar-muted-foreground/75 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <PlusIcon className="size-3 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate">
                <T>New project</T>
              </span>
            </button>
          )}
        </div>
      ) : null}

      <CreateCompanyDialog
        open={createCompanyOpen}
        onOpenChange={setCreateCompanyOpen}
        candidateCodebases={hierarchy.standaloneProjects}
      />

      {activeEntry ? (
        <AddCompanyProjectDialog
          open={addProjectOpen}
          onOpenChange={setAddProjectOpen}
          company={activeEntry.company}
          attachableProjects={
            addProjectMode === "codebase"
              ? [...activeEntry.projects, ...hierarchy.standaloneProjects]
              : hierarchy.standaloneProjects
          }
          initialMode={addProjectMode}
        />
      ) : null}
    </div>
  );
});
