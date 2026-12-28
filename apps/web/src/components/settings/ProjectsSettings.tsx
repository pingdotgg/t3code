import { useSettingsSubsection } from "./settingsSearch";
import { useState, useRef } from "react";
import { foldSearchText } from "@t3tools/shared/path";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { SettingsListIntro } from "./SettingsListIntro";
import { FolderOpenIcon, PinIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";

import { openCommandPalette } from "../../commandPaletteBus";
import { useRemoveProjectMembers } from "../../hooks/useRemoveProjectMembers";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { ProjectFavicon } from "../ProjectFavicon";
import { StartTruncatedPath } from "../StartTruncatedPath";
import { Button } from "../ui/button";
import { ProjectActionsSettings } from "./ProjectActionsSettings";
import { NewProjectRows } from "./NewProjectSettings";
import { ProjectMachineNote } from "./ProjectMachineNote";
import { ProjectMenuItems } from "./ProjectMenuItems";
import { projectOverridesByPage } from "./projectOverrides";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { scopeProjectSettingsGroup } from "./ProjectSettingsPanel.logic";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsItem } from "./SettingsItem";
import { SettingsEnvironmentPicker } from "./SettingsScopeSentence";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  rememberedSettingsListQuery,
  rememberSettingsListRow,
  settingsListRowRef,
} from "./settingsListReturn";
import {
  ALL_ENVIRONMENTS_VALUE,
  ALL_PROJECTS_VALUE,
  projectScopeMenuGroups,
  selectEnvironmentAxis,
  selectProjectAxis,
  settingsScopeProjectMachines,
} from "./settingsScopeAxis";

export function ProjectsSettings() {
  const gt = useGT();
  const [query, setQuery] = useState(() => rememberedSettingsListQuery("projects"));
  const { search: value, scope, selectScope } = useSettingsScope();
  const projectMissing =
    scope.kind === "unavailable" &&
    (scope.reason === "project-missing" || scope.reason === "checkout-missing");
  const unavailable =
    scope.kind === "unavailable" ? (
      <SettingsPageContainer>
        <SettingsEmpty
          action={
            value.project ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => selectScope(selectProjectAxis(value, ALL_PROJECTS_VALUE))}
              >
                <T>Show all projects</T>
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => selectScope(selectEnvironmentAxis(value, ALL_ENVIRONMENTS_VALUE))}
              >
                <T>Show all environments</T>
              </Button>
            )
          }
        >
          {scope.message}
        </SettingsEmpty>
      </SettingsPageContainer>
    ) : null;
  // Keep the panel mounted so it can follow members when regrouping changes the project key.
  if (value.project && (scope.kind === "project" || scope.kind === "checkout" || projectMissing)) {
    return (
      <ProjectSettingsPanel
        projectKey={value.project}
        environmentId={value.machine ? EnvironmentId.make(value.machine) : null}
        checkoutKey={value.checkout ?? null}
        unavailable={unavailable}
      />
    );
  }
  if (unavailable) return unavailable;
  return (
    <SettingsPageContainer
      action={
        <Button
          size="sm"
          variant="outline"
          onClick={() => openCommandPalette({ open: "add-project" })}
        >
          <PlusIcon />
          <T>Add project</T>
        </Button>
      }
    >
      <SettingsListIntro
        icon={<FolderOpenIcon />}
        title={gt`Choose a project`}
        description={gt`Manage its name, icon, checkouts and actions.`}
      />
      <ProjectList query={query} setQuery={setQuery} />
      <ProjectActionsSettings />
      <NewProjectsSection />
    </SettingsPageContainer>
  );
}

