import { textDirection } from "@t3tools/shared/textDirection";
import type { WorktreeRepositorySelection } from "@t3tools/client-runtime/state/thread-repositories";
import type * as Html from "effect/ui/html/Html";
import { FolderGit2, Search } from "lucide";
import { msg, type M } from "gt-i18n";
import { foldSearchText } from "@t3tools/shared/path";

import type { WorktreeRepositoryChoice } from "../../queries/LiveWorktreeRepositories.ts";
import { LucideIcon, PlainButton, Popover } from "../../ui/index.ts";
import type { LucideIconNode } from "../../ui/Lucide.ts";

// apps/web's menu look (ui/menu.tsx), as web-effect's ui/Menu draws it. The picker stays a
// popover: its base-branch field is a second text input, which a menu's typeahead would take.
const ITEM =
  "flex min-h-8 w-full cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-start text-base text-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-64 sm:min-h-7 sm:text-sm";
const CHECK_ITEM =
  "grid min-h-8 w-full cursor-pointer select-none grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 rounded-sm py-1 ps-2 pe-4 text-start text-base text-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground sm:min-h-7 sm:text-sm";
const GROUP_LABEL = "px-2 py-1.5 text-xs font-medium text-muted-foreground";
const SEPARATOR = "mx-2 my-1 h-px bg-border forced-colors:bg-[GrayText]";
// apps/web's menu check: its own path, not lucide's `check`.
const MENU_CHECK: LucideIconNode = [["path", { d: "M5.252 12.7 10.2 18.63 18.748 5.37" }]];

function menuAction<Msg>(
  h: Html.H<Msg>,
  options: { readonly label: string; readonly disabled: boolean; readonly onPress: Msg },
) {
  return PlainButton(h, { onPress: options.onPress, props: { disabled: options.disabled } })
    .attr("role", "menuitem")
    .class(ITEM)
    .children(options.label);
}

/** apps/web MenuSearchInput: an underlined field with a magnifier. */
function menuSearchInput<Msg>(
  h: Html.H<Msg>,
  options: {
    readonly value: string;
    readonly onUpdate: (value: string) => Msg;
    readonly label: string;
    readonly placeholder: string;
    readonly autoFocus: boolean;
    /** A branch name reads left to right; a filter follows what is typed. */
    readonly dir?: "ltr" | undefined;
  },
) {
  return h.label.class("block min-w-0 shrink-0 cursor-text px-2 pt-1.5 pb-1").children(
    h.div
      .class(
        "relative -translate-y-px border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring",
      )
      .children(
        LucideIcon(h, Search, { size: 16 }).attr(
          "class",
          "pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground/55",
        ),
        h.input
          .attr("type", "text")
          .attr("aria-label", options.label)
          .attr("placeholder", options.placeholder)
          .attr("autocomplete", "off")
          .attr("spellcheck", "false")
          .attr("autofocus", options.autoFocus ? "" : undefined)
          .attr("dir", options.dir ?? textDirection(options.value) ?? "auto")
          .class(
            "h-7.5 w-full min-w-0 bg-transparent pl-5 font-sans text-sm leading-7.5 text-foreground outline-none placeholder:text-placeholder sm:h-6.5 sm:leading-6.5",
          )
          .value(options.value)
          .on("input", ({ value }) => options.onUpdate(value)),
      ),
  );
}

/** A checklist this long gets a filter. */
const FILTER_ABOVE_CHOICES = 8;

/** The choices the filter finds by name or path, accents and case aside, as apps/web. */
export const filteredRepositories = (
  choices: ReadonlyArray<WorktreeRepositoryChoice>,
  filter: string,
) => {
  const folded = foldSearchText(filter.trim());
  return folded === ""
    ? choices
    : choices.filter(
        (choice) =>
          foldSearchText(choice.name).includes(folded) ||
          foldSearchText(choice.relativePath ?? choice.repositoryPath).includes(folded),
      );
};

/** The selection with `path` turned on or off, in the choices' order. */
export const toggledRepositories = (
  choices: ReadonlyArray<WorktreeRepositoryChoice>,
  selected: ReadonlyArray<string>,
  path: string,
  checked: boolean,
): ReadonlyArray<string> =>
  choices.flatMap((choice) =>
    (choice.repositoryPath === path ? checked : selected.includes(choice.repositoryPath))
      ? [choice.repositoryPath]
      : [],
  );

/**
 * apps/web's WorktreeRepositoriesControl: which tracked repositories a new worktree thread gets a
 * worktree of. The caller owns the choice, the filter and whether the popover is open.
 */
