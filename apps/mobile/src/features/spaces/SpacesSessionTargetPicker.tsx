import { spaceCommentThreadChoices, type SpaceAskTarget } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import type { useProjects, useVisibleThreadShells } from "../../state/entities";

const sameTarget = (left: SpaceAskTarget | null, right: SpaceAskTarget) =>
  left !== null &&
  (left.kind === "thread"
    ? right.kind === "thread" && right.threadId === left.threadId
    : right.kind === "new" && right.projectId === left.projectId);

/** Searchable existing sessions and the projects a new session can start in. */
export function SpacesSessionTargetPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly shells: ReturnType<typeof useVisibleThreadShells>;
  readonly projects: ReturnType<typeof useProjects>;
  readonly target: SpaceAskTarget | null;
  readonly onChoose: (target: SpaceAskTarget) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { environmentId, shells, target } = props;
  const [query, setQuery] = useState("");
  const [now] = useState(Date.now);
  const choices = spaceCommentThreadChoices({ shells, environmentId, query, now }, resolve);
  const environmentProjects = props.projects.filter(
    (project) =>
      project.environmentId === environmentId && !project.archivedAt && !project.isScratch,
  );
  return (
    <>
      <TextInput
        accessibilityLabel={gt`Search sessions`}
        placeholder={gt`Search sessions`}
        value={query}
        onChangeText={setQuery}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <ListSection title={gt`Existing session`}>
        {choices.map((item, index) => (
          <ListChoiceRow
            key={item.id}
            label={item.label}
            selected={sameTarget(target, { kind: "thread", threadId: item.thread.threadId })}
            separated={index > 0}
            onPress={() => props.onChoose({ kind: "thread", threadId: item.thread.threadId })}
          />
        ))}
      </ListSection>
      <ListSection title={gt`New session in`}>
        {environmentProjects.map((project, index) => (
          <ListChoiceRow
            key={project.id}
            label={project.title}
            selected={sameTarget(target, { kind: "new", projectId: project.id })}
            separated={index > 0}
            onPress={() => props.onChoose({ kind: "new", projectId: project.id })}
          />
        ))}
      </ListSection>
      {target === null ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Add a project to start a session.`}
        </Text>
      ) : null}
    </>
  );
}
