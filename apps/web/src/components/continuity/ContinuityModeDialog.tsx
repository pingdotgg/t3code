import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ContinuityMode, EnvironmentId, ThreadContinuityConfig } from "@t3tools/contracts";
import { mSource, T, useGT } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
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
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

function failureText(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error ? (thrownErrorMessage(err, mSource) ?? err.message) : String(err);
}

export function ContinuityModeDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  config,
  canWriteAccess,
  onSaved,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly config: ThreadContinuityConfig;
  readonly canWriteAccess: boolean;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [mode, setMode] = useState<ContinuityMode>(config.mode);
  const [paused, setPaused] = useState(config.paused);
  const [allowEdits, setAllowEdits] = useState(config.allowIsolatedWorktreeEdits);
  const [maxAttempts, setMaxAttempts] = useState(String(config.maxAutoResumesPerObjective));
  const [maxMinutes, setMaxMinutes] = useState(String(config.maxExtraMinutesPerAttempt));
  const [maxCostUsd, setMaxCostUsd] = useState(
    config.maxCostUsdPerObjective != null ? String(config.maxCostUsdPerObjective) : "",
  );
  const [saving, setSaving] = useState(false);

  const trimmedCost = maxCostUsd.trim();
  const parsedCost = trimmedCost.length === 0 ? null : Number(trimmedCost);
  const missingCostCapForPilot =
    mode === "pilot" && (parsedCost === null || !Number.isFinite(parsedCost) || parsedCost <= 0);

  const handleSave = async () => {
    if (
      trimmedCost.length > 0 &&
      (parsedCost === null || !Number.isFinite(parsedCost) || parsedCost <= 0)
    ) {
      toastManager.add({
        type: "error",
        title: gt`Cost cap must be a positive number.`,
      });
      return;
    }
    if (missingCostCapForPilot) {
      toastManager.add({
        type: "error",
        title: gt`Set a cost cap before enabling pilot mode.`,
      });
      return;
    }

    const parsedAttempts = Math.min(3, Math.max(1, Number.parseInt(maxAttempts, 10) || 1));
    const parsedMinutes = Math.min(60, Math.max(1, Number.parseInt(maxMinutes, 10) || 10));

    setSaving(true);
    const result = await updateServerSettings({
      environmentId,
      input: {
        patch: {
          threadContinuity: {
            mode,
            paused,
            maxConcurrentPerEnvironment: config.maxConcurrentPerEnvironment,
            maxAutoResumesPerObjective: parsedAttempts,
            maxExtraMinutesPerAttempt: parsedMinutes,
            maxCostUsdPerObjective: parsedCost,
            allowIsolatedWorktreeEdits: allowEdits,
          },
        },
      },
    });
    setSaving(false);

    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Continuity policy updated`,
        description: environmentLabel,
      });
      onSaved();
      onOpenChange(false);
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update continuity policy`,
        description: failureText(result),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Mode and limits</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Configure continuity limits for this environment. Shadow mode is the default and
              dispatches zero automatic turns.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <span className="block text-sm font-medium text-foreground">
                <T>Execution mode</T>
              </span>
              <Select
                value={mode}
                disabled={!canWriteAccess}
                onValueChange={(value) => {
                  if (value === "shadow" || value === "pilot") setMode(value);
                }}
              >
                <SelectTrigger aria-label={gt`Execution mode`}>
                  <SelectValue>
                    {mode === "pilot"
                      ? gt`Pilot mode (guarded single-slot resume)`
                      : gt`Shadow mode (predictions only)`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="shadow">
                    <T>Shadow mode (predictions only)</T>
                  </SelectItem>
                  <SelectItem value="pilot">
                    <T>Pilot mode (guarded single-slot resume)</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-md border border-border p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  <T>Pause automatic continuity</T>
                </p>
                <p className="text-xs text-muted-foreground">
                  <T>Immediately halts new admissions while preserving history and worktrees.</T>
                </p>
              </div>
              <Switch
                checked={paused}
                disabled={!canWriteAccess}
                onCheckedChange={(checked) => setPaused(Boolean(checked))}
                aria-label={gt`Pause automatic continuity`}
              />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-md border border-border p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  <T>Allow edits in isolated worktrees</T>
                </p>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Off by default. When enabled, pilot contracts with edit permission may run only
                    in a dedicated linked Git worktree.
                  </T>
                </p>
              </div>
              <Switch
                checked={allowEdits}
                disabled={!canWriteAccess}
                onCheckedChange={(checked) => setAllowEdits(Boolean(checked))}
                aria-label={gt`Allow edits in isolated worktrees`}
              />
            </div>

            <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="continuity-mode-attempts"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Auto-resumes per objective</T>
                </label>
                <Input
                  id="continuity-mode-attempts"
                  type="number"
                  min={1}
                  max={3}
                  disabled={!canWriteAccess}
                  value={maxAttempts}
                  onChange={(event) => setMaxAttempts(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label
                  htmlFor="continuity-mode-minutes"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Extra minutes per attempt</T>
                </label>
                <Input
                  id="continuity-mode-minutes"
                  type="number"
                  min={1}
                  max={60}
                  disabled={!canWriteAccess}
                  value={maxMinutes}
                  onChange={(event) => setMaxMinutes(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label
                  htmlFor="continuity-mode-cost"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Cost cap (USD)</T>
                </label>
                <Input
                  id="continuity-mode-cost"
                  type="number"
                  min={0.01}
                  step={0.5}
                  disabled={!canWriteAccess}
                  value={maxCostUsd}
                  onChange={(event) => setMaxCostUsd(event.target.value)}
                  placeholder={gt`Required for pilot`}
                />
              </div>
            </div>

            {missingCostCapForPilot ? (
              <Alert variant="warning">
                <AlertTitle>
                  <T>Cost cap required</T>
                </AlertTitle>
                <AlertDescription>
                  <T>
                    Pilot mode stays blocked in shadow until an explicit USD cap per objective is
                    configured.
                  </T>
                </AlertDescription>
              </Alert>
            ) : null}

            {!canWriteAccess ? (
              <Alert variant="info">
                <AlertDescription>
                  <T>Changing continuity mode or limits requires access:write permission.</T>
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={!canWriteAccess || saving || missingCostCapForPilot}
            onClick={() => void handleSave()}
          >
            <T>Save policy</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
