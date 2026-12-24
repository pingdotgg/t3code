import {
  environmentWriteFailure,
  type MatrixEnvironment,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { scopedSwitch, type SwitchTarget } from "@t3tools/client-runtime/scoped-switch";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { ScopedToggleRow } from "./controls.tsx";
import { showReason } from "./ProblemRow.tsx";

/** One switch that saves to every environment in scope, and offers a retry where it failed. */
export function ScopedSettingSwitch<Environment extends MatrixEnvironment>(props: {
  readonly icon?: string;
  readonly title: string;
  readonly description?: string;
  readonly targets: ReadonlyArray<SwitchTarget<Environment>>;
  readonly write: (
    environment: Environment,
    on: boolean,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  const m = useMessages();
  const [pending, setPending] = useState<{ readonly on: boolean; readonly busy: boolean } | null>(
    null,
  );
  const reported = scopedSwitch(props.targets, m);
  // Keeps showing what was picked until every environment reports it back.
  if (pending !== null && !pending.busy && reported.writes(pending.on).length === 0)
    setPending(null);
  // The whole row shows the new value from the tap on, so nothing in it changes a second time.
  const state =
    pending === null
      ? reported
      : scopedSwitch(
          props.targets.map((target) => ({ ...target, on: pending.on })),
          m,
        );
  const save = async (environments: ReadonlyArray<Environment>, on: boolean) => {
    setPending({ on, busy: true });
    const outcome = await writeToEnvironments(environments, (environment) =>
      props.write(environment, on),
    );
    const failure = environmentWriteFailure(outcome, m);
    setPending(failure === null ? { on, busy: false } : null);
    if (failure === null) return;
    void showReason(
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
    <ScopedToggleRow
      {...(props.icon === undefined ? {} : { icon: props.icon })}
      title={props.title}
      {...(props.description === undefined ? {} : { description: props.description })}
      state={state}
      saving={pending?.busy === true}
      onChange={(on) => void save(state.writes(on), on)}
    />
  );
}
