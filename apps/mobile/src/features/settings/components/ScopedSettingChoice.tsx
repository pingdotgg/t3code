import {
  environmentWriteFailure,
  type MatrixEnvironment,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { type ChoiceTarget, scopedChoice } from "@t3tools/client-runtime/scoped-choice";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { Menu } from "../../../components/ui/Menu";
import { useReasonAlert } from "./ProblemRow";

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
  const gt = useGT();
  const m = useMessages();
  const showReason = useReasonAlert();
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
    showReason(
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
  const row = (
    <ListRowLayout
      label={props.label}
      description={line}
      oneLine
      disabled={disabled}
      accessory={
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      }
    />
  );
  const accessibilityLabel = gt`${{ label: props.label }}, ${{ value: line }}`;
  return disabled ? (
    <View
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: true }}
    >
      {row}
    </View>
  ) : (
    <Menu
      actions={props.options.map((option) => ({
        id: String(option),
        title: props.text(option),
        state: option === shown ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) => pick(nativeEvent.event)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        className="active:opacity-60"
      >
        {row}
      </Pressable>
    </Menu>
  );
}
