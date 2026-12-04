import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import {
  resolveWorktreeRepositorySelection,
  type WorktreeRepositoryChoice,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { trimAsciiWhitespace } from "@t3tools/contracts";
import { FolderGitIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { cloneElement, Fragment, memo, useEffect, useEffectEvent, useState } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../composerDraftStore";
import { useWorktreeRepositoryChoices } from "../hooks/useWorktreeRepositoryChoices";
import { subscribeDocumentReturn } from "../lib/documentActivity";
import {
  rememberWorktreeRepositories,
  setWorktreeBaseBranch,
  useRememberedWorktreeRepositories,
  useWorktreeBaseBranch,
} from "../worktreeRepositoryChoiceStore";
import { cn } from "../lib/utils";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { ComposerControl } from "./chat/ComposerControl";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

/** A checklist this long gets a filter. */
const FILTER_ABOVE_CHOICES = 8;

function matchesFilter(choice: WorktreeRepositoryChoice, filter: string): boolean {
  return (
    choice.name.toLowerCase().includes(filter) ||
    (choice.relativePath ?? choice.repositoryPath).toLowerCase().includes(filter)
  );
}

/**
 * Which tracked repositories a new worktree thread gets a worktree of. The choice lives in the
 * draft thread; until the user makes one, the server's default applies.
 */
export const WorktreeRepositoriesControl = memo(function WorktreeRepositoriesControl(props: {
  project: EnvironmentProject;
  draftTarget: ComposerThreadTarget;
  /** A plain project folder has no branch picker of its own, so the base branch is named here. */
  offersBaseBranch: boolean;
}) {
  const baseBranch = useWorktreeBaseBranch(props.project);
  const composerFloatingLayerProps = useComposerMenuProps();
  const { choices, refresh } = useWorktreeRepositoryChoices(props.project);
  const drafted = useComposerDraftStore(
    (store) => store.getDraftThread(props.draftTarget)?.worktreeRepositories,
  );
  // A new draft starts from the project's last choice.
  const chosen = useRememberedWorktreeRepositories(props.project) ?? undefined;
  const effective = drafted ?? chosen;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const [filter, setFilter] = useState("");
  const gt = useGT();
  const messages = useMessages();
  const noChoice = choices?.length === 0;
  const refreshFolders = useEffectEvent(refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a hidden picker has no menu to open; re-read the folders when it is offered or the user returns, as a repository may have had its first commit since
  useEffect(() => {
    if (!noChoice) return;
    refreshFolders();
    return subscribeDocumentReturn(() => refreshFolders());
  }, [noChoice, props.project.environmentId, props.project.id]);

  if (choices === null || choices.length === 0) return null;

  const selection = resolveWorktreeRepositorySelection({ choices, chosen: effective }, messages);
  const selected = new Set(selection.selected);
  const choose = (paths: ReadonlyArray<string>) => {
    setDraftThreadContext(props.draftTarget, { worktreeRepositories: paths });
    rememberWorktreeRepositories(props.project, paths);
  };
  const normalizedFilter = filter.trim().toLowerCase();
  const visible =
    normalizedFilter === ""
      ? choices
      : choices.filter((choice) => matchesFilter(choice, normalizedFilter));
  const filterable = choices.length > FILTER_ABOVE_CHOICES;
  // Base UI focuses a Menu.List on click open; keep small menus without a filter as they were.
  const Items = filterable ? MenuPrimitive.List : Fragment;

  const trigger = (
    <MenuTrigger
      render={<ComposerControl size="xs" />}
      className={cn(
        "min-w-0 flex-initial justify-start",
        selection.needsChoice && "text-warning-foreground dark:text-warning-foreground",
      )}
      aria-label={gt`Repositories in the new worktree: ${{ selection: selection.label }}`}
      data-composer-context-control
    />
  );
  const triggerContent = (
    <>
      <FolderGitIcon className="size-3 shrink-0" aria-hidden />
      <ComposerContextLabel>{selection.label}</ComposerContextLabel>
    </>
  );

  const menu = (
    <Menu onOpenChange={(open) => (open ? refresh() : setFilter(""))}>
      {props.offersBaseBranch ? (
        <Tooltip>
          <TooltipTrigger render={trigger}>{triggerContent}</TooltipTrigger>
          <TooltipPopup>
            {baseBranch === ""
              ? messages(msg("Each repository starts from its own default branch"))
              : messages(msg`Repositories start from ${{ branch: baseBranch }} where they have it`)}
          </TooltipPopup>
        </Tooltip>
      ) : (
        cloneElement(trigger, undefined, triggerContent)
      )}
      <MenuPopup align="start" side="top" {...composerFloatingLayerProps}>
        {filterable ? (
          <MenuSearchInput
            autoFocus
            render={<MenuPrimitive.Input />}
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
            placeholder={gt`Filter repositories`}
            aria-label={gt`Filter repositories`}
          />
        ) : null}
        <Items>
          <MenuGroup>
            <MenuGroupLabel>
              {selection.needsChoice
                ? gt`Choose the repositories this thread works on`
                : gt`Each gets its own worktree on the thread's branch`}
            </MenuGroupLabel>
            {visible.length === 0 ? (
              <MenuItem disabled>
                <T>No repositories match</T>
              </MenuItem>
            ) : null}
            {visible.map((choice) => (
              <MenuCheckboxItem
                key={choice.repositoryPath}
                checked={selected.has(choice.repositoryPath)}
                closeOnClick={false}
                onCheckedChange={(next) =>
                  choose(
                    choices.flatMap((candidate) =>
                      (
                        candidate.repositoryPath === choice.repositoryPath
                          ? next
                          : selected.has(candidate.repositoryPath)
                      )
                        ? [candidate.repositoryPath]
                        : [],
                    ),
                  )
                }
              >
                <span className="flex min-w-0 items-baseline gap-2">
                  <MenuItemLabel>{choice.name}</MenuItemLabel>
                  {choice.relativePath !== undefined && choice.relativePath !== choice.name ? (
                    <MenuItemDetail>{choice.relativePath}</MenuItemDetail>
                  ) : null}
                </span>
              </MenuCheckboxItem>
            ))}
          </MenuGroup>
          {props.offersBaseBranch ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Start from this branch where a repository has it</T>
                </MenuGroupLabel>
                <MenuSearchInput
                  value={baseBranch}
                  onChange={(event) =>
                    setWorktreeBaseBranch(
                      props.project,
                      trimAsciiWhitespace(event.currentTarget.value),
                    )
                  }
                  placeholder={gt`Each repository's default branch`}
                  aria-label={gt`Base branch`}
                />
              </MenuGroup>
            </>
          ) : null}
          <MenuSeparator />
          <MenuItem
            closeOnClick={false}
            disabled={selected.size === choices.length}
            onClick={() => choose(choices.map((choice) => choice.repositoryPath))}
          >
            <T>Select all</T>
          </MenuItem>
          <MenuItem
            closeOnClick={false}
            disabled={chosen !== undefined && selected.size === 0}
            onClick={() => choose([])}
          >
            <T>Select none</T>
          </MenuItem>
        </Items>
      </MenuPopup>
    </Menu>
  );
  return filterable ? (
    <MenuPrimitive.FilterProvider filter={null}>{menu}</MenuPrimitive.FilterProvider>
  ) : (
    menu
  );
});
