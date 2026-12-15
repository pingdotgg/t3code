import { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useId } from "react";
import { FolderOpenIcon, FolderPlusIcon, LayersIcon } from "lucide-react";

import { openCommandPalette } from "../../commandPaletteBus";
import { PageEmptyState } from "../PageEmptyState";
import { Button } from "../ui/button";
import { ProjectActionsSettings } from "./ProjectActionsSettings";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  ALL_ENVIRONMENTS_VALUE,
  projectScopeMenuGroups,
  selectEnvironmentAxis,
  settingsScopeEnvironmentLabel,
} from "./settingsScopeAxis";
import { textDirection } from "~/textDirection";

export function ProjectsSettings() {
  const gt = useGT();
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
              <T>Show all environments</T>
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
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {value.project && projectScope ? (
        <ProjectSettingsPanel
          projectKey={value.project}
          environmentId={value.machine ? EnvironmentId.make(value.machine) : null}
          checkoutKey={value.checkout ?? null}
          unavailable={unavailable}
        />
      ) : unavailable ? (
        unavailable
      ) : (
        <SettingsPageContainer className="min-h-full">
          <div className="flex flex-1 flex-col justify-center gap-4">
            <PageEmptyState
              icon={<FolderOpenIcon />}
              title={gt`Choose a project`}
              description={gt`Choose a project to manage its name, icon, checkouts and actions.`}
            >
              <Button
                size="sm"
                variant="outline"
                onClick={() => openCommandPalette({ open: "add-project" })}
              >
                <FolderPlusIcon />
                <T>Add project</T>
              </Button>
            </PageEmptyState>
            <ImportProjectsSection />
            {projectScopeMenuGroups(groups, value).length > 0 ? (
              <SettingsSection title={gt`Your projects`} variant="plain">
                <SettingsScopeNotice inline target="project" />
              </SettingsSection>
            ) : null}
            <ProjectActionsSettings />
          </div>
        </SettingsPageContainer>
      )}
    </div>
  );
}

/** Environment-wide, so it follows each page state's own content. */
function ImportProjectsSection() {
  const gt = useGT();
  const { environments, connectedEnvironments } = useSettingsScope();
  const id = useId();
  if (connectedEnvironments.length === 0) return null;
  const title = gt`Import projects and their threads`;
  const several = connectedEnvironments.length > 1;
  return (
    <SettingsSection title={title} hideTitle={!several}>
      {connectedEnvironments.map((environment) => {
        const label = settingsScopeEnvironmentLabel(environment, environments);
        const nameId = `${id}-${environment.environmentId}`;
        const name = (
          <span id={nameId} dir={textDirection(label)}>
            {label}
          </span>
        );
        return (
          <SettingsRow
            key={environment.environmentId}
            title={several ? name : title}
            description={several ? undefined : name}
            control={
              <Button
                size="sm"
                variant="outline"
                aria-describedby={nameId}
                render={<Link to="/welcome" hash={`projects:${environment.environmentId}`} />}
              >
                <T context="verb, opens a page">Open</T>
              </Button>
            }
          />
        );
      })}
    </SettingsSection>
  );
}
