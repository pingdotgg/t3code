import { useGT } from "gt-react";
import {
  CheckIcon,
  CornerDownLeftIcon,
  ExternalLinkIcon,
  LinkIcon,
  ListFilterIcon,
  LogOutIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  UsersIcon,
} from "lucide-react";
import { memo, useState, type FormEvent, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import { appendToActivePrompt, useHasActiveComposer } from "./composerBridge";
import type { LinearTask } from "./linearApi";
import { splitTaskText, useLinearTasksStore } from "./linearTasksStore";
import {
  filteredProjectIds,
  groupTasks,
  linearProjectForT3,
  targetLinearProject,
  toggleProjectChoice,
  type ProjectChoice,
  type TaskGroup,
  type TaskSort,
} from "./linearTasksView";
import { useProjects } from "~/state/entities";

/** The open thread's T3 Code project; null for No project threads. */
export interface T3ProjectRef {
  readonly id: string;
  readonly title: string;
}

export function LinearIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={className}>
      <path d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z" />
    </svg>
  );
}

export const openInLinear = (url: string) => void ensureLocalApi().shell.openExternal(url);

/** The prompt text for a task: its name and link, which agents open with their Linear tools. */
export function taskPromptText(task: LinearTask): string {
  return `${task.identifier} ${task.title}\n${task.url}`;
}

