import type { LabServantAction, LabServantTask } from "@t3tools/contracts";
import { T } from "gt-react";
import { CommandIcon, DatabaseIcon, EraserIcon, PackageIcon } from "lucide-react";

import { LaunchButton } from "../LabServantBrowserActions";
import type { LabServantDialog } from "./LabServantDialogs";
import { labservantActionState, type LabServantMenuContext } from "./labservantEnvironment.logic";

/** Laravel routines and configured project tasks for one checkout. */
export function LabServantTasksSection(props: {
  readonly context: LabServantMenuContext;
  readonly tasks: ReadonlyArray<LabServantTask>;
  readonly act: (action: LabServantAction) => void;
  readonly openDialog: (dialog: LabServantDialog) => void;
}) {
  const { context, tasks, act, openDialog } = props;
  const target = context.view.target;
  const taskState = labservantActionState("tasks", context);

  return (
    <div className="@container flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <h3 className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
          <T>Laravel routines</T>
        </h3>
        <div className="flex flex-wrap gap-1.5">
          <LaunchButton
            size="xs"
            variant="outline"
            state={labservantActionState("migrate", context)}
            onClick={() => act({ _tag: "environment.routine", target, routine: "migrate" })}
          >
            <DatabaseIcon />
            <T>Run migrations</T>
          </LaunchButton>
          <LaunchButton
            size="xs"
            variant="outline"
            state={labservantActionState("clearConfig", context)}
            onClick={() => act({ _tag: "environment.routine", target, routine: "clear-config" })}
          >
            <EraserIcon />
            <T>Clear config cache</T>
          </LaunchButton>
          <LaunchButton
            size="xs"
            variant="outline"
            state={labservantActionState("dumpAutoload", context)}
            onClick={() => act({ _tag: "environment.routine", target, routine: "dump-autoload" })}
          >
            <PackageIcon />
            <T>Dump autoload</T>
          </LaunchButton>
          <LaunchButton
            size="xs"
            variant="outline"
            state={labservantActionState("artisan", context)}
            onClick={() => openDialog({ kind: "artisan" })}
          >
            <CommandIcon />
            <T>Run artisan…</T>
          </LaunchButton>
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
          <T>Project tasks</T>
        </h3>
        {tasks.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No project tasks configured.</T>
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2 @lg:grid-cols-2">
            {tasks.map((task) => (
              <div
                key={task.id}
                className="flex items-start justify-between gap-2.5 rounded-lg border bg-card/30 p-2.5"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-xs font-medium text-foreground">{task.label}</span>
                  <span className="text-2xs text-muted-foreground">{task.description}</span>
                </div>
                <LaunchButton
                  size="xs"
                  variant="outline"
                  state={taskState}
                  onClick={() => act({ _tag: "task", target, taskId: task.id })}
                >
                  <T context="verb, button, run a LabServant project task">Run</T>
                </LaunchButton>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
