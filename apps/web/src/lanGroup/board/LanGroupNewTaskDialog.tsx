import type {
  LanGroupAssignee,
  LanGroupId,
  LanGroupSnapshot,
  LanGroupTask,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId, useState, type FormEvent } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Textarea } from "../../components/ui/textarea";
import { sendLanGroupCommand } from "../client/hooks";
import { assigneeChoices, assigneeKey } from "./lanGroupBoard.logic";

/**
 * "New task" on the board, "hand on when done" in a task's detail (the new task waits on that
 * one), and "edit" of a task that has not started: a title, details, what counts as done, and a
 * person, someone's AI or the group AI.
 */
export function LanGroupNewTaskDialog({
  groupId,
  snapshot,
  after,
  editing,
  onClose,
  onCreated,
}: {
  readonly groupId: LanGroupId;
  readonly snapshot: LanGroupSnapshot;
  /** The task the new one comes after. */
  readonly after?: LanGroupTask;
  /** The task to change instead of adding one; who it is for stays when it may not change. */
  readonly editing?: { readonly task: LanGroupTask; readonly assigneeFixed: boolean };
  readonly onClose: () => void;
  readonly onCreated?: (taskId: LanGroupTaskId) => void;
}) {
  const gt = useGT();
  const formId = useId();
  const original = editing?.task;
  // A review stays with a person.
  const choices = assigneeChoices(snapshot.members).filter(
    (choice) => original?.kind !== "review" || choice.type === "member",
  );
  const [title, setTitle] = useState(original?.title ?? "");
  const [details, setDetails] = useState(original?.details ?? "");
  const [criteria, setCriteria] = useState(original?.acceptanceCriteria.join("\n") ?? "");
  const [assignee, setAssignee] = useState<LanGroupAssignee>(
    original?.assignee ?? { type: "group-ai" },
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = title.trim() !== "" && !submitting;

  const someone = gt("someone who left", { $context: "a group member no longer in the group" });
  const label = (choice: LanGroupAssignee) => {
    if (choice.type === "group-ai") {
      return gt("Group AI", { $context: "the AI that belongs to a LAN group" });
    }
    const name = snapshot.members.find((member) => member.id === choice.memberId)?.name ?? someone;
    return choice.type === "member-ai"
      ? gt("{name}'s AI", { name, $context: "a group member's own AI" })
      : name;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setSubmitting(true);
    setError(null);
    const acceptanceCriteria = criteria
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    try {
      if (original !== undefined) {
        await sendLanGroupCommand(groupId, {
          type: "task.update",
          taskId: original.id,
          title: title.trim(),
          details: details.trim(),
          acceptanceCriteria,
          ...(assigneeKey(assignee) === assigneeKey(original.assignee) ? {} : { assignee }),
        });
        onClose();
        return;
      }
      const result = await sendLanGroupCommand(groupId, {
        type: "task.create",
        title: title.trim(),
        details: details.trim(),
        acceptanceCriteria,
        assignee,
        waitsOn: after === undefined ? [] : [after.id],
      });
      const created = result.taskIds?.[0];
      onClose();
      if (created !== undefined) onCreated?.(created);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {original !== undefined ? (
              <T>Edit task</T>
            ) : after === undefined ? (
              <T>New task</T>
            ) : (
              <T>Hand on when done</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {original !== undefined
              ? gt("If its AI has not taken it yet, the AI gets the new version.")
              : after === undefined
                ? gt("It goes onto the group board in to-do.")
                : gt("The new task starts once “{title}” is done.", { title: after.title })}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <form className="flex flex-col gap-4" id={formId} onSubmit={submit}>
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              {gt("Title")}
              <Input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              {gt("Details")}
              <Textarea
                rows={3}
                value={details}
                onChange={(event) => setDetails(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              {gt("Done when")}
              <Textarea
                rows={2}
                value={criteria}
                placeholder={gt("One per line")}
                onChange={(event) => setCriteria(event.target.value)}
              />
            </label>
            <div className="flex flex-col gap-1.5 text-sm font-medium">
              {gt("For", { $context: "who a new group task goes to" })}
              <Select
                value={assigneeKey(assignee)}
                disabled={editing?.assigneeFixed === true}
                onValueChange={(key) => {
                  const chosen = choices.find((choice) => assigneeKey(choice) === key);
                  if (chosen !== undefined) setAssignee(chosen);
                }}
              >
                <SelectTrigger aria-label={gt("Who the task is for")}>
                  <SelectValue>{label(assignee)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {choices.map((choice) => (
                    <SelectItem key={assigneeKey(choice)} value={assigneeKey(choice)}>
                      {label(choice)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {editing?.assigneeFixed === true ? (
                <span className="text-xs font-normal text-muted-foreground">
                  {gt("Who it is for can only change before it starts.")}
                </span>
              ) : null}
            </div>
            {error !== null ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!ready}>
            {original !== undefined ? (
              <T context="button, saves changes to a group task">Save</T>
            ) : (
              <T context="button, puts a new task on the group board">Add task</T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
