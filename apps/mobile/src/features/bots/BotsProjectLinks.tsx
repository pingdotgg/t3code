/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI stays English until its words join the catalogs (FORK.md) */
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { StackActions, useNavigation } from "@react-navigation/native";

import { ListSection } from "../../components/ui/ListSection";
import { ListRow } from "../../components/ui/ListRow";
import { useServerConfigs } from "../../state/entities";
import { botsProjectLinkItems } from "./botsScreenModel";

/** A way to each given project's bots on connected servers (including servers with Workflows off so mobile can enable them). */
export function BotsProjectLinks(props: {
  readonly projects: readonly EnvironmentProject[];
  readonly label?: (project: EnvironmentProject) => string;
  readonly description?: (project: EnvironmentProject) => string | undefined;
  readonly footer?: string;
}) {
  const navigation = useNavigation();
  const configs = useServerConfigs();
  const items = botsProjectLinkItems(props.projects, configs);
  if (items.length === 0) return null;
  return (
    <ListSection
      title="Bots"
      footer={props.footer ?? "Each project's bots, and its room, where messages reach them."}
    >
      {items.map(({ project, workflowsEnabled }) => {
        const baseDescription = props.description
          ? props.description(project)
          : project.workspaceRoot;
        const description = workflowsEnabled
          ? baseDescription
          : [baseDescription, "Workflows are off"].filter(Boolean).join(" · ");
        return (
          <ListRow
            key={`${project.environmentId}:${project.id}`}
            icon="person.2"
            label={props.label?.(project) ?? project.title}
            description={description}
            onPress={() =>
              navigation.dispatch(
                StackActions.push("Bots", {
                  environmentId: project.environmentId,
                  project: project.workspaceRoot,
                }),
              )
            }
          />
        );
      })}
    </ListSection>
  );
}
