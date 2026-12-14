/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { FolderGit2Icon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { settingsScopeEnvironmentLabel } from "~/components/settings/settingsScopeAxis";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { STATUS_LOOK } from "../shared/look";
import type { ProjectEntry } from "./data";
import { shortRepository } from "./repository";
import { chooseScope } from "./scope";

const STEP_MS = 700;

const SETUP_STEPS = (project: ProjectEntry) => [
  `Clone ${shortRepository(project.repository)}`,
  `Check out ${project.branch}`,
  ...(project.setup ? [`Run ${project.setup}`] : []),
  "Add the folder to Project folders",
];

const DoneIcon = STATUS_LOOK.done.icon;
const WaitingIcon = STATUS_LOOK["not-started"].icon;

function StepMark({ state }: { readonly state: "done" | "running" | "waiting" }) {
  // The box is as tall as a line of the step, so the mark stays on its first line.
  return (
    <span className="flex h-5 shrink-0 items-center">
      {state === "done" ? (
        <DoneIcon aria-label="Done" className={cn("size-4", STATUS_LOOK.done.text)} />
      ) : state === "running" ? (
        <Spinner size="md" tone="muted" />
      ) : (
        <WaitingIcon
          aria-label="Not started"
          className={cn("size-4", STATUS_LOOK["not-started"].text)}
        />
      )}
    </span>
  );
}

function Choice({
  label,
  value,
  disabled,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly options: ReadonlyArray<{
    readonly value: string;
    readonly label: string;
    readonly icon: ReactNode;
  }>;
  readonly onChange: (value: string) => void;
}) {
  const chosen = options.find((option) => option.value === value);
  return (
    <div className="flex min-w-0 flex-col gap-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => (next === null ? undefined : onChange(next))}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue>
            <span className="flex min-w-0 items-center gap-2">
              {chosen?.icon}
              <span className="truncate">{chosen?.label}</span>
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="start" alignItemWithTrigger={false}>
          {options.map((option) => (
            <SelectItem key={option.value} hideIndicator value={option.value}>
              <span className="flex min-w-0 items-center gap-2">
                {option.icon}
                <span className="truncate">{option.label}</span>
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

export function FirstStartDialog({
  projects,
  open,
  onOpenChange,
}: {
  /** More than one for a whole Product, to choose from. */
  readonly projects: ReadonlyArray<ProjectEntry>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const computers = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const [pickedComputer, setPickedComputer] = useState<string | null>(null);
  const computer =
    computers.find((entry) => entry.environmentId === pickedComputer) ??
    computers.find((entry) => entry.environmentId === primaryEnvironmentId) ??
    computers[0];
  const [picked, setPicked] = useState(projects[0]!.slug);
  const project = projects.find((entry) => entry.slug === picked) ?? projects[0]!;
  /** How many steps are done; null before the start. */
  const [done, setDone] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the pretend steps' timer when the dialog goes away before they end
  useEffect(
    () => () => {
      if (timer.current !== null) clearInterval(timer.current);
    },
    [],
  );

  const steps = SETUP_STEPS(project);
  const started = done !== null;
  const finished = done === steps.length;
  const run = () => {
    let count = 0;
    setDone(0);
    timer.current = setInterval(() => {
      count += 1;
      setDone(count);
      if (count === steps.length && timer.current !== null) clearInterval(timer.current);
    }, STEP_MS);
  };
  const computerName = computer ? settingsScopeEnvironmentLabel(computer, computers) : null;
  const go = (to: () => Promise<void>) => {
    onOpenChange(false);
    void to();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Start work on {project.name}</DialogTitle>
          <DialogDescription>
            {computerName === null
              ? "No computer is connected. Connect one first, then start again."
              : `It isn't on a connected computer yet. Moorage Next makes its folder on ${computerName}; you don't have to pick one.`}
          </DialogDescription>
        </DialogHeader>
        {computerName === null ? null : (
          <DialogPanel>
            {projects.length > 1 ? (
              <Choice
                label="Project"
                value={project.slug}
                disabled={started}
                options={projects.map((entry) => ({
                  value: entry.slug,
                  label: entry.name,
                  icon: (
                    <FolderGit2Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  ),
                }))}
                onChange={setPicked}
              />
            ) : null}
            {computers.length > 1 && computer ? (
              <Choice
                label="Computer"
                value={computer.environmentId}
                disabled={started}
                options={computers.map((entry) => ({
                  value: entry.environmentId,
                  label: settingsScopeEnvironmentLabel(entry, computers),
                  icon: (
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={resolveEnvironmentMachineKind(entry.serverConfig)}
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  ),
                }))}
                onChange={setPickedComputer}
              />
            ) : null}
            <ol className="flex flex-col gap-2 text-sm">
              {steps.map((step, index) => {
                const state =
                  done === null || index > done ? "waiting" : index < done ? "done" : "running";
                return (
                  <li key={step} className="flex items-start gap-2">
                    <StepMark state={state} />
                    <span
                      className={cn(
                        "min-w-0 wrap-anywhere",
                        state === "waiting" && "text-muted-foreground",
                      )}
                    >
                      {step}
                    </span>
                  </li>
                );
              })}
            </ol>
            <p className="text-xs text-muted-foreground">
              Prototype: nothing is saved yet. The steps are only shown.
            </p>
          </DialogPanel>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {finished || computerName === null ? "Close" : "Cancel"}
          </Button>
          {computerName === null ? (
            <DialogAction
              size="sm"
              onClick={() => go(() => navigate({ to: "/settings/connections" }))}
            >
              Open Environments
            </DialogAction>
          ) : finished ? (
            <DialogAction
              size="sm"
              onClick={() =>
                go(() => {
                  chooseScope(project.slug);
                  return navigate({
                    to: "/products/$projectSlug",
                    params: { projectSlug: project.slug },
                  });
                })
              }
            >
              Open its Work
            </DialogAction>
          ) : (
            // Not `disabled`, which would take the keyboard's focus away before the last button.
            <DialogAction
              size="sm"
              aria-disabled={started}
              onClick={() => (started ? undefined : run())}
            >
              Make the folder
            </DialogAction>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
