import type { LabServantAction, LabServantTask } from "@t3tools/contracts";
import {
  ArrowUpRightIcon,
  CodeIcon,
  CommandIcon,
  DatabaseIcon,
  DownloadIcon,
  EraserIcon,
  FlaskConicalIcon,
  FolderOpenIcon,
  ListChecksIcon,
  LogInIcon,
  MoreHorizontalIcon,
  PackageIcon,
  PlayIcon,
  RepeatIcon,
  RotateCwIcon,
  SquareIcon,
  TerminalSquareIcon,
  Trash2Icon,
} from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { type ComponentType, Fragment, type ReactElement } from "react";

import { Button } from "../../ui/button";
import {
  Menu,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import {
  LABSERVANT_DISABLED_REASONS,
  type ItemState,
  type LabServantActionId,
  labservantActionIds,
  labservantActionState,
  type LabServantMenuContext,
} from "./labservantEnvironment.logic";
import type { LabServantDialog } from "./LabServantDialogs";

const ACTION_LABELS: Record<LabServantActionId, string> = {
  openSite: msg("Open site"),
  loginLink: msg("Open login link"),
  openEditor: msg("Open in editor"),
  openTerminal: msg("Open terminal"),
  tablePlus: msg("Open database in TablePlus"),
  finder: msg("Show in Finder"),
  devStart: msg("Start dev stack"),
  devStop: msg("Stop dev stack"),
  devRestart: msg("Restart dev stack"),
  tasks: msg("Tasks"),
  artisan: msg("Run artisan…"),
  migrate: msg("Run migrations"),
  clearConfig: msg("Clear config cache"),
  dumpAutoload: msg("Dump autoload"),
  resetTests: msg("Reset test database…"),
  changeClient: msg("Change client…"),
  remove: msg("Remove…"),
  updateSource: msg("Update source"),
};

const ACTION_ICONS: Record<LabServantActionId, ComponentType<{ className?: string }>> = {
  openSite: ArrowUpRightIcon,
  loginLink: LogInIcon,
  openEditor: CodeIcon,
  openTerminal: TerminalSquareIcon,
  tablePlus: DatabaseIcon,
  finder: FolderOpenIcon,
  devStart: PlayIcon,
  devStop: SquareIcon,
  devRestart: RotateCwIcon,
  tasks: ListChecksIcon,
  artisan: CommandIcon,
  migrate: DatabaseIcon,
  clearConfig: EraserIcon,
  dumpAutoload: PackageIcon,
  resetTests: FlaskConicalIcon,
  changeClient: RepeatIcon,
  remove: Trash2Icon,
  updateSource: DownloadIcon,
};

/** Groups separated in the menu, in order. */
const GROUPS: ReadonlyArray<ReadonlyArray<LabServantActionId>> = [
  ["openSite", "loginLink", "openEditor", "openTerminal", "tablePlus", "finder"],
  ["devStart", "devStop", "devRestart"],
  ["tasks", "artisan", "migrate", "clearConfig", "dumpAutoload", "updateSource"],
  ["resetTests", "changeClient"],
  ["remove"],
];

const TASK_GROUP_LABELS: Record<LabServantTask["group"], string> = {
  tests: msg("Tests"),
  quality: msg("Quality"),
  app: msg("App"),
  data: msg("Data"),
};

export interface LabServantMenuHandlers {
  readonly act: (action: LabServantAction) => void;
  readonly openDialog: (dialog: LabServantDialog) => void;
  readonly openSite: () => void;
  readonly openLoginLink: () => void;
  readonly openEditor: () => void;
  readonly openTerminal: () => void;
  /** Shows the dev stack's output after starting or restarting it. */
  readonly showDevOutput: () => void;
}

function DisabledReason(props: { state: ItemState; children: ReactElement }) {
  const resolve = useMessages();
  if (props.state === null) return props.children;
  return (
    <SharedTooltipTrigger
      render={props.children}
      label={resolve(LABSERVANT_DISABLED_REASONS[props.state])}
    />
  );
}

/** Everything else the user can do with the environment, behind the header's overflow button. */
export function LabServantActionsMenu(props: {
  readonly context: LabServantMenuContext;
  /** A thread lends a T3 terminal that starts in the checkout. */
  readonly canOpenTerminal: boolean;
  readonly tasks: ReadonlyArray<LabServantTask>;
  readonly handlers: LabServantMenuHandlers;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { context, handlers } = props;
  const { view } = context;
  const target = view.target;
  const environmentId = view.environment?.id;
  const listed = new Set(labservantActionIds(view, props.canOpenTerminal));
  const run: Record<LabServantActionId, () => void> = {
    openSite: handlers.openSite,
    loginLink: handlers.openLoginLink,
    openEditor: handlers.openEditor,
    openTerminal: handlers.openTerminal,
    tablePlus: () => handlers.act({ _tag: "openOnHost", target, app: "tableplus" }),
    finder: () => handlers.act({ _tag: "openOnHost", target, app: "finder" }),
    devStart: () => {
      if (environmentId === undefined) return;
      handlers.act({ _tag: "dev", environmentId, op: "start" });
      handlers.showDevOutput();
    },
    devStop: () => {
      if (environmentId !== undefined) handlers.act({ _tag: "dev", environmentId, op: "stop" });
    },
    devRestart: () => {
      if (environmentId === undefined) return;
      handlers.act({ _tag: "dev", environmentId, op: "restart" });
      handlers.showDevOutput();
    },
    tasks: () => undefined,
    artisan: () => handlers.openDialog({ kind: "artisan" }),
    migrate: () => handlers.act({ _tag: "environment.routine", target, routine: "migrate" }),
    clearConfig: () =>
      handlers.act({ _tag: "environment.routine", target, routine: "clear-config" }),
    dumpAutoload: () =>
      handlers.act({ _tag: "environment.routine", target, routine: "dump-autoload" }),
    resetTests: () => handlers.openDialog({ kind: "resetTests" }),
    changeClient: () => handlers.openDialog({ kind: "changeClient" }),
    remove: () => handlers.openDialog({ kind: "remove" }),
    updateSource: () => handlers.act({ _tag: "source.update" }),
  };
  const groups = GROUPS.map((group) => group.filter((id) => listed.has(id))).filter(
    (group) => group.length > 0,
  );
  const taskGroups = (["tests", "quality", "app", "data"] as const)
    .map((group) => ({ group, tasks: props.tasks.filter((task) => task.group === group) }))
    .filter((entry) => entry.tasks.length > 0);

  const item = (id: LabServantActionId) => {
    const state = labservantActionState(id, context);
    const Icon = ACTION_ICONS[id];
    if (id === "tasks") {
      if (taskGroups.length === 0) return null;
      return (
        <MenuSub key={id}>
          <DisabledReason state={state}>
            <MenuSubTrigger disabled={state !== null}>
              <Icon className="size-3.5" />
              {resolve(ACTION_LABELS[id])}
            </MenuSubTrigger>
          </DisabledReason>
          <MenuSubPopup className="max-w-72">
            {taskGroups.map(({ group, tasks }, index) => (
              <Fragment key={group}>
                {index > 0 ? <MenuSeparator /> : null}
                <MenuGroupLabel>{resolve(TASK_GROUP_LABELS[group])}</MenuGroupLabel>
                {tasks.map((task) => (
                  <MenuItem
                    key={task.id}
                    onClick={() => handlers.act({ _tag: "task", target, taskId: task.id })}
                  >
                    <span className="flex min-w-0 flex-col">
                      <span>{task.label}</span>
                      <span className="text-muted-foreground text-xs">{task.description}</span>
                    </span>
                  </MenuItem>
                ))}
              </Fragment>
            ))}
          </MenuSubPopup>
        </MenuSub>
      );
    }
    return (
      <DisabledReason key={id} state={state}>
        <MenuItem
          className={state !== null ? "data-disabled:pointer-events-auto" : undefined}
          disabled={state !== null}
          variant={id === "remove" ? "destructive" : "default"}
          onClick={run[id]}
        >
          <Icon className="size-3.5" />
          {resolve(ACTION_LABELS[id])}
        </MenuItem>
      </DisabledReason>
    );
  };

  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                aria-label={gt("More LabServant actions")}
                size="icon-xs"
                variant="ghost-muted"
              />
            }
          >
            <MoreHorizontalIcon className="size-4" />
          </MenuTrigger>
        }
        label={gt("More LabServant actions")}
      />
      <MenuPopup align="end" side="bottom">
        {groups.map((group, index) => (
          <Fragment key={group[0]}>
            {index > 0 ? <MenuSeparator /> : null}
            {group.map(item)}
          </Fragment>
        ))}
      </MenuPopup>
    </Menu>
  );
}
