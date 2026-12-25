import {
  type ArgumentRow,
  editArgumentRow,
  enterArgumentRow,
  newArgumentRow,
} from "@t3tools/client-runtime/argument-rows";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { SettingsSection } from "./components/SettingsSection";

/** A command's arguments, one row each. */
export function ArgumentsSection(props: {
  readonly rows: ReadonlyArray<ArgumentRow>;
  readonly managedReason?: string | undefined;
  readonly locked: boolean;
  /** For a form that saves blank rows as empty arguments. */
  readonly keepsBlankRows?: boolean;
  readonly onChange: (rows: ReadonlyArray<ArgumentRow>) => void;
}) {
  const gt = useGT();
  const { rows, managedReason } = props;
  const [addedId, setAddedId] = useState<string | null>(null);
  const inputs = useRef(new Map<string, { readonly focus: () => void }>());
  const goToNextRow = (id: string) => {
    const next = enterArgumentRow(rows, id, { keepsBlankRows: props.keepsBlankRows === true });
    if (next === null) {
      Keyboard.dismiss();
    } else if (next.rows === rows) {
      inputs.current.get(next.focus)?.focus();
    } else {
      setAddedId(next.focus);
      props.onChange(next.rows);
    }
  };
  const locked = props.locked || managedReason !== undefined;
  const hint = gt`One per row, in order. Each is passed exactly as written, so leave out quotes.`;
  return (
    <SettingsSection
      title={gt`Arguments`}
      footer={managedReason === undefined ? hint : `${hint}\n${managedReason}`}
      separated
    >
      {rows.map((row, index) => (
        <ListInputRow
          key={row.id}
          accessibilityLabel={gt`Argument ${{ number: index + 1 }}`}
          value={row.value}
          keyboard="verbatim"
          autoFocus={row.id === addedId}
          disabled={locked}
          onMount={(input) => {
            if (input === null) inputs.current.delete(row.id);
            else inputs.current.set(row.id, input);
          }}
          returnKeyType="next"
          onSubmit={() => goToNextRow(row.id)}
          remove={{
            label: gt`Remove argument ${{ number: index + 1 }}`,
            onPress: () => props.onChange(rows.filter(({ id }) => id !== row.id)),
          }}
          onChangeText={(text) => {
            const next = editArgumentRow(rows, row.id, text);
            if (next.focus !== null) setAddedId(next.focus);
            props.onChange(next.rows);
          }}
        />
      ))}
      <ListActionRow
        icon="plus"
        label={gt`Add argument`}
        disabled={locked}
        onPress={() => {
          const added = newArgumentRow();
          setAddedId(added.id);
          props.onChange([...rows, added]);
        }}
      />
    </SettingsSection>
  );
}
