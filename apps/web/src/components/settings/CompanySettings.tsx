import { AuthFilesystemReadScope } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, plural, part } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BuildingIcon,
  Code2Icon,
  FolderIcon,
  FolderPlusIcon,
  Link2Icon,
  PlusIcon,
  UnlinkIcon,
} from "lucide-react";
import { useState } from "react";

import {
  isCompanyGroup,
  resolveCompanyHierarchy,
  setActiveCompanyKey,
  type CompanyWorkspaceEntry,
} from "~/companyWorkspace";
import { useCompanyActions } from "~/hooks/useCompanyActions";
import { useEnvironmentScope } from "~/state/session";
import { CompanyMachinesSection } from "../companyHub/CompanyMachinesSection";
import { CompanyPeopleSection } from "../companyHub/CompanyPeopleSection";
import { CompanyAccountsSetup, companyProjectOf } from "../companyHub/CompanySetup";
import {
  AddCompanyProjectDialog,
  CreateCompanyDialog,
} from "../companyHub/CompanyWorkspaceDialogs";
import { MuseCompanySection } from "../companyHub/MuseCompanySection";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";

export function CompanySettings() {
  const gt = useGT();
  const navigate = useNavigate();
  const { search, selectScope } = useSettingsScope();
  const groups = useSettingsProjectGroups();
  const hierarchy = resolveCompanyHierarchy(groups);
  const { promoteProjectToCompany } = useCompanyActions();
  const [createOpen, setCreateOpen] = useState(false);

  const selectedEntry: CompanyWorkspaceEntry | null = search.project
    ? (hierarchy.byCompanyKey.get(search.project) ??
      hierarchy.ownerByProjectKey.get(search.project) ??
      (() => {
        const match = groups.find((candidate) => candidate.projectKey === search.project);
        if (!match) return null;
        return {
          company: match,
          codebase: null,
          projects: [],
          allGroups: [match],
          allProjectKeys: new Set([match.projectKey]),
          allMemberKeys: new Set(match.memberProjects.map((m) => `${m.environmentId}:${m.id}`)),
        };
      })())
    : null;

  if (selectedEntry) {
    return (
      <CompanyDetailSettings
        entry={selectedEntry}
        standaloneProjects={hierarchy.standaloneProjects}
        onBack={() => selectScope({ project: undefined, machine: undefined, checkout: undefined })}
      />
    );
  }

  return (
    <SettingsPageContainer className="gap-6">
      <SettingsSection
        title={gt`Companies`}
        headerAction={
          <Button size="xs" onClick={() => setCreateOpen(true)}>
            <PlusIcon className="size-3.5" aria-hidden />
            <T>New company</T>
          </Button>
        }
      >
        {hierarchy.companies.length === 0 ? (
          <SettingsRow
            title={gt`No companies yet`}
            description={gt`Create a company to organize its codebase, projects, brain, and team in one workspace.`}
            control={
              <Button size="sm" variant="outline" onClick={() => setCreateOpen(true)}>
                <BuildingIcon className="size-3.5" aria-hidden />
                <T>New company</T>
              </Button>
            }
          />
        ) : (
          hierarchy.companies.map((entry) => (
            <SettingsRow
              key={entry.company.projectKey}
              title={
                <span className="inline-flex items-center gap-2">
                  <ProjectFavicon project={entry.company} className="size-4 shrink-0" />
                  <span>{entry.company.displayName}</span>
                </span>
              }
              description={
                entry.codebase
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
                    )}`
              }
              control={
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      selectScope({
                        project: entry.company.projectKey,
                        machine: undefined,
                        checkout: undefined,
                      })
                    }
                  >
                    <T>Configure</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setActiveCompanyKey(entry.company.projectKey);
                      void navigate({
                        to: "/company/$projectKey",
                        params: { projectKey: entry.company.projectKey },
                      });
                    }}
                  >
                    <ArrowUpRightIcon className="size-3.5" aria-hidden />
                    <T>Open</T>
                  </Button>
                </div>
              }
            />
          ))
        )}
      </SettingsSection>

      {hierarchy.standaloneProjects.length > 0 ? (
        <SettingsSection title={gt`Promote an existing project`}>
          {hierarchy.standaloneProjects.map((project) => (
            <SettingsRow
              key={project.projectKey}
              title={
                <span className="inline-flex items-center gap-2">
                  <ProjectFavicon project={project} className="size-4 shrink-0" />
                  <span>{project.displayName}</span>
                </span>
              }
              description={project.workspaceRoot}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void promoteProjectToCompany(project, { open: false })}
                >
                  <T>Set as company</T>
                </Button>
              }
            />
          ))}
        </SettingsSection>
      ) : null}

      <CreateCompanyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        candidateCodebases={hierarchy.standaloneProjects}
      />
    </SettingsPageContainer>
  );
}

function CompanyDetailSettings(props: {
  readonly entry: CompanyWorkspaceEntry;
  readonly standaloneProjects: ReadonlyArray<CompanyWorkspaceEntry["company"]>;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { entry } = props;
  const company = entry.company;
  const primary = companyProjectOf(company);
  const canReadChannels = useEnvironmentScope(primary.environmentId, AuthFilesystemReadScope);
  const isMarkedCompany = isCompanyGroup(company);
  const {
    unlinkCodebase,
    detachProjectFromCompany,
    promoteProjectToCompany,
    demoteCompanyToProject,
  } = useCompanyActions();

  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectMode, setAddProjectMode] = useState<"create" | "attach" | "codebase">("create");

  const attachableProjects =
    addProjectMode === "codebase"
      ? [...entry.projects, ...props.standaloneProjects].filter(
          (candidate) => candidate.projectKey !== company.projectKey,
        )
      : props.standaloneProjects.filter((candidate) => candidate.projectKey !== company.projectKey);

  return (
    <SettingsPageContainer width="expanded" className="gap-6">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="ghost" onClick={props.onBack}>
          <ArrowLeftIcon className="size-3.5" aria-hidden />
          <T>All companies</T>
        </Button>
        <span className="inline-flex min-w-0 items-center gap-2 text-sm font-semibold">
          <ProjectFavicon project={company} className="size-4 shrink-0" />
          <span className="truncate">{company.displayName}</span>
        </span>
        <div className="ms-auto flex items-center gap-1.5">
          <Button
            size="xs"
            onClick={() => {
              setActiveCompanyKey(company.projectKey);
              void navigate({
                to: "/company/$projectKey",
                params: { projectKey: company.projectKey },
              });
            }}
          >
            <ArrowUpRightIcon className="size-3.5" aria-hidden />
            <T>Open company home</T>
          </Button>
        </div>
      </div>

      <SettingsSection
        title={gt`Codebase & projects`}
        headerAction={
          isMarkedCompany ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setAddProjectMode("create");
                setAddProjectOpen(true);
              }}
            >
              <FolderPlusIcon className="size-3.5" aria-hidden />
              <T>Add project</T>
            </Button>
          ) : null
        }
      >
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <Code2Icon className="size-4 text-muted-foreground" aria-hidden />
              <T>Primary codebase</T>
            </span>
          }
          description={
            entry.codebase
              ? `${entry.codebase.displayName} · ${entry.codebase.workspaceRoot}`
              : gt`Link the repository where coding tasks run for this company.`
          }
          control={
            entry.codebase ? (
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setAddProjectMode("codebase");
                    setAddProjectOpen(true);
                  }}
                >
                  <T>Change</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => void unlinkCodebase(company, entry.codebase)}
                >
                  <UnlinkIcon className="size-3.5" aria-hidden />
                  <T>Unlink</T>
                </Button>
              </div>
            ) : (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setAddProjectMode("codebase");
                  setAddProjectOpen(true);
                }}
              >
                <Link2Icon className="size-3.5" aria-hidden />
                <T>Link codebase</T>
              </Button>
            )
          }
        />

        {entry.projects.map((project) => (
          <SettingsRow
            key={project.projectKey}
            title={
              <span className="inline-flex items-center gap-2">
                <FolderIcon className="size-4 text-muted-foreground" aria-hidden />
                <span>{project.displayName}</span>
              </span>
            }
            description={project.workspaceRoot}
            control={
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void detachProjectFromCompany(project)}
              >
                <T>Remove from company</T>
              </Button>
            }
          />
        ))}
      </SettingsSection>

      {canReadChannels ? <CompanyAccountsSetup project={primary} /> : null}
      {canReadChannels ? (
        <CompanyPeopleSection environmentId={primary.environmentId} projectId={primary.id} />
      ) : null}
      {canReadChannels ? (
        <CompanyMachinesSection environmentId={primary.environmentId} projectId={primary.id} />
      ) : null}
      <MuseCompanySection environmentId={primary.environmentId} projectId={primary.id} />

      <SettingsSection title={gt`Workspace type`}>
        <SettingsRow
          title={isMarkedCompany ? gt`Company workspace` : gt`Standalone project`}
          description={
            isMarkedCompany
              ? gt`Convert back to a regular project without deleting any files or threads.`
              : gt`Promote this project to a company so it can own a codebase and child projects.`
          }
          control={
            isMarkedCompany ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  void demoteCompanyToProject(company).then((ok) => {
                    if (ok) props.onBack();
                  });
                }}
              >
                <T>Convert to project</T>
              </Button>
            ) : (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void promoteProjectToCompany(company, { open: false })}
              >
                <T>Set as company</T>
              </Button>
            )
          }
        />
      </SettingsSection>

      <AddCompanyProjectDialog
        open={addProjectOpen}
        onOpenChange={setAddProjectOpen}
        company={company}
        attachableProjects={attachableProjects}
        initialMode={addProjectMode}
      />
    </SettingsPageContainer>
  );
}
