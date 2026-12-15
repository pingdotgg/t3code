/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  type EnvironmentId,
  MOORAGE_SNAP_FIXED_MAX_LENGTH,
  type MoorageSnapFixed,
} from "@t3tools/contracts";
import { CheckIcon, RotateCcwIcon } from "lucide-react";
import { useId, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";
import { setFixed } from "./change";
import type { Artifact } from "./kinds";

/** Whether a Snap still waits for a fix. Nothing for other kinds or an older server. */
export function SnapState({ artifact }: { readonly artifact: Artifact }) {
  if (artifact.kind !== "snap" || artifact.fixed === undefined) return null;
  return artifact.fixed === null ? (
    <Badge size="sm" variant="warning" className="shrink-0">
      Open
    </Badge>
  ) : (
    <Badge size="sm" variant="success" className="shrink-0">
      <CheckIcon aria-hidden />
      Fixed
    </Badge>
  );
}

/** Marks a Snap fixed, asking what fixed it, or opens a fixed one again. */
export function SnapFixedButton({
  environmentId,
  artifact,
  fixed,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly fixed: MoorageSnapFixed | null;
}) {
  const field = useId();
  const [open, setOpen] = useState(false);
  const [what, setWhat] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async (next: { readonly what: string } | null) => {
    setSaving(true);
    const done = await setFixed(environmentId, artifact, next);
    setSaving(false);
    if (done) {
      setOpen(false);
      setWhat("");
    }
  };

  if (fixed !== null) {
    return (
      <Button size="sm" variant="outline" disabled={saving} onClick={() => void save(null)}>
        <RotateCcwIcon />
        Reopen
      </Button>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="outline" />}>
        <CheckIcon />
        Mark fixed
      </PopoverTrigger>
      <PopoverPopup align="end" aria-label="Mark fixed" className="w-80">
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save({ what: what.trim() });
          }}
        >
          <PopoverTitle>Mark fixed</PopoverTitle>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={field}>What fixed it? (optional)</Label>
            <Input
              id={field}
              placeholder="A commit, a change, a proof Snap"
              maxLength={MOORAGE_SNAP_FIXED_MAX_LENGTH}
              value={what}
              disabled={saving}
              onChange={(event) => setWhat(event.target.value)}
            />
          </div>
          <div className="flex justify-end">
            <Button size="sm" type="submit" disabled={saving}>
              <CheckIcon />
              Mark fixed
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}