function NewProjectsSection() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (!environment) return null;
  return (
    <SettingsSection {...subsection("new-projects")} headerAction={<SettingsEnvironmentPicker />}>
      <NewProjectRows />
      <SettingsRow
        title={gt`Import projects and their threads`}
        description={gt`Bring in what other coding agents already did on ${{ environment: environment.label }}.`}
        control={
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/welcome" hash={`projects:${environment.environmentId}`} />}
          >
            <T context="verb, imports projects">Import</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}

function ProjectList({ query, setQuery }: { query: string; setQuery: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const gt = useGT();
  const { groups: allGroups, search, environment, selectScope } = useSettingsScope();
  // A picked machine narrows every row, so nothing done from here reaches the other ones.
  const groups = projectScopeMenuGroups(allGroups, search);
  const term = foldSearchText(query.trim());
  const matches = term
    ? groups.filter((group) => {
        const members = group.memberProjects.filter(
          (member) => search.machine === undefined || member.environmentId === search.machine,
        );
        return [
          group.displayName,
          scopeProjectSettingsGroup(group, members).displayName,
          ...members.map((member) => member.workspaceRoot),
        ].some((text) => foldSearchText(text).includes(term));
      })
    : groups;
  const ordered = [
    ...matches.filter((group) => group.pinned && !group.archived),
    ...matches.filter((group) => !group.pinned && !group.archived),
    ...matches.filter((group) => group.archived),
  ];
  return (
    <SettingsSection title={gt`Your projects`} hideTitle>
      {search.machine !== undefined &&
      allGroups.some((group) =>
        group.memberProjects.some((member) => member.environmentId !== search.machine),
      ) ? (
        <ProjectMachineNote
          className="mb-3"
          machine={search.machine}
          shows="list"
          onShowAll={() => selectScope(selectEnvironmentAxis(search, ALL_ENVIRONMENTS_VALUE))}
        />
      ) : null}
      {groups.length > 3 || query ? (
        <div className="py-3">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              ref={input}
              role="searchbox"
              value={query}
              aria-label={gt`Search projects`}
              placeholder={gt`Search projects`}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.defaultPrevented) return;
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  event.stopPropagation();
                  return;
                }
                if (query || event.repeat) {
                  event.stopPropagation();
                  event.preventDefault();
                  setQuery("");
                }
              }}
            />
            {query ? (
              <InputGroupAddon align="inline-end">
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={gt`Clear search`}
                  onClick={() => {
                    setQuery("");
                    input.current?.focus();
                  }}
                >
                  <XIcon />
                </Button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        </div>
      ) : null}
      {ordered.length === 0 && term ? (
        <SettingsEmpty>
          <T>No matching projects</T>
        </SettingsEmpty>
      ) : ordered.length === 0 ? (
        <SettingsEmpty>
          {allGroups.length > 0 && environment
            ? gt`No projects on ${{ environment: environment.label }}.`
            : gt`No projects yet. Add a folder or clone a repository to start.`}
        </SettingsEmpty>
      ) : (
        ordered.map((group) => (
          <ProjectListItem
            key={group.projectKey}
            group={group}
            query={query}
            defer={ordered.length > 6}
          />
        ))
      )}
    </SettingsSection>
  );
}

function ProjectListItem({
  group: project,
  query,
  defer,
}: {
  readonly group: SidebarProjectSnapshot;
  readonly query: string;
  readonly defer: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { search, selectScope } = useSettingsScope();
  const { environments } = useEnvironments();
  const removeProjectMembers = useRemoveProjectMembers();
  const members = project.memberProjects.filter(
    (member) => search.machine === undefined || member.environmentId === search.machine,
  );
  const group = scopeProjectSettingsGroup(project, members);
  const settingsOf = (id: EnvironmentId): ServerSettings | undefined =>
    environments.find((entry) => entry.environmentId === id)?.serverConfig?.settings;
  const changed = projectOverridesByPage(members, settingsOf, m).flatMap((page) => page.changed);
  const machines = settingsScopeProjectMachines(group, environments).join(", ");
  const place =
    members.length > 1
      ? gt`${{ count: members.length }} checkouts on ${{ machines }}`
      : environments.length > 1
        ? `${machines}, ${members[0]!.workspaceRoot}`
        : members[0]!.workspaceRoot;
  return (
    <div>
      {/* The bleed keeps the row's hover fill inside what content-visibility paints. */}
      <SettingsItem
        ref={settingsListRowRef("projects", group.projectKey)}
        className="-mx-3 px-3 [contain-intrinsic-block-size:auto_56px] [content-visibility:auto]"
        icon={<ProjectFavicon project={group} className="size-5" defer={defer} />}
        name={group.displayName}
        muted={group.archived}
        badge={
          group.archived ? (
            <span className="shrink-0 text-xs text-muted-foreground">
              {gt({ context: "project state" })`Archived`}
            </span>
          ) : group.pinned ? (
            <PinIcon
              role="img"
              aria-label={gt({ context: "project state" })`Pinned`}
              className="size-3 shrink-0 text-muted-foreground"
            />
          ) : undefined
        }
        detail={
          members.length > 1 ? (
            place
          ) : (
            <StartTruncatedPath
              path={place}
              className="block max-w-80 @max-[32rem]/settings-item:whitespace-normal @max-[32rem]/settings-item:[overflow-wrap:anywhere]"
            />
          )
        }
        onOpen={() => {
          rememberSettingsListRow("projects", group.projectKey, query);
          selectScope(selectProjectAxis(search, group.projectKey));
        }}
        menu={
          <ProjectMenuItems
            group={group}
            allMembers={project.memberProjects}
            onRemove={() => void removeProjectMembers(members, group, project.memberProjects)}
          />
        }
        actions={
          changed.length > 0 ? (
            <span className="pointer-events-none order-first max-w-56 truncate text-xs text-muted-foreground max-sm:hidden">
              {gt`Changed: ${{ settings: changed.join(", ") }}`}
            </span>
          ) : undefined
        }
      />
    </div>
  );
}
