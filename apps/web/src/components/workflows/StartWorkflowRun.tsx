/* oxlint-disable t3code/no-untranslated-copy -- the fork's Start run stays English until its words join the catalogs (FORK.md) */
// Fork: start a workflow run by hand, as the CLI and `t3_workflow` do (FORK.md).
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  parseWorkflowStartInput,
  startableWorkflows,
  workflowStartHint,
} from "@t3tools/client-runtime/workflow-start";
import type { EnvironmentId, WorkflowSummary } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { PlayIcon } from "lucide-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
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
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

export function StartWorkflowRun({
  environmentId,
  workflows,
  onStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly workflows: ReadonlyArray<WorkflowSummary>;
  readonly onStarted: (runId: string) => void;
}) {
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const [open, setOpen] = useState(false);
  const choices = startableWorkflows(workflows);
  if (!canStart || choices.length === 0) return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <PlayIcon />
        Start run
      </Button>
      {open ? (
        <StartWorkflowRunDialog
          environmentId={environmentId}
          choices={choices}
          onClose={() => setOpen(false)}
          onStarted={onStarted}
        />
      ) : null}
    </>
  );
}

function StartWorkflowRunDialog({
  environmentId,
  choices,
  onClose,
  onStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly choices: ReadonlyArray<WorkflowSummary>;
  readonly onClose: () => void;
  readonly onStarted: (runId: string) => void;
}) {
  const [name, setName] = useState(choices[0]!.name);
  const [inputText, setInputText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // One key for the dialog's life: a retry after a lost answer is the same run, not a second one.
  const [idempotencyKey] = useState(() => `client:${randomUUID()}`);
  const start = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "workflow start",
    reportFailure: false,
  });
  const chosen = choices.find((workflow) => workflow.name === name) ?? choices[0]!;

  const submit = () => {
    if (starting) return;
    const parsed = parseWorkflowStartInput(inputText);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setStarting(true);
    setError(null);
    void start({
      environmentId,
      input: { workflow: chosen.name, input: parsed.input, idempotencyKey },
    }).then((result) => {
      setStarting(false);
      if (AsyncResult.isFailure(result)) {
        if (isAtomCommandInterrupted(result)) return;
        const failure = squashAtomCommandFailure(result);
        setError(failure instanceof Error ? failure.message : String(failure));
        return;
      }
      if (AsyncResult.isSuccess(result)) onStarted(result.value.runId);
      onClose();
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !starting) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Start a workflow run</DialogTitle>
          <DialogDescription>
            Runs the workflow's newest version now, with the input below.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="start-workflow-name">Workflow</Label>
              <Select value={chosen.name} onValueChange={(value) => value && setName(value)}>
                <SelectTrigger id="start-workflow-name">
                  <SelectValue>{chosen.name}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {choices.map((workflow) => (
                    <SelectItem key={workflow.name} value={workflow.name}>
                      {workflow.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <p className="text-xs text-muted-foreground">{workflowStartHint(chosen)}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="start-workflow-input">Input (JSON, optional)</Label>
              <Textarea
                id="start-workflow-input"
                placeholder="{}"
                rows={5}
                value={inputText}
                onChange={(event) => {
                  setError(null);
                  setInputText(event.target.value);
                }}
              />
            </div>
            {error === null ? null : (
              <Alert variant="error" size="compact">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={starting} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={submit} disabled={starting}>
            {starting ? "Starting…" : "Start run"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
