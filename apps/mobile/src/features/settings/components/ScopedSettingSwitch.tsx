import {
  environmentWriteFailure,
  type MatrixEnvironment,
  type RefusedWrite,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { scopedSwitch, type SwitchTarget } from "@t3tools/client-runtime/scoped-switch";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useMessages } from "gt-react-native";
import { useState } from "react";

import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { ScopedSwitchRow } from "../../../components/ui/ScopedSwitchRow";
import { useReasonAlert } from "./ProblemRow";

/** One switch that saves to every environment in scope, and offers a retry where it failed. */
export function ScopedSettingSwitch<Environment extends MatrixEnvironment>(props: {
  readonly icon?: AppSymbolName;
  readonly label: string;
  readonly description?: string;
  readonly targets: ReadonlyArray<SwitchTarget<Environment>>;
  readonly write: (
    environment: Environment,
    on: boolean,
  ) => Promise<AtomCommandResult<unknown, unknown> | RefusedWrite>;
}) {
  const m = useMessages();
  const showReason = useReasonAlert();
  const [pending, setPending] = useState<{ readonly on: boolean; readonly busy: boolean } | null>(
    null,
  );
  const state = scopedSwitch(props.targets, m);
  // Keeps showing what was picked until every environment reports it back.
  if (pending !== null && !pending.busy && state.writes(pending.on).length === 0) setPending(null);
  const save = async (environments: ReadonlyArray<Environment>, on: boolean) => {
    setPending({ on, busy: true });
    const outcome = await writeToEnvironments(environments, (environment) =>
      props.write(environment, on),
    );
    const failure = environmentWriteFailure(outcome, m);
    setPending(failure === null ? { on, busy: false } : null);
    if (failure === null) return;
    showReason(
      failure.title,
      failure.message,
      () =>
        void save(
          outcome.failed.map(({ environment }) => environment),
          on,
        ),
    );
  };
  return (
    <ScopedSwitchRow
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      label={props.label}
      {...(props.description === undefined ? {} : { description: props.description })}
      state={pending === null ? state : { ...state, value: pending.on, mixed: false, note: null }}
      saving={pending?.busy === true}
      onChange={(on) => void save(state.writes(on), on)}
    />
  );
}
