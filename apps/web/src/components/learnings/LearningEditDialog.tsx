import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type Learning, LEARNING_TEXT_MAX_LENGTH } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { learningEnvironment } from "../../state/learnings";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";

// The popup unmounts when closed, so each open starts from the current text.
function LearningEditForm({
  environmentId,
  learning,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly learning: Learning;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const [draft, setDraft] = useState({
    guidance: learning.guidance,
    situation: learning.situation,
    reason: learning.reason,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const update = useAtomCommand(learningEnvironment.update, { reportFailure: false });
  const input = {
    id: learning.id,
    guidance: draft.guidance.trim(),
    situation: draft.situation.trim(),
    reason: draft.reason.trim(),
  };
  const canSave = !saving && input.guidance !== "" && input.situation !== "" && input.reason !== "";
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    const result = await update({ environmentId, input });
    setSaving(false);
    if (result._tag === "Success") onSaved();
    else if (!isAtomCommandInterrupted(result)) {
      setError(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`);
    }
  };
  const fields = [
    { key: "guidance", label: gt({ context: "field: a learning's guidance" })`What to do` },
    { key: "situation", label: gt({ context: "field: a learning's situation" })`When it applies` },
    { key: "reason", label: gt({ context: "field: a learning's reason" })`Why` },
  ] as const;

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Edit learning</T>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          {fields.map(({ key, label }) => (
            <div key={key} className="grid gap-1.5">
              <Label htmlFor={`${id}-${key}`}>{label}</Label>
              <Textarea
                id={`${id}-${key}`}
                dir="auto"
                required
                maxLength={LEARNING_TEXT_MAX_LENGTH[key]}
                value={draft[key]}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, [key]: event.target.value }))
                }
              />
            </div>
          ))}
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {error}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSave}>
          {saving ? gt`Saving…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function LearningEditDialog({
  open,
  onOpenChange,
  ...props
}: {
  readonly environmentId: EnvironmentId;
  readonly learning: Learning;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <LearningEditForm {...props} onSaved={() => onOpenChange(false)} />
      </DialogPopup>
    </Dialog>
  );
}