/** Header button that opens the Linear tasks panel. */
export const LinearTasksButton = memo(function LinearTasksButton({
  t3Project,
}: {
  t3Project: T3ProjectRef | null;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const load = useLinearTasksStore((state) => state.load);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) void load();
      }}
    >
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Linear tasks`}
                className="shrink-0 [-webkit-app-region:no-drag]"
                onPointerEnter={() => void load()}
                onFocus={() => void load()}
              />
            }
          />
        }
        label={gt`Linear tasks`}
      >
        <LinearIcon className="size-3.5" />
      </SharedTooltipTrigger>
      <PopoverPopup width="lg" align="end" padding="none">
        <LinearTasksPanel t3Project={t3Project} onDone={() => setOpen(false)} />
      </PopoverPopup>
    </Popover>
  );
});

function LinearTasksPanel({
  onDone,
  t3Project,
}: {
  onDone: () => void;
  t3Project: T3ProjectRef | null;
}) {
  const status = useLinearTasksStore((state) => state.status);
  const error = useLinearTasksStore((state) => state.error);
  return (
    <div className="flex max-h-[min(32rem,70vh)] flex-col">
      {status === "signed-in" ? (
        <SignedInPanel onDone={onDone} t3Project={t3Project} />
      ) : (
        <SignInPanel />
      )}
      {error ? (
        <p role="alert" className="border-t px-3 py-2 text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function SignInPanel() {
  const gt = useGT();
  const status = useLinearTasksStore((state) => state.status);
  const signIn = useLinearTasksStore((state) => state.signIn);
  const cancelSignIn = useLinearTasksStore((state) => state.cancelSignIn);
  const signingIn = status === "signing-in";
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-8 text-center">
      <LinearIcon className="size-6 text-foreground" />
      {signingIn ? (
        <>
          <p className="text-sm text-muted-foreground">{gt`Approve T3 Code in your browser.`}</p>
          <div className="flex items-center gap-2">
            <Spinner size="sm" />
            <Button variant="ghost-muted" size="xs" onClick={cancelSignIn}>
              {gt`Cancel`}
            </Button>
          </div>
        </>
      ) : (
        <Button size="sm" onClick={() => void signIn()}>
          {gt`Sign in with Linear`}
        </Button>
      )}
    </div>
  );
}

function SignedInPanel({
  onDone,
  t3Project,
}: {
  onDone: () => void;
  t3Project: T3ProjectRef | null;
}) {
  const gt = useGT();
  const tasks = useLinearTasksStore((state) => state.tasks);
  const loading = useLinearTasksStore((state) => state.loading);
  const loadedAt = useLinearTasksStore((state) => state.loadedAt);
  const workspace = useLinearTasksStore((state) => state.workspace);
  const view = useLinearTasksStore((state) => state.view);
  const create = useLinearTasksStore((state) => state.create);
  const [draft, setDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const t3ProjectId = t3Project?.id ?? null;
  const groups = groupTasks({
    tasks,
    workspace,
    filter: view.filter,
    sort: view.sort,
    t3ProjectId,
  });
  const narrowTo = targetLinearProject(view.filter, workspace, t3ProjectId);
  const visibleCount = groups.reduce((total, group) => total + group.tasks.length, 0);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim() || creating) return;
    setCreating(true);
    create({ ...splitTaskText(draft), project: narrowTo ?? null })
      .then(() => setDraft(""))
      .catch(() => undefined)
      .finally(() => setCreating(false));
  };

  return (
    <>
      <form onSubmit={submit} className="flex items-center gap-1 border-b px-2 py-1.5">
        <input
          autoFocus
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          placeholder={narrowTo ? gt`New task in ${{ project: narrowTo.name }}` : gt`New task`}
          aria-label={gt`New task`}
          disabled={creating}
          className="h-7 min-w-0 flex-1 bg-transparent px-1.5 text-sm outline-none placeholder:text-placeholder"
        />
        {creating ? <Spinner size="sm" /> : null}
        <ViewMenu t3Project={t3Project} />
        <OptionsMenu t3Project={t3Project} />
      </form>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {visibleCount > 0 ? (
          groups.map((group) => (
            <section key={group.key} aria-label={group.tasks[0]?.project?.name ?? gt`No project`}>
              {view.sort === "project" ? <GroupHeader group={group} /> : null}
              <ul>
                {group.tasks.map((task) => (
                  <TaskRow key={task.id} task={task} onDone={onDone} />
                ))}
              </ul>
            </section>
          ))
        ) : loading || loadedAt === 0 ? (
          <div className="flex justify-center py-6">
            <Spinner size="sm" />
          </div>
        ) : (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            {gt`No open tasks.`}
          </p>
        )}
      </div>
    </>
  );
}

function GroupHeader({ group }: { group: TaskGroup }) {
  const gt = useGT();
  const projects = useProjects();
  const linked = projects.find((project) => project.id === group.project?.t3Link?.projectId);
  const project = group.tasks[0]?.project;
  return (
    <div className="flex items-center gap-2 px-3 pt-2 pb-1 text-xs text-muted-foreground">
      {project ? (
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: project.color }}
        />
      ) : null}
      <span className="truncate font-medium">{project?.name ?? gt`No project`}</span>
      {linked ? <span className="ms-auto shrink-0 truncate">{linked.title}</span> : null}
    </div>
  );
}

interface OptionProps {
  color?: string | undefined;
  detail?: string | undefined;
  children: ReactNode;
}

/** A menu choice's label: an optional project color, the name and a trailing detail. */
function OptionLabel({ color, detail, children }: OptionProps) {
  return (
    <>
      {color ? (
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: color }}
        />
      ) : null}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {detail ? (
        <span className="max-w-40 shrink-0 truncate text-muted-foreground">{detail}</span>
      ) : null}
    </>
  );
}

/** One choice of several, with a check when picked. */
function Option({ value, ...label }: OptionProps & { value: string }) {
  return (
    <MenuRadioItem value={value} closeOnClick>
      <span className="flex items-center gap-2">
        <OptionLabel {...label} />
        <MenuRadioItemIndicator />
      </span>
    </MenuRadioItem>
  );
}

/** A choice that can be picked together with others. The menu stays open. */
function CheckOption({
  checked,
  onCheckedChange,
  ...label
}: OptionProps & { checked: boolean; onCheckedChange: (checked: boolean) => void }) {
  return (
    <MenuCheckboxItem
      checked={checked}
      onCheckedChange={onCheckedChange}
      closeOnClick={false}
      indicatorPlacement="end"
    >
      <span className="flex items-center gap-2">
        <OptionLabel {...label} />
      </span>
    </MenuCheckboxItem>
  );
}

function ViewMenu({ t3Project }: { t3Project: T3ProjectRef | null }) {
  const gt = useGT();
  const workspace = useLinearTasksStore((state) => state.workspace);
  const view = useLinearTasksStore((state) => state.view);
  const setView = useLinearTasksStore((state) => state.setView);
  const projects = useProjects();
  const t3Title = (id: string | undefined) => projects.find((project) => project.id === id)?.title;
  const narrowed = filteredProjectIds(view.filter, workspace, t3Project?.id ?? null) !== undefined;
  const picked = (choice: ProjectChoice) => view.filter.includes(choice);
  const toggle = (choice: ProjectChoice) => (on: boolean) =>
    setView({ filter: toggleProjectChoice(view.filter, choice, on) });
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Filter and sort tasks`}
                aria-pressed={narrowed}
              />
            }
          />
        }
        label={gt`Filter and sort`}
      >
        <ListFilterIcon />
      </SharedTooltipTrigger>
      <MenuPopup align="end" className="max-h-[min(28rem,60vh)]">
        <MenuGroup>
          <MenuGroupLabel>{gt`Show`}</MenuGroupLabel>
          <CheckOption
            checked={view.filter.length === 0}
            onCheckedChange={() => setView({ filter: [] })}
          >
            {gt`All projects`}
          </CheckOption>
          {t3Project ? (
            <CheckOption
              checked={picked("this")}
              onCheckedChange={toggle("this")}
              detail={t3Project.title}
            >
              {gt`This project`}
            </CheckOption>
          ) : null}
          {workspace?.projects.map((project) => (
            <CheckOption
              key={project.id}
              checked={picked(`linear:${project.id}`)}
              onCheckedChange={toggle(`linear:${project.id}`)}
              color={project.color}
              detail={t3Title(project.t3Link?.projectId)}
            >
              {project.name}
            </CheckOption>
          ))}
          <CheckOption checked={picked("none")} onCheckedChange={toggle("none")}>
            {gt`No Linear project`}
          </CheckOption>
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{gt`Sort`}</MenuGroupLabel>
          <MenuRadioGroup
            value={view.sort}
            onValueChange={(value) => setView({ sort: value as TaskSort })}
          >
            <Option value="updated">{gt`Recently updated`}</Option>
            <Option value="project">{gt`Project`}</Option>
            <Option value="priority">{gt`Priority`}</Option>
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

