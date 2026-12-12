import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import { msg, T, useGT } from "gt-react";
import {
  EllipsisIcon,
  FolderMinusIcon,
  FolderOpenIcon,
  FolderXIcon,
  SearchIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { m, type MessageResolver } from "../../i18n/messages";
import { useProject, useProjects, useThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import {
  closeThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  threadWorkspaceDialogAtom,
  type ThreadWorkspaceDialogRequest,
} from "../../state/threadWorkspace";
import { useAtomCommand } from "../../state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Radio, RadioGroup } from "../ui/radio-group";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** The thread's workspace folder is gone: what it was, and the ways back. */
export function missingWorkspaceBannerItem(
  input: {
    readonly thread: ScopedThreadRef;
    readonly path: string;
    readonly changeProject: boolean;
    readonly canMove: boolean;
    readonly checking: boolean;
    readonly onCheck: () => void;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem {
  const chooseFolder = () =>
    openThreadWorkspaceDialog(
      input.thread,
      input.changeProject ? "project-directory" : "directory",
    );
  const continueWithoutProject = () => openThreadWorkspaceDialog(input.thread, "scratch");
  const chooseFolderLabel = input.changeProject ? (
    <T>Change project folder</T>
  ) : (
    <T>Choose folder</T>
  );
  const moreLabel = resolve(msg("More actions"));
  return {
    id: `missing-workspace:${input.thread.threadId}`,
    variant: "warning",
    icon: <FolderXIcon />,
    title: <T>Workspace folder missing</T>,
    // The path's end names the missing folder, so the start gives way. Too narrow for that end
    // to fit, the path moves into the details popover.
    description: (
      <SharedTooltipTrigger
        render={<span className="flex min-w-0 font-mono @max-[30rem]:sr-only" />}
        label={input.path}
        side="top"
      >
        <MiddleTruncate value={input.path} showTitle={false} />
      </SharedTooltipTrigger>
    ),
    // Below the width where three actions fit beside the path's end, the two moves fold into a menu.
    actions: (
      <>
        {input.canMove ? (
          <>
            <Button
              size="xs"
              variant="ghost-muted"
              className="@max-3xl:hidden"
              onClick={chooseFolder}
            >
              {chooseFolderLabel}
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              className="@max-3xl:hidden"
              onClick={continueWithoutProject}
            >
              <T>Continue without project</T>
            </Button>
          </>
        ) : null}
        <Button size="xs" variant="ghost-muted" disabled={input.checking} onClick={input.onCheck}>
          {input.checking ? resolve(msg("Checking…")) : resolve(msg("Check again"))}
        </Button>
        {input.canMove ? (
          <Menu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={moreLabel}
                        className="@3xl:hidden"
                      />
                    }
                  />
                }
              >
                <EllipsisIcon />
              </TooltipTrigger>
              <TooltipPopup>{moreLabel}</TooltipPopup>
            </Tooltip>
            <MenuPopup side="top" align="end">
              <MenuItem onClick={chooseFolder}>
                <FolderOpenIcon />
                <MenuItemLabel>{chooseFolderLabel}</MenuItemLabel>
              </MenuItem>
              <MenuItem onClick={continueWithoutProject}>
                <FolderMinusIcon />
                <MenuItemLabel>
                  <T>Continue without project</T>
                </MenuItemLabel>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
      </>
    ),
  };
}

export function ThreadWorkspaceDialogHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  return request === null ? null : (
    // The key is on the window wrapper: a request that replaces another opens in its own window.
    <DialogWindow key={request.id} onWindowClosed={() => closeThreadWorkspaceDialog(request)}>
      <ThreadWorkspaceDialog request={request} />
    </DialogWindow>
  );
}

function ThreadWorkspaceDialog({ request }: { readonly request: ThreadWorkspaceDialogRequest }) {
  const { thread, mode } = request;
  const gt = useGT();
  const shell = useThreadShell(thread);
  const current = useProject(shell ? scopeProjectRef(thread.environmentId, shell.projectId) : null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const query = foldSearchText(search.trim());
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === thread.environmentId &&
      !project.archivedAt &&
      !project.isScratch &&
      (project.id !== shell?.projectId || shell.worktreePath !== null) &&
      (query === "" ||
        foldSearchText(project.title).includes(query) ||
        foldSearchText(project.workspaceRoot).includes(query)),
  );
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const [selection, setSelection] = useState<ProjectId | "scratch" | null>(
    request.projectId ?? null,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = shell?.worktreePath ?? current?.workspaceRoot;
  const showScratch = query === "" && !current?.isScratch;
  const selectedProject = projects.find((project) => project.id === selection);
  const target =
    mode === "scratch" || (showScratch && selection === "scratch")
      ? ({ type: "scratch" } as const)
      : selectedProject
        ? ({ type: "project", projectId: selectedProject.id } as const)
        : null;
  const searchLabel = gt`Search projects`;
  const close = () => closeThreadWorkspaceDialog(request);
  const submit = async () => {
    if (!target || pending) return;
    setPending(true);
    setError(null);
    const result = await move({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, target },
    });
    setPending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not change the workspace.`,
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Thread workspace updated`,
    });
    close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogPopup
        className="max-h-[min(36rem,80dvh)]"
        initialFocus={(openType) =>
          openType === "touch" ? true : (searchInputRef.current ?? true)
        }
        showCloseButton={!pending}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>
            {mode === "scratch" ? <T>Continue without project</T> : <T>Move thread to project</T>}
          </DialogTitle>
          <DialogDescription>
            {mode === "scratch" ? (
              <T>This thread will continue in an empty folder. Its conversation stays here.</T>
            ) : (
              <T>The conversation stays with the thread. Files stay in their current folder.</T>
            )}
          </DialogDescription>
          {mode === "project" ? (
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden="true" />
              </InputGroupAddon>
              {/* Native search inputs clear on Escape even during IME composition. */}
              <InputGroupInput
                ref={searchInputRef}
                type="text"
                role="searchbox"
                enterKeyHint="search"
                aria-label={searchLabel}
                placeholder={searchLabel}
                value={search}
                onValueChange={setSearch}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.defaultPrevented) return;
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  const composing = event.nativeEvent.isComposing || event.keyCode === 229;
                  if (!composing && !search && !event.repeat) return;
                  event.stopPropagation();
                  if (composing) return;
                  event.preventDefault();
                  setSearch("");
                }}
                disabled={pending}
              />
            </InputGroup>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <form
            id="thread-workspace-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="space-y-4"
          >
            {mode === "project" && source ? (
              <div className="space-y-1">
                <div className="text-label">
                  <T>Current folder</T>
                </div>
                <SharedTooltipTrigger
                  render={<code className="flex min-w-0 text-meta text-muted-foreground" />}
                  label={source}
                  variant="code"
                >
                  <MiddleTruncate value={source} showTitle={false} />
                </SharedTooltipTrigger>
              </div>
            ) : null}
            {mode === "project" && (projects.length > 0 || showScratch) ? (
              <RadioGroup
                aria-label={gt`Destination project`}
                value={target ? selection : ""}
                onValueChange={(value) => setSelection(value as ProjectId | "scratch")}
                disabled={pending}
              >
                {projects.map((project) => (
                  <label
                    key={project.id}
                    className="flex cursor-pointer items-start gap-3 rounded-control surface-well px-3 py-3"
                  >
                    <Radio value={project.id} />
                    <span className="min-w-0">
                      <span className="block text-label">{project.title}</span>
                      <SharedTooltipTrigger
                        render={
                          <span className="flex min-w-0 font-mono text-meta text-muted-foreground" />
                        }
                        label={project.workspaceRoot}
                        variant="code"
                      >
                        <MiddleTruncate value={project.workspaceRoot} showTitle={false} />
                      </SharedTooltipTrigger>
                    </span>
                  </label>
                ))}
                {showScratch ? (
                  <label className="flex cursor-pointer items-start gap-3 rounded-control surface-well px-3 py-3">
                    <Radio value="scratch" />
                    <span className="text-label">
                      <T>No project</T>
                    </span>
                  </label>
                ) : null}
              </RadioGroup>
            ) : null}
            {mode === "project" && projects.length === 0 && !showScratch ? (
              <p role="status" className="text-body text-muted-foreground">
                <T>No matching projects.</T>
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-body text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter className="shrink-0">
          <Button variant="secondary" onClick={close} disabled={pending}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="thread-workspace-form" disabled={pending || target === null}>
            {pending ? <T>Saving…</T> : mode === "scratch" ? <T>Continue</T> : <T>Move thread</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
