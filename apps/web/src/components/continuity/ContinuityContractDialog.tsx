import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type {
  ContinuityAllowedAction,
  ContinuityContract,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { mSource, T, useGT } from "gt-react";
import { useState } from "react";

import { controlPlaneEnvironment } from "../../state/controlPlane";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

function failureText(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error ? (thrownErrorMessage(err, mSource) ?? err.message) : String(err);
}

export function ContinuityContractDialog({
  open,
  onOpenChange,
  environmentId,
  threadId,
  threadTitle,
  initialContract,
  onSaved,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly initialContract: ContinuityContract | null;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const upsertContract = useAtomCommand(controlPlaneEnvironment.continuityContractUpsert);
  const [objective, setObjective] = useState(initialContract?.objective ?? threadTitle);
  const [exitCriteria, setExitCriteria] = useState(initialContract?.exitCriteria ?? "");
  const [nextStep, setNextStep] = useState(initialContract?.nextStep ?? "");
  const [allowedAction, setAllowedAction] = useState<ContinuityAllowedAction>(
    initialContract?.allowedAction ?? "verify_only",
  );
  const [allowedPathsText, setAllowedPathsText] = useState(
    initialContract?.allowedPaths.join("\n") ?? "",
  );
  const [maxAutoResumes, setMaxAutoResumes] = useState(
    String(initialContract?.maxAutoResumes ?? 1),
  );
  const [maxExtraMinutes, setMaxExtraMinutes] = useState(
    String(initialContract?.maxExtraMinutes ?? 10),
  );
  const [maxCostUsd, setMaxCostUsd] = useState(
    initialContract?.maxCostUsd != null ? String(initialContract.maxCostUsd) : "",
  );
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    const trimmedObjective = objective.trim();
    const trimmedExit = exitCriteria.trim();
    const trimmedNext = nextStep.trim();
    if (!trimmedObjective || !trimmedExit || !trimmedNext) {
      toastManager.add({
        type: "error",
        title: gt`Fill in objective, exit criteria, and next authorized step.`,
      });
      return;
    }
    const parsedAttempts = Math.min(3, Math.max(1, Number.parseInt(maxAutoResumes, 10) || 1));
    const parsedMinutes = Math.min(60, Math.max(1, Number.parseInt(maxExtraMinutes, 10) || 10));
    const trimmedCost = maxCostUsd.trim();
    const parsedCost = trimmedCost.length === 0 ? null : Number(trimmedCost);
    if (parsedCost !== null && (!Number.isFinite(parsedCost) || parsedCost <= 0)) {
      toastManager.add({
        type: "error",
        title: gt`Cost cap must be a positive number.`,
      });
      return;
    }
    const allowedPaths = allowedPathsText
      .split(/\r?\n|,/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    setSaving(true);
    const result = await upsertContract({
      environmentId,
      input: {
        threadId,
        objective: trimmedObjective,
        exitCriteria: trimmedExit,
        nextStep: trimmedNext,
        allowedAction,
        allowedPaths,
        requireIsolatedWorktree: allowedAction === "edit_and_verify",
        maxAutoResumes: parsedAttempts,
        maxExtraMinutes: parsedMinutes,
        maxCostUsd: parsedCost,
      },
    });
    setSaving(false);

    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Completion contract saved`,
        description: threadTitle,
      });
      onSaved();
      onOpenChange(false);
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save completion contract`,
        description: failureText(result),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {initialContract === null ? <T>Define completion</T> : <T>Edit completion contract</T>}
          </DialogTitle>
          <DialogDescription>
            <T>
              Specify the exact objective, next authorized step, and boundaries. Conversation text
              never grants authority on its own.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="continuity-objective" className="text-sm font-medium text-foreground">
                <T>Objective</T>
              </label>
              <Input
                id="continuity-objective"
                value={objective}
                onChange={(event) => setObjective(event.target.value)}
                placeholder={gt`Example: Match "sao" to "São" while keeping exact IDs unchanged`}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="continuity-next-step" className="text-sm font-medium text-foreground">
                <T>Next authorized step</T>
              </label>
              <Input
                id="continuity-next-step"
                value={nextStep}
                onChange={(event) => setNextStep(event.target.value)}
                placeholder={gt`Example: Update the filter in src/search.ts and run search tests`}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="continuity-exit" className="text-sm font-medium text-foreground">
                <T>Exit criteria</T>
              </label>
              <Textarea
                id="continuity-exit"
                rows={2}
                value={exitCriteria}
                onChange={(event) => setExitCriteria(event.target.value)}
                placeholder={gt`Example: Local search tests pass on the current diff`}
              />
            </div>

            <div className="space-y-1.5">
              <span className="block text-sm font-medium text-foreground">
                <T>Allowed action</T>
              </span>
              <Select
                value={allowedAction}
                onValueChange={(value) => {
                  if (value === "verify_only" || value === "edit_and_verify") {
                    setAllowedAction(value);
                  }
                }}
              >
                <SelectTrigger aria-label={gt`Allowed action`}>
                  <SelectValue>
                    {allowedAction === "edit_and_verify"
                      ? gt`Edit and verify in isolated worktree`
                      : gt`Verify only (no file edits)`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="verify_only">
                    <T>Verify only (no file edits)</T>
                  </SelectItem>
                  <SelectItem value="edit_and_verify">
                    <T>Edit and verify in isolated worktree</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>

            {allowedAction === "edit_and_verify" ? (
              <>
                <div className="space-y-1.5">
                  <label htmlFor="continuity-paths" className="text-sm font-medium text-foreground">
                    <T>Allowed paths (optional, one per line)</T>
                  </label>
                  <Textarea
                    id="continuity-paths"
                    rows={2}
                    value={allowedPathsText}
                    onChange={(event) => setAllowedPathsText(event.target.value)}
                    placeholder={gt`src/search.ts`}
                  />
                </div>
                <div className="rounded-md border border-border bg-muted/40 p-3">
                  <p className="text-sm font-medium text-foreground">
                    <T>Isolated Git worktree required</T>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Edit-and-verify contracts always require a dedicated linked Git worktree and
                      cannot run in shared primary checkouts.
                    </T>
                  </p>
                </div>
              </>
            ) : null}

            <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="continuity-attempts"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Max attempts</T>
                </label>
                <Input
                  id="continuity-attempts"
                  type="number"
                  min={1}
                  max={3}
                  value={maxAutoResumes}
                  onChange={(event) => setMaxAutoResumes(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="continuity-minutes" className="text-xs font-medium text-foreground">
                  <T>Max extra minutes</T>
                </label>
                <Input
                  id="continuity-minutes"
                  type="number"
                  min={1}
                  max={60}
                  value={maxExtraMinutes}
                  onChange={(event) => setMaxExtraMinutes(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="continuity-cost" className="text-xs font-medium text-foreground">
                  <T>Cost cap (USD)</T>
                </label>
                <Input
                  id="continuity-cost"
                  type="number"
                  min={0.01}
                  step={0.5}
                  value={maxCostUsd}
                  onChange={(event) => setMaxCostUsd(event.target.value)}
                  placeholder={gt`Optional`}
                />
              </div>
            </div>

            <Alert variant="info">
              <AlertTitle>
                <T>What can happen while this window is closed</T>
              </AlertTitle>
              <AlertDescription>
                <T>
                  In shadow mode, continuity only logs predictions and never dispatches turns. In
                  pilot mode, it never runs git push, PR merges, production deploys, spending, or
                  external messages, and manual Stop always preserves existing edits.
                </T>
              </AlertDescription>
            </Alert>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button disabled={saving} onClick={() => void handleSave()}>
            <T>Save contract</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
