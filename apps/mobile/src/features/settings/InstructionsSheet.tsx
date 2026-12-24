import { useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";

/** Edits one long text setting. */
export function InstructionsSheet(props: {
  readonly title: string;
  /** Null where the selected environments differ. */
  readonly saved: string | null;
  readonly placeholder: string;

  /** Resolves to whether it was saved; the sheet stays open with the text otherwise. */
  readonly onSave: (text: string) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [saved] = useState(props.saved);
  const [text, setText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(true);
  // Against what is saved now: after a save that reached only some environments, they differ.
  const changed = text !== null && text !== props.saved;
  const save = async () => {
    if (text === null) return;
    Keyboard.dismiss();
    setSaving(true);
    const done = await props.onSave(text.trim());
    setSaving(false);
    if (done) setOpen(false);
  };
  return (
    <Sheet
      title={props.title}
      fullHeight
      open={open}
      dismissDisabled={saving}
      onCloseRequest={
        changed
          ? () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setOpen(false),
                },
              ])
          : undefined
      }
      confirm={{
        label: gt`Save`,
        disabled: !changed,
        loading: saving,
        onPress: () => void save(),
      }}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        <ListSection>
          <ListInputRow
            accessibilityLabel={props.title}
            value={text ?? saved ?? ""}
            placeholder={
              saved === null
                ? gt`Mixed. Enter instructions to apply to all selected targets.`
                : props.placeholder
            }
            multiline
            autoFocus
            disabled={saving}
            onChangeText={setText}
          />
        </ListSection>
      </SheetFormScrollView>
    </Sheet>
  );
}
