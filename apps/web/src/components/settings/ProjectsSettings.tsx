import { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { FolderOpenIcon, LayersIcon } from "lucide-react";
import { ProjectImportActions } from "./ProjectImportActions";

import { PageEmptyState } from "../PageEmptyState";
import { Button } from "../ui/button";
import { ProjectActionsSettings } from "./ProjectActionsSettings";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { NewProjectsSettingsSection } from "./SettingsPanels";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  ALL_ENVIRONMENTS_VALUE,
  ALL_PROJECTS_VALUE,
  projectScopeMenuGroups,
  selectEnvironmentAxis,
  selectProjectAxis,
} from "./settingsScopeAxis";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { textDirection } from "~/textDirection";

export function ProjectsSettings() {
  const t = useUiTranslation();
  const { search: value, scope, selectScope, groups } = useSettingsScope();
  const unavailable =
    scope.kind === "unavailable" ? (
      <SettingsPageContainer>
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{scope.message}</p>
          {value.machine || value.checkout ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => selectScope(selectEnvironmentAxis(value, ALL_ENVIRONMENTS_VALUE))}
            >
              <LayersIcon />
              {t("Show all environments")}
            </Button>
          ) : null}
        </div>
        <ImportProjectsSection />
      </SettingsPageContainer>
    ) : null;
  // Keep the panel mounted so it can follow members when regrouping changes the project key.
  const projectScope =
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    (scope.kind === "unavailable" &&
      (scope.reason === "project-missing" || scope.reason === "checkout-missing"));
  const visibleProjectGroups = projectScopeMenuGroups(groups, value);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {value.project && projectScope ? (
        <ProjectSettingsPanel
          projectKey={value.project}
          environmentId={value.machine ? EnvironmentId.make(value.machine) : null}
          checkoutKey={value.checkout ?? null}
          unavailable={unavailable}
          onBackToAllProjects={() => selectScope(selectProjectAxis(value, ALL_PROJECTS_VALUE))}
        />
      ) : unavailable ? (
        unavailable
      ) : (
        <SettingsPageContainer className="min-h-full">
          {visibleProjectGroups.length === 0 ? (
            <div className="flex flex-1 flex-col justify-center gap-6">
              <PageEmptyState
                icon={<FolderOpenIcon />}
                title={t("No projects yet")}
                description={t(
                  "Add a project or import folders to configure repositories, worktrees, and actions.",
                )}
              >
                <ProjectImportActions
                  environmentId={value.machine ? EnvironmentId.make(value.machine) : undefined}
                />
              </PageEmptyState>
              <NewProjectsSettingsSection />
              <ProjectActionsSettings />
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              <SettingsSection
                title={t("Your projects")}
                variant="plain"
                headerAction={
                  <ProjectImportActions
                    environmentId={value.machine ? EnvironmentId.make(value.machine) : undefined}
                  />
                }
              >
                <SettingsScopeNotice inline target="project">
                  {t(
                    "Choose a project or group to manage its name, icon, repositories and actions.",
                  )}
                </SettingsScopeNotice>
              </SettingsSection>
              <NewProjectsSettingsSection />
              <ProjectActionsSettings />
            </div>
          )}
        </SettingsPageContainer>
      )}
    </div>
  );
}

/** Environment-wide, so it follows each page state's own content. */
function ImportProjectsSection() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (!environment) return null;
  const title = gt`Import projects and their threads`;
  return (
    <SettingsSection title={title} hideTitle>
      <SettingsRow
        title={title}
        description={<span dir={textDirection(environment.label)}>{environment.label}</span>}
        control={
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/welcome" hash={`projects:${environment.environmentId}`} />}
          >
            <T context="verb, opens a page">Open</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}
