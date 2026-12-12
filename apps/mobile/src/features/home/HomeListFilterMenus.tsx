import { View } from "react-native";

import { useUiTranslation } from "../../lib/useUiTranslation";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import type { HomeListSelection } from "./home-list-filter-menu";

export function HomeListFilterMenus(
  props: HomeListSelection & {
    readonly onOpenEnvironments: () => void;
  },
) {
  const t = useUiTranslation();
  const selectedEnvironment = props.environments.find(
    (environment) => environment.environmentId === props.selectedEnvironmentId,
  );
  const selectedProject = props.projects.find(
    (project) => project.key === props.selectedProjectKeys[0],
  );

  return (
    <View
      className="min-w-0 flex-row items-center gap-2"
      style={{ flexShrink: 1, maxWidth: "100%" }}
    >
      <ListFilterMenu
        flexible
        label={selectedEnvironment?.label ?? t("All environments")}
        selectionIcon={selectedEnvironment?.icon}
        accessibilityLabel={t("Filter threads by environment")}
        active={selectedEnvironment !== undefined}
        actions={[
          {
            id: "all",
            title: t("All environments"),
            state: props.selectedEnvironmentId === null ? "on" : "off",
          },
          ...props.environments.map((environment) => ({
            id: JSON.stringify(environment.environmentId),
            title: environment.label,
            ...(environment.icon ? { image: environment.icon } : {}),
            state:
              environment.environmentId === props.selectedEnvironmentId
                ? ("on" as const)
                : ("off" as const),
          })),
          { id: "manage", title: t("Manage environments") },
        ]}
        onSelect={(id) => {
          if (id === "manage") {
            props.onOpenEnvironments();
            return;
          }
          if (id === "all") {
            props.onEnvironmentChange(null);
            return;
          }
          const environment = props.environments.find(
            (candidate) => JSON.stringify(candidate.environmentId) === id,
          );
          if (environment) props.onEnvironmentChange(environment.environmentId);
        }}
      />
      <ListFilterMenu
        flexible
        label={selectedProject?.label ?? t("All projects")}
        accessibilityLabel={t("Filter threads by project")}
        active={selectedProject !== undefined}
        actions={[
          {
            id: "all",
            title: t("All projects"),
            state: props.selectedProjectKeys.length === 0 ? "on" : "off",
          },
          ...props.projects.map((project) => ({
            id: JSON.stringify(project.key),
            title: project.label,
            state: project.key === selectedProject?.key ? ("on" as const) : ("off" as const),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") {
            props.onProjectsChange([]);
            return;
          }
          const project = props.projects.find((candidate) => JSON.stringify(candidate.key) === id);
          if (project) props.onProjectsChange([project.key]);
        }}
      />
    </View>
  );
}
