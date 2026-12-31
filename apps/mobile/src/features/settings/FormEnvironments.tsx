import {
  type environmentFormTargets,
  environmentFormFixedNote,
  environmentFormProblem,
  type FormEnvironment,
} from "@t3tools/client-runtime/environment-form";
import type { MatrixEnvironment } from "@t3tools/client-runtime/environment-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type Msg, useGT, useMessages } from "gt-react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";

/** Where a form saves to, one or several environments, and what the last save missed. */
export function FormEnvironments<Environment extends MatrixEnvironment>(props: {
  readonly targets: ReturnType<typeof environmentFormTargets<Environment, unknown>>;
  readonly attempted: boolean;
  readonly saving: boolean;
  readonly note: (entry: FormEnvironment<Environment>) => string | Msg | null;
  readonly onToggle: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { targets, saving } = props;
  const fixedNote = environmentFormFixedNote(targets);
  return (
    <ListSection
      separated
      title={gt`Environments`}
      problem={environmentFormProblem(targets, props.attempted && !saving, m)}
      footer={fixedNote === null ? undefined : m(fixedNote)}
    >
      {targets.listed.map((entry) => {
        const { environment, picked, saved, blocked } = entry;
        const note = props.note(entry);
        return (
          <ListChoiceRow
            key={environment.environmentId}
            multiple
            label={environment.label}
            leading={
              <EnvironmentMachineSymbol
                kind={environment.machine}
                size={22}
                tintColorClassName="accent-icon-muted"
              />
            }
            {...(note === null ? {} : { description: m(note) })}
            {...(blocked === null ? {} : { dimmed: true })}
            selected={saved || picked}
            // One that can't take it can still be let go of.
            disabled={saving || saved || (blocked !== null && !picked)}
            onPress={() => props.onToggle(environment.environmentId)}
          />
        );
      })}
    </ListSection>
  );
}
