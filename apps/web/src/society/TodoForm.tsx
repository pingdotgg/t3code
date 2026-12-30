/**
 * The add/edit dialog for a to-do: a title, optional notes, and where it belongs. Unassigned
 * leaves the project to the master; "No project" pins it outside every project on purpose.
 */

import type { SocietyProject } from "@t3tools/society/protocol";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  Input,
  Textarea,
} from "./ui";

/** `""` leaves routing to the master, `"none"` means no project, otherwise a project id. */
export interface TodoFormValues {
  readonly title: string;
  readonly body: string;
  readonly project: string;
}

export interface TodoFormProps {
  readonly mode: "new" | "edit";
  readonly projects: readonly SocietyProject[];
  readonly initial?: Partial<TodoFormValues> | undefined;
  readonly saving?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly open?: boolean | undefined;
  readonly onSubmit: (values: TodoFormValues) => void;
  readonly onClose: () => void;
}

export function TodoForm(props: TodoFormProps) {
  const gt = useGT();
  const id = useId();
  const [title, setTitle] = useState(props.initial?.title ?? "");
  const [body, setBody] = useState(props.initial?.body ?? "");
  const [project, setProject] = useState(props.initial?.project ?? "");
  const ready = title.trim().length > 0 && !props.saving;

  const submit = () => {
    if (!ready) return;
    props.onSubmit({ title: title.trim(), body: body.trim(), project });
  };

  return (
    <Dialog
      open={props.open ?? true}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{props.mode === "new" ? <T>New to-do</T> : <T>Edit to-do</T>}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${id}-title`} className="text-xs font-medium text-foreground">
                  <T>Title</T>
                </label>
                <Input
                  id={`${id}-title`}
                  value={title}
                  maxLength={300}
                  placeholder={gt`What needs doing?`}
                  aria-label={gt`Title`}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${id}-notes`} className="text-xs font-medium text-foreground">
                  <T>Notes</T>
                </label>
                <Textarea
                  id={`${id}-notes`}
                  value={body}
                  rows={4}
                  placeholder={gt`Optional notes for whoever starts it`}
                  aria-label={gt`Notes`}
                  onChange={(event) => setBody(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${id}-project`} className="text-xs font-medium text-foreground">
                  <T>Project</T>
                </label>
                <select
                  id={`${id}-project`}
                  value={project}
                  onChange={(event) => setProject(event.target.value)}
                  className="h-8 w-full rounded-lg border border-input bg-background px-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <option value="">{gt`Unassigned (Master routes)`}</option>
                  <option value="none">{gt`No project`}</option>
                  {props.projects.map((candidate) => (
                    <option key={candidate.t3_project_id} value={candidate.t3_project_id}>
                      {candidate.name}
                    </option>
                  ))}
                </select>
              </div>
              {props.error ? (
                <p role="alert" className="text-xs text-destructive">
                  {props.error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" variant="default" disabled={!ready}>
              {props.mode === "new" ? <T>Add to-do</T> : <T>Save changes</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
