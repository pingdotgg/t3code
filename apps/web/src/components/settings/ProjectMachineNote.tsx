import { T, useGT } from "gt-react";

import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import { SettingsNote } from "./SettingsNote";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

/** Names the one machine Projects is narrowed to, and widens it again. */
export function ProjectMachineNote({
  machine,
  shows,
  onShowAll,
  className,
}: {
  readonly machine: string;
  readonly shows: "list" | "project";
  readonly onShowAll: () => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === machine);
  const name = environment
    ? settingsScopeEnvironmentLabel(environment, environments)
    : gt`this environment`;
  return (
    <SettingsNote
      className={className}
      action={
        <Button size="sm" variant="outline" onClick={onShowAll}>
          <T>Show all environments</T>
        </Button>
      }
    >
      {shows === "list"
        ? gt`Only projects on ${{ environment: name }}. Changes apply there.`
        : gt`Changes apply only on ${{ environment: name }}. This project is on other environments too.`}
    </SettingsNote>
  );
}
