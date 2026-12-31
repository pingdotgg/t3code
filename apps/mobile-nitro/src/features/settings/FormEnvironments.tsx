import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import {
  type environmentFormTargets,
  environmentFormFixedNote,
  environmentFormProblem,
  type FormEnvironment,
} from "@t3tools/client-runtime/environment-form";
import type { MatrixEnvironment } from "@t3tools/client-runtime/environment-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, type Msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ChoiceRow } from "./controls.tsx";

/** Where a form saves to, one or several environments, and what the last save missed. */
export function FormEnvironments<Environment extends MatrixEnvironment>(props: {
  readonly targets: ReturnType<typeof environmentFormTargets<Environment, unknown>>;
  readonly attempted: boolean;
  readonly saving: boolean;
  readonly note: (entry: FormEnvironment<Environment>) => string | Msg | null;
  readonly onToggle: (environmentId: EnvironmentId) => void;
}) {
  const m = useMessages();
  const { targets, saving } = props;
  const fixedNote = environmentFormFixedNote(targets);
  return (
    <GroupedSection
      title={m(msg("Environments"))}
      separated
      problem={environmentFormProblem(targets, props.attempted && !saving, m)}
      {...(fixedNote === null ? {} : { footer: m(fixedNote) })}
    >
      {targets.listed.map((entry) => {
        const { environment, picked, saved, blocked } = entry;
        const note = props.note(entry);
        return (
          <ChoiceRow
            key={environment.environmentId}
            multiple
            title={environment.label}
            icon={MACHINE_SYMBOLS[environment.machine]}
            {...(note === null ? {} : { description: m(note) })}
            dimmed={blocked !== null}
            selected={saved || picked}
            // One that can't take it can still be let go of.
            disabled={saving || saved || (blocked !== null && !picked)}
            onPress={() => props.onToggle(environment.environmentId)}
          />
        );
      })}
    </GroupedSection>
  );
}
