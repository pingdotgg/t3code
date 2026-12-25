import {
  addsArgumentLines,
  type ArgumentRow,
  editArgumentRow,
  newArgumentRow,
} from "@t3tools/client-runtime/argument-rows";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, FieldRow } from "./controls.tsx";

/** A command's arguments, one row each. A direct child of a page. */
export function ArgumentsSection(props: {
  readonly rows: ReadonlyArray<ArgumentRow>;
  /** Changes when a row's text is replaced from outside its input. */
  readonly revision?: number;
  readonly managedReason?: string | undefined;
  readonly locked: boolean;
  readonly onChange: (rows: ReadonlyArray<ArgumentRow>) => void;
}) {
  const m = useMessages();
  const { rows, revision = 0, managedReason } = props;
  const [addedKey, setAddedKey] = useState<string | null>(null);
  const locked = props.locked || managedReason !== undefined;
  const keyOf = (id: string) => `${revision}:${id}`;
  const hint = m(
    msg("One per row, in order. Each is passed exactly as written, so leave out quotes."),
  );
  const edit = (id: string, text: string) => {
    const next = editArgumentRow(rows, id, text);
    if (next.focus !== null) setAddedKey(keyOf(next.focus));
    props.onChange(next.rows);
  };
  return (
    <GroupedSection
      title={m(msg("Arguments"))}
      separated
      footer={managedReason === undefined ? hint : `${hint}\n${managedReason}`}
    >
      {rows.map((row, index) => (
        <FieldRow
          key={keyOf(row.id)}
          placeholder={m(msg`Argument ${{ number: index + 1 }}`)}
          defaultValue={row.value}
          verbatim
          autoFocus={keyOf(row.id) === addedKey}
          disabled={locked}
          takesEdit={(previous, next) => {
            if (!addsArgumentLines(previous, next)) return false;
            // The rows replace this input, which can't happen while it asks about the edit.
            setTimeout(() => edit(row.id, next), 0);
            return true;
          }}
          onRemove={() => props.onChange(rows.filter(({ id }) => id !== row.id))}
          onChange={(text) => edit(row.id, text)}
        />
      ))}
      <ActionRow
        icon="plus"
        title={m(msg("Add argument"))}
        disabled={locked}
        onPress={() => {
          const added = newArgumentRow();
          setAddedKey(keyOf(added.id));
          props.onChange([...rows, added]);
        }}
      />
    </GroupedSection>
  );
}
