/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { CheckIcon, LoaderIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { cn } from "~/lib/utils";
import type { ProjectEntry } from "./data";

const SETUP_STEPS = (project: ProjectEntry) => [
  `Clone ${project.repository}`,
  `Check out ${project.branch}`,
  ...(project.setup ? [`Run setup: ${project.setup}`] : []),
  `Add "${project.name}" to your projects in the sidebar and open your thread`,
];

export function FirstStartDialog({
  project,
  open,
  onOpenChange,
}: {
  readonly project: ProjectEntry;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [done, setDone] = useState(0);
  const steps = SETUP_STEPS(project);
  const run = () => {
    setDone(0);
    steps.forEach((_, index) => setTimeout(() => setDone(index + 1), 700 * (index + 1)));
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setDone(0);
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Start work on {project.name}</DialogTitle>
          <DialogDescription>
            {project.name} isn't on a connected computer yet. Moorage Next makes the checkout for
            you; there's no folder to pick.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="flex flex-col gap-2 text-sm">
            {steps.map((step, index) => (
              <li key={step} className="flex items-center gap-2">
                {index < done ? (
                  <CheckIcon className="size-4 text-success" />
                ) : index === done && done > 0 ? (
                  <LoaderIcon className="size-4 animate-spin text-warning" />
                ) : (
                  <span className="size-4 rounded-full border" />
                )}
                <span className={cn(index >= done && "text-muted-foreground")}>{step}</span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-muted-foreground">
            Prototype: these steps are simulated.
          </p>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {done === steps.length ? "Close" : "Cancel"}
          </Button>
          <Button size="sm" disabled={done > 0} onClick={run}>
            Make the checkout
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