export const WorktreeRepositoriesControl = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly m: M;
    readonly triggerClass: string;
    readonly open: boolean;
    readonly choices: ReadonlyArray<WorktreeRepositoryChoice>;
    readonly selection: WorktreeRepositorySelection;
    /** Whether the user has chosen; "Select none" stays offered until they have. */
    readonly chosen: boolean;
    readonly filter: string;
    /** A plain project folder has no branch picker of its own, so the base branch is named here. */
    readonly baseBranch: string | null;
    readonly onOpen: Msg;
    readonly onClose: Msg;
    readonly onFilter: (filter: string) => Msg;
    readonly onChoose: (paths: ReadonlyArray<string>) => Msg;
    readonly onBaseBranch: (branch: string) => Msg;
  },
) => {
  const { m, choices, selection } = options;
  const selected = selection.selected;
  const visible = filteredRepositories(choices, options.filter);
  return Popover.Root(h, {
    key: "worktree-repositories",
    props: { open: options.open, side: "top", align: "start" },
    onEmit: Popover.events(h, { onOpen: () => options.onOpen, onClose: () => options.onClose }),
    view: (popover) =>
      h.span.class("inline-flex min-w-0").children(
        popover
          .trigger({ element: h.button.attr("type", "button") })
          .attr(
            "aria-label",
            m(msg`Repositories in the new worktree: ${{ selection: selection.label }}`),
          )
          .class(options.triggerClass, selection.needsChoice ? "text-warning-foreground" : "")
          .children(
            LucideIcon(h, FolderGit2, { size: 12 }),
            h.span.class("max-w-[240px] truncate").children(selection.label),
          ),
        Popover.Content(h, popover, {
          padding: "none",
          popupClass:
            "flex max-h-[min(var(--available-height),26rem)] w-max min-w-[min(10rem,calc(100vw-2rem))] max-w-[min(28rem,var(--available-width))] flex-col p-1",
          children: [
            choices.length > FILTER_ABOVE_CHOICES &&
              menuSearchInput(h, {
                value: options.filter,
                onUpdate: options.onFilter,
                label: m(msg("Filter repositories")),
                placeholder: m(msg("Filter repositories")),
                autoFocus: true,
              }),
            h.div.class("min-h-0 overflow-y-auto").children(
              h.div.attr("role", "group").children(
                h.div
                  .class(GROUP_LABEL)
                  .children(
                    selection.needsChoice
                      ? m(msg("Choose the repositories this thread works on"))
                      : m(msg("Each gets its own worktree on the thread's branch")),
                  ),
                visible.length === 0 &&
                  h.div
                    .attr("aria-disabled", "true")
                    .class(ITEM, "pointer-events-none opacity-64")
                    .children(m(msg("No repositories match"))),
                visible.map((choice) => {
                  const checked = selected.includes(choice.repositoryPath);
                  return PlainButton(h, {
                    onPress: options.onChoose(
                      toggledRepositories(choices, selected, choice.repositoryPath, !checked),
                    ),
                  })
                    .key(choice.repositoryPath)
                    .attr("role", "menuitemcheckbox")
                    .attr("aria-checked", checked ? "true" : "false")
                    .class(CHECK_ITEM)
                    .children(
                      h.span
                        .class("col-start-1 flex", checked ? "" : "invisible")
                        .children(
                          LucideIcon(h, MENU_CHECK, { size: 16 }).attr(
                            "class",
                            "pointer-events-none size-4.5 shrink-0 sm:size-4",
                          ),
                        ),
                      h.span
                        .class("col-start-2 flex min-w-0 items-baseline gap-2")
                        .children(
                          h.span
                            .class("truncate")
                            .attr("dir", textDirection(choice.name))
                            .children(choice.name),
                          choice.relativePath !== undefined &&
                            choice.relativePath !== choice.name &&
                            h.span
                              .class("truncate text-xs text-muted-foreground")
                              .children(choice.relativePath),
                        ),
                    );
                }),
              ),
              options.baseBranch !== null && [
                h.div.key("base-separator").class(SEPARATOR),
                h.div
                  .key("base")
                  .attr("role", "group")
                  .children(
                    h.div
                      .class(GROUP_LABEL)
                      .children(m(msg("Start from this branch where a repository has it"))),
                    menuSearchInput(h, {
                      value: options.baseBranch,
                      onUpdate: options.onBaseBranch,
                      label: m(msg("Base branch")),
                      placeholder: m(msg("Each repository's default branch")),
                      autoFocus: false,
                      dir: "ltr",
                    }),
                  ),
              ],
              h.div.class(SEPARATOR),
              menuAction(h, {
                label: m(msg("Select all")),
                disabled: selected.length === choices.length,
                onPress: options.onChoose(choices.map((choice) => choice.repositoryPath)),
              }),
              menuAction(h, {
                label: m(msg("Select none")),
                disabled: options.chosen && selected.length === 0,
                onPress: options.onChoose([]),
              }),
            ),
          ],
        }),
      ),
  });
};
