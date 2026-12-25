import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t2code/contracts/baseSchemas";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import { useGT } from "gt-react-native";
import { useMemo } from "react";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { askModelPickerAvailable } from "./draftWithAgent";

/** Choose the provider and model a new session starts with; null keeps the project default. */
export function SpacesAskModelSection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly value: ModelSelection | null;
  readonly disabled?: boolean;
  readonly onChange: (next: ModelSelection | null) => void;
}) {
  const gt = useGT();
  const capability = useAtomValue(environmentPresentations.presentationAtom(props.environmentId))
    ?.serverConfig?.environment.capabilities.spaces;
  const config = useEnvironmentServerConfig(props.environmentId);
  const groups = useMemo(
    () =>
      groupByProvider(
        buildModelOptions(config, props.value, undefined, props.projectId).filter(
          (option) => !option.isLegacy && option.isUnavailable !== true,
        ),
      ),
    [config, props.value, props.projectId],
  );
  if (!askModelPickerAvailable(capability) || groups.length === 0) return null;
  return (
    <ListSection title={gt`Model`}>
      <ListChoiceRow
        label={gt`Project default`}
        selected={props.value === null}
        disabled={props.disabled === true}
        onPress={() => props.onChange(null)}
      />
      {groups.flatMap((group) =>
        group.models.map((option) => (
          <ListChoiceRow
            key={option.key}
            label={option.label}
            description={group.providerLabel}
            selected={
              props.value?.instanceId === option.selection.instanceId &&
              props.value.model === option.selection.model
            }
            separated
            disabled={props.disabled === true}
            onPress={() => props.onChange(option.selection)}
          />
        )),
      )}
    </ListSection>
  );
}
