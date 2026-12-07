import type { Iter8Intent } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type KeyboardEvent, useState } from "react";

import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

const INTENTS = ["fix", "change", "question", "keep"] as const satisfies ReadonlyArray<Iter8Intent>;

function isIntent(value: unknown): value is Iter8Intent {
  return INTENTS.some((intent) => intent === value);
}

export function Iter8NoteComposer({
  pathLabel,
  disabled,
  onSubmit,
  onCancel,
}: {
  pathLabel: string;
  /** Blocks submitting only; the reviewer can keep writing. */
  disabled: boolean;
  /** Resolves false when the note was not saved, so the text stays for another try. */
  onSubmit: (note: { intent: Iter8Intent; body: string }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [intent, setIntent] = useState<Iter8Intent>("fix");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const trimmed = body.trim();
  const canSubmit = trimmed !== "" && !disabled && !saving;

  const intentLabel = (value: Iter8Intent) =>
    value === "fix"
      ? gt("Fix")
      : value === "change"
        ? gt("Change")
        : value === "question"
          ? gt("Question")
          : gt("Keep");

  const submit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    // A dropped connection leaves the outcome unknown; treating a throw as "not saved" keeps the
    // text so submitting again settles it.
    const saved = await Promise.resolve()
      .then(() => onSubmit({ intent, body: trimmed }))
      .catch(() => false);
    setSaving(false);
    if (saved) {
      setBody("");
      setIntent("fix");
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!saving) onCancel();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      // Claimed here so the dock's own Ctrl+Enter does not send the round.
      event.preventDefault();
      void submit();
    }
  };

  return (
    <div
      className="mb-1 flex flex-col gap-2 border-b border-border px-2 pt-1.5 pb-2.5"
      role="group"
      aria-label={gt("New note")}
      onKeyDown={onKeyDown}
    >
      <span className="truncate text-xs text-muted-foreground">
        {gt("Note on {path}", { path: pathLabel })}
      </span>
      <ToggleGroup
        aria-label={gt("Intent")}
        value={[intent]}
        onValueChange={(next) => {
          const value = next[0];
          if (isIntent(value)) setIntent(value);
        }}
      >
        {INTENTS.map((value) => (
          <Toggle key={value} value={value}>
            {intentLabel(value)}
          </Toggle>
        ))}
      </ToggleGroup>
      <Textarea
        aria-label={gt("Note")}
        size="sm"
        value={body}
        readOnly={saving}
        autoFocus
        onChange={(event) => setBody(event.target.value)}
      />
      <div className="flex justify-end gap-1">
        <Button size="xs" variant="ghost" disabled={saving} onClick={onCancel}>
          {gt("Cancel")}
        </Button>
        <Button size="xs" variant="default" disabled={!canSubmit} onClick={submit}>
          {saving ? gt("Saving…") : gt("Save note")}
        </Button>
      </div>
    </div>
  );
}