function OptionsMenu({ t3Project }: { t3Project: T3ProjectRef | null }) {
  const gt = useGT();
  const workspace = useLinearTasksStore((state) => state.workspace);
  const teamId = useLinearTasksStore((state) => state.teamId);
  const setTeam = useLinearTasksStore((state) => state.setTeam);
  const load = useLinearTasksStore((state) => state.load);
  const signOut = useLinearTasksStore((state) => state.signOut);
  const linkProject = useLinearTasksStore((state) => state.linkProject);
  const linked = linearProjectForT3(workspace, t3Project?.id ?? null);
  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost-muted" size="icon-xs" aria-label={gt`Linear options`} />}
      >
        <MoreHorizontalIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {t3Project && workspace ? (
          <MenuSub>
            <MenuSubTrigger>
              <LinkIcon />
              {gt`Link to Linear project`}
              {linked ? (
                <MenuItemDetail>
                  <span className="block max-w-32 truncate">{linked.name}</span>
                </MenuItemDetail>
              ) : null}
            </MenuSubTrigger>
            <MenuSubPopup className="max-h-[min(28rem,60vh)]">
              <MenuRadioGroup
                value={linked?.id ?? ""}
                onValueChange={(value) =>
                  void linkProject({
                    t3ProjectId: t3Project.id,
                    t3ProjectTitle: t3Project.title,
                    linearProjectId: String(value) || null,
                  })
                }
              >
                {workspace.projects.map((project) => (
                  <Option key={project.id} value={project.id} color={project.color}>
                    {project.name}
                  </Option>
                ))}
                <Option value="">{gt`Not linked`}</Option>
              </MenuRadioGroup>
            </MenuSubPopup>
          </MenuSub>
        ) : null}
        {workspace && workspace.teams.length > 1 ? (
          <MenuSub>
            <MenuSubTrigger>
              <UsersIcon />
              {gt`Team for new tasks`}
            </MenuSubTrigger>
            <MenuSubPopup>
              <MenuRadioGroup value={teamId} onValueChange={(value) => setTeam(String(value))}>
                {workspace.teams.map((item) => (
                  <Option key={item.id} value={item.id}>
                    {item.name}
                  </Option>
                ))}
              </MenuRadioGroup>
            </MenuSubPopup>
          </MenuSub>
        ) : null}
        <MenuSeparator />
        <MenuItem onClick={() => void load({ force: true })}>
          <RefreshCwIcon />
          {gt`Refresh`}
        </MenuItem>
        <MenuItem onClick={() => void signOut()}>
          <LogOutIcon />
          {gt`Sign out of Linear`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function TaskRow({ task, onDone }: { task: LinearTask; onDone: () => void }) {
  const gt = useGT();
  const complete = useLinearTasksStore((state) => state.complete);
  const reopen = useLinearTasksStore((state) => state.reopen);
  const hasComposer = useHasActiveComposer();
  const done = task.state.type === "completed" || task.state.type === "canceled";
  const addToPrompt = () => {
    if (appendToActivePrompt(taskPromptText(task))) onDone();
    else toastManager.add({ type: "warning", title: gt`Open a thread to add this task.` });
  };
  return (
    <li className="group/task flex items-center gap-2 px-2 py-1 hover:bg-accent/60">
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={
              done ? gt`Reopen ${{ id: task.identifier }}` : gt`Complete ${{ id: task.identifier }}`
            }
            onClick={() => void (done ? reopen(task) : complete(task))}
            className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={task.state.name}
      >
        <span
          className={cn(
            "flex size-3.5 items-center justify-center rounded-full border-2",
            done && "text-background",
          )}
          style={{
            borderColor: task.state.color,
            backgroundColor: done ? task.state.color : undefined,
          }}
        >
          {done ? <CheckIcon className="size-2.5" strokeWidth={3} /> : null}
        </span>
      </SharedTooltipTrigger>
      <button
        type="button"
        onClick={addToPrompt}
        disabled={!hasComposer}
        className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
      >
        <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
          {task.identifier}
        </span>
        <span
          className={cn("min-w-0 truncate text-sm", done && "text-muted-foreground line-through")}
          dir="auto"
        >
          {task.title}
        </span>
      </button>
      <div className="flex shrink-0 opacity-0 transition-opacity group-focus-within/task:opacity-100 group-hover/task:opacity-100">
        {hasComposer ? (
          <SharedTooltipTrigger
            render={
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Add ${{ id: task.identifier }} to the prompt`}
                onClick={addToPrompt}
              />
            }
            label={gt`Add to prompt`}
          >
            <CornerDownLeftIcon />
          </SharedTooltipTrigger>
        ) : null}
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Open ${{ id: task.identifier }} in Linear`}
              onClick={() => openInLinear(task.url)}
            />
          }
          label={gt`Open in Linear`}
        >
          <ExternalLinkIcon />
        </SharedTooltipTrigger>
      </div>
    </li>
  );
}
