import {
  environmentWriteFailure,
  type MatrixEnvironment,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { type ChoiceTarget, scopedChoice } from "@t3tools/client-runtime/scoped-choice";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { showReason } from "./ProblemRow.tsx";

/** One value picked for every environment in scope, "Mixed" while they differ. */
export function ScopedSettingChoice<
  Environment extends MatrixEnvironment,
  Value extends string | number,
>(props: {
  readonly label: string;
  readonly targets: ReadonlyArray<ChoiceTarget<Environment, Value>>;
  readonly options: ReadonlyArray<Value>;
  readonly text: (value: Value) => string;
  readonly write: (
    environment: Environment,
    value: Value,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  const m = useMessages();
  const [pending, setPending] = useState<{ readonly value: Value; readonly busy: boolean } | null>(
    null,
  );
  const state = scopedChoice(props.targets, m);
  // Keeps showing what was picked until every environment reports it back.
  if (pending !== null && !pending.busy && state.writes(pending.value).length === 0) {
    setPending(null);
  }
  const save = async (environments: ReadonlyArray<Environment>, value: Value) => {
    setPending({ value, busy: true });
    const outcome = await writeToEnvironments(environments, (environment) =>
      props.write(environment, value),
    );
    const failure = environmentWriteFailure(outcome, m);
    setPending(failure === null ? { value, busy: false } : null);
    if (failure === null) return;
    void showReason(
      failure.title,
      failure.message,
      () =>
        void save(
          outcome.failed.map(({ environment }) => environment),
          value,
        ),
    );
  };
  const shown = pending?.value ?? state.value;
  const text =
    shown === null ? m(msg({ context: "values differ across targets" })`Mixed`) : props.text(shown);
  // Under the title: beside it, a label and its value don't both fit on a small phone.
  const line =
    pending?.busy === true ? m(msg("Saving…")) : [text, state.note].filter(Boolean).join(" · ");
  const disabled = state.disabled || pending?.busy === true;
  const pick = (id: string) => {
    const value = props.options.find((option) => String(option) === id);
    if (value === undefined) return;
    const environments = state.writes(value);
    if (environments.length > 0) void save(environments, value);
  };
  return (
    <MatrixListRow
      title={props.label}
      note={{ tone: "muted", text: line }}
      oneLine
      disabled={disabled}
      {...(disabled
        ? {}
        : {
            menu: {
              items: props.options.map((option) => ({
                id: String(option),
                title: props.text(option),
                group: "",
                on: option === shown,
              })),
              onSelect: pick,
            },
          })}
    />
  );
}
