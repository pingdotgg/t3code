import { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { LayersIcon } from "lucide-react";

import { Button } from "../ui/button";
import { ProjectActionsSettings } from "./ProjectActionsSettings";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsPageContainer, SettingsRow } from "./settingsLayout";
import { ALL_ENVIRONMENTS_VALUE, selectEnvironmentAxis } from "./settingsScopeAxis";
import { definePluginComponent } from "~/plugins/features";

export const ProjectsSettings = definePluginComponent(
  "component:components/settings/ProjectsSettings/ProjectsSettings",
  PluginOriginalProjectsSettings,
);

export function PluginOriginalProjectsSettings() {
  const gt = useGT();
  const { search: value, scope, selectScope, environment } = useSettingsScope();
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
      {environment ? (
        <div className="shrink-0 border-b border-border/60 px-6 py-3">
          <SettingsRow
            title={gt("Import projects and their threads")}
            description={environment.label}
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
        </div>
      ) : null}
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
        <SettingsPageContainer className="gap-6">
          <ProjectActionsSettings />
          <SettingsScopeNotice inline target="project">
            {gt("Choose a project to manage its name, icon, checkouts and actions.")}
          </SettingsScopeNotice>
        </SettingsPageContainer>
      )}
    </div>
  );
}
