import { RUN_IN_AUTO, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { runInPresentation, type RunInDetect } from "./ProjectRuntimesSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettingsMixed, useUpdateScopedSettings } from "./useScopedSettings";
import { useProjectRuntimeSettingsSupported } from "./useProjectRunIn";

export function RunInRow() {
  const { target } = useSettingsScope();
  if (target === undefined || target === null) return null;
  return (
    <SupportedRunInRow
      environmentId={target.environmentId}
      projectId={target.projectId}
      environmentLabel={target.label}
    />
  );
}

interface RunInTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly environmentLabel: string;
}

function SupportedRunInRow(props: RunInTarget) {
  return useProjectRuntimeSettingsSupported(props.environmentId) ? (
    <RunInSettingRow {...props} />
  ) : null;
}

function RunInSettingRow({ environmentId, projectId, environmentLabel }: RunInTarget) {
  const searchableSetting = useSearchableSetting();
  const { target, connectedEnvironments } = useSettingsScope();
  const gt = useGT();
  const messages = useMessages();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["runIn"]);
  const unavailable = connectedEnvironments.length === 0;
  const runtimes = useEnvironmentSettings(environmentId, (settings) => settings.runtimes);
  const detectQuery = useEnvironmentQuery(
    projectId === null
      ? null
      : serverEnvironment.detectProjectRuntime({ environmentId, input: { projectId } }),
    messages,
  );
  const effective = target
    ? resolveProjectSettings(target.settings, null, null, null).settings
    : null;
  const value = effective?.runIn ?? RUN_IN_AUTO;
  const detect: RunInDetect =
    detectQuery.data !== null
      ? detectQuery.data
      : detectQuery.isPending
        ? { _tag: "Pending" }
        : { _tag: "Failed" };
  const presentation = runInPresentation({ value, runtimes, detect, environmentLabel }, messages);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["runIn"]}
      mixed={mixed}
      {...searchableSetting("run-in")}
      description={
        <>
          {gt`Where this project's agents, terminals, scripts and git run.`}
          {presentation.status === null ? null : (
            <span className="mt-0.5 block">
              {presentation.status.text}
              {presentation.status.kind === "missing" ? (
                <>
                  {" "}
                  <Link to="/settings/runtimes" className="underline">
                    <T>Open Runtimes</T>
                  </Link>
                </>
              ) : null}
            </span>
          )}
        </>
      }
      control={
        <Select
          value={mixed ? null : value}
          onValueChange={(next) => {
            if (next !== null) updateSettings({ runIn: next });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Run in`}>
            <SelectValue>
              {(selected: string | null) =>
                presentation.options.find((option) => option.value === selected)?.label ??
                (unavailable
                  ? gt({ context: "setting value cannot be read" })`Unavailable`
                  : gt({ context: "values differ across targets" })`Mixed`)
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {presentation.options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
