import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import {
  PROJECT_RUNTIME_PRESETS,
  type EnvironmentId,
  type ProjectRuntimeId,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { CheckIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { runtimeFromAddDraft } from "./ProjectRuntimesSettings.logic";
import { useSaveProjectRuntime } from "./useSaveProjectRuntime";

const [FIRST_PRESET] = PROJECT_RUNTIME_PRESETS;

/** Mounted per open, so each open starts from a fresh draft. */
export function AddProjectRuntimeDialog({
  onClose,
  onAdded,
  environmentId,
  environmentLabel,
  existingIds,
}: {
  readonly onClose: () => void;
  readonly onAdded: (id: ProjectRuntimeId) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly existingIds: ReadonlySet<string>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const save = useSaveProjectRuntime(environmentId);
  const [presetId, setPresetId] = useState(FIRST_PRESET?.id ?? "");
  const [name, setName] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const preset =
    PROJECT_RUNTIME_PRESETS.find((candidate) => candidate.id === presetId) ?? FIRST_PRESET;
  if (preset === undefined) return null;
  const nameValue = name ?? preset.runtime.displayName;
  const result = runtimeFromAddDraft({ name: nameValue, preset }, existingIds, messages);
  const nameError = submitted && Result.isFailure(result) ? result.failure.name : undefined;

  const submit = async () => {
    setSubmitted(true);
    if (Result.isFailure(result)) return;
    setSaving(true);
    setSaveError(null);
    const saved = await save(result.success.id, result.success.config);
    setSaving(false);
    if (saved.ok) {
      onAdded(result.success.id);
      onClose();
    } else if (!saved.interrupted) {
      setSaveError(saved.message);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Add runtime</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              T3 runs these commands on <Var>{environmentLabel}</Var>. Your project, its worktrees
              folder and T3's attachments folder must exist at the same paths inside the runtime, or
              you can add path map entries after adding it. Check the commands of an unverified
              preset before using it.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="add-project-runtime-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <RadioGroup
              aria-label={gt`Preset`}
              value={preset.id}
              onValueChange={(next) => {
                setPresetId(String(next));
                setName(null);
              }}
              className="grid grid-cols-1"
            >
              {PROJECT_RUNTIME_PRESETS.map((option) => (
                <RadioPrimitive.Root
                  key={option.id}
                  value={option.id}
                  className="relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">
                      {option.label}
                    </span>
                    {option.runtime.detect === undefined ? (
                      <span className="block text-xs text-muted-foreground">
                        <T>Auto never picks it; choose it in a project's Run in.</T>
                      </span>
                    ) : null}
                  </span>
                  {option.verified ? null : (
                    <Badge variant="warning" size="sm">
                      <T>Unverified</T>
                    </Badge>
                  )}
                  <RadioPrimitive.Indicator
                    className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                    aria-hidden
                  >
                    <CheckIcon className="size-3.5 shrink-0" />
                  </RadioPrimitive.Indicator>
                </RadioPrimitive.Root>
              ))}
            </RadioGroup>
            <div className="grid gap-1.5">
              <Label htmlFor="add-project-runtime-name">
                <T>Name</T>
              </Label>
              <Input
                id="add-project-runtime-name"
                value={nameValue}
                onChange={(event) => setName(event.target.value)}
                maxLength={64}
                aria-invalid={nameError !== undefined}
                aria-describedby={nameError === undefined ? undefined : "add-project-runtime-error"}
              />
              {nameError === undefined ? null : (
                <p id="add-project-runtime-error" role="alert" className="text-xs text-destructive">
                  {nameError}
                </p>
              )}
            </div>
            {saveError === null ? null : (
              <p role="alert" className="text-sm whitespace-pre-line text-destructive">
                {saveError}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="add-project-runtime-form" disabled={saving}>
            {saving ? <Spinner className="size-3.5" /> : null}
            <T>Add runtime</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
