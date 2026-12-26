import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Html from "effect/ui/html/Html";

import type { SidebarDerived } from "./sidebarDerive.ts";
import { isWorking, type SidebarThread } from "./sidebarLogic.ts";
import { SidebarMessage, type SidebarModel, type UnsentDraft } from "./sidebarSchema.ts";

// apps/web's sidebarTree: the arrow keys move focus between rows without opening them, as in
// VS Code's lists. Rows stay ordinary buttons in the Tab order.

/** A thread row's surface, by `threadKey`. */
export const ThreadRowRef = Html.ref("SidebarThreadRow", "div");
/** Every other row (headers, folders, "Show more"), by its row id. */
export const TreeButtonRef = Html.ref("SidebarTreeButton", "button");
/** The thread search field. */
export const SearchInputRef = Html.ref("SidebarSearchInput", "input");
export const ProjectScopeTriggerRef = Html.ref("SidebarProjectScopeTrigger", "button");

export type TreeToggle =
  | { readonly kind: "folder"; readonly project: ScopedProjectRef }
  | { readonly kind: "shelf"; readonly shelf: "working" | "snoozed" | "settled" };

export interface TreeRow {
  /** The row's `data-sidebar-row`. */
  readonly id: string;
  readonly parent?: string;
  readonly element: "thread" | "button";
  /** Open or closed, for a header that opens with the arrow keys. */
  readonly expanded?: boolean;
  readonly toggle?: TreeToggle;
}

export const draftRowId = (key: string) => `draft:${key}`;
export const folderRowId = (project: ScopedProjectRef) => `folder:${projectKey(project)}`;

/**
 * New-thread drafts the list shows above the threads: those in the project filter, on a machine
 * the environment filter shows.
 */
export const listedDrafts = (
  model: Pick<SidebarModel, "drafts" | "projectScope">,
  projectKeyOf: (draft: UnsentDraft) => string | undefined,
  excludedEnvironments: ReadonlyArray<string> = [],
) =>
  model.drafts.filter((draft) => {
    const ofProject = projectKeyOf(draft);
    return (
      (draft.key.startsWith("new:") || draft.key.startsWith("draft:")) &&
      (model.projectScope.length === 0 ||
        model.projectScope.some((ref) => projectKey(ref) === ofProject)) &&
      (ofProject === undefined ||
        !excludedEnvironments.some((id) => ofProject.startsWith(`${id}\u0000`)))
    );
  });

/** The rows the list draws, in its order; the view and this must agree. */
export function sidebarTreeRows(input: {
  readonly derived: SidebarDerived;
  readonly model: SidebarModel;
  readonly drafts: ReadonlyArray<UnsentDraft>;
  readonly expanded: {
    readonly settledExpanded: boolean;
    readonly snoozedExpanded: boolean;
    readonly workingExpanded: boolean;
  };
}): ReadonlyArray<TreeRow> {
  const { derived, expanded } = input;
  const thread = (ref: { readonly ref: ScopedThreadRef }, parent?: string) =>
    ({
      id: threadKey(ref.ref),
      element: "thread",
      ...(parent === undefined ? {} : { parent }),
    }) satisfies TreeRow;
  if (derived.searching) {
    return [
      ...derived.searchResults.map((row) => thread(row)),
      ...derived.messageResults.map((result) => thread(result.thread)),
    ];
  }
  const { partition } = derived;
  const shelf = (
    name: "working" | "snoozed" | "settled",
    open: boolean,
    shown: boolean,
    threads: ReadonlyArray<{ readonly ref: ScopedThreadRef }>,
  ): ReadonlyArray<TreeRow> => {
    if (!shown) return [];
    const id = `shelf:${name}`;
    return [
      {
        id,
        element: "button",
        expanded: open,
        toggle: { kind: "shelf", shelf: name },
      },
      ...threads.map((row) => thread(row, id)),
    ];
  };
  return [
    // Draft cards are rows like threads' (a nested Discard button rules out a <button>).
    ...input.drafts.map((draft): TreeRow => ({ id: draftRowId(draft.key), element: "thread" })),
    ...partition.pinned.map((row) => thread(row)),
    ...(derived.folders === null
      ? partition.active.map((row) => thread(row))
      : derived.folders.flatMap((folder): ReadonlyArray<TreeRow> => {
          const id = folderRowId(folder.project.ref);
          const more = (!folder.collapsed && folder.hidden.length > 0) || folder.canShowLess;
          return [
            {
              id,
              element: "button",
              expanded: !folder.collapsed,
              toggle: { kind: "folder", project: folder.project.ref },
            },
            ...folder.shown.map((row) => thread(row, id)),
            ...(more ? [{ id: `${id}:more`, parent: id, element: "button" as const }] : []),
          ];
        })),
    ...shelf(
      "working",
      expanded.workingExpanded,
      partition.working.length > 0,
      derived.shownWorking,
    ),
    ...shelf(
      "snoozed",
      expanded.snoozedExpanded,
      partition.snoozed.length > 0,
      derived.shownSnoozed,
    ),
    ...shelf("settled", expanded.settledExpanded, derived.settledCount > 0, derived.shownSettled),
    ...(expanded.settledExpanded && (derived.hiddenSettledCount > 0 || derived.olderFailed)
      ? [{ id: "settled:more", parent: "shelf:settled", element: "button" as const }]
      : []),
  ];
}

/**
 * What decides the shelf a thread shows on. A row that moves shelves draws anew and drops the
 * focus, so a change here is when focus follows it, as apps/web's sidebar tree `restoreFocus`.
 */
export const shelfKeyOf = (thread: SidebarThread | undefined): string =>
  thread === undefined
    ? "gone"
    : [
        thread.pinned === true,
        thread.settled === true,
        thread.snoozedUntil ?? "",
        isWorking(thread),
      ].join("|");

/**
 * Where focus goes when the focused row moved or went: the row itself, else the row it sat under,
 * else whichever row now has its place.
 */
export function focusTarget(
  rows: ReadonlyArray<TreeRow>,
  focused: { readonly id: string; readonly parent: string | null; readonly index: number },
): TreeRow | undefined {
  return (
    rows.find((row) => row.id === focused.id) ??
    rows.find((row) => row.id === focused.parent) ??
    rows[Math.min(Math.max(focused.index, 0), rows.length - 1)]
  );
}

export type TreeMove =
  | { readonly _tag: "Focus"; readonly row: TreeRow }
  | { readonly _tag: "Toggle"; readonly toggle: TreeToggle };

/** Where a navigation key on row `id` goes, or null when it goes nowhere. */
export function treeMove(rows: ReadonlyArray<TreeRow>, id: string, key: string): TreeMove | null {
  const index = rows.findIndex((row) => row.id === id);
  const row = rows[index];
  if (row === undefined) return null;
  const focus = (target: TreeRow | undefined): TreeMove | null =>
    target === undefined || target === row ? null : { _tag: "Focus", row: target };
  switch (key) {
    case "ArrowDown":
      return focus(rows[Math.min(index + 1, rows.length - 1)]);
    case "ArrowUp":
      return focus(rows[Math.max(index - 1, 0)]);
    case "Home":
      return focus(rows[0]);
    case "End":
      return focus(rows.at(-1));
    case "ArrowRight":
      return row.expanded === false && row.toggle !== undefined
        ? { _tag: "Toggle", toggle: row.toggle }
        : focus(rows.find((candidate) => candidate.parent === row.id));
    case "ArrowLeft":
      return row.expanded === true && row.toggle !== undefined
        ? { _tag: "Toggle", toggle: row.toggle }
        : focus(rows.find((candidate) => candidate.id === row.parent));
    default:
      return null;
  }
}

/** A row's keydown handler for the tree's keys. */
export const treeKeyOf = (row: string) => (press: Parameters<typeof isTreeKey>[0]) =>
  isTreeKey(press) ? SidebarMessage.PressedTreeKey({ row, key: press.key }) : undefined;

/** The keys the tree takes from a focused row: no modifiers, as apps/web. */
export const isTreeKey = (press: {
  readonly key: string;
  readonly shift: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly meta: boolean;
  readonly composing: boolean;
  readonly editable: boolean;
}) =>
  !press.composing &&
  !press.editable &&
  !press.shift &&
  !press.ctrl &&
  !press.alt &&
  !press.meta &&
  (press.key === "ArrowDown" ||
    press.key === "ArrowUp" ||
    press.key === "Home" ||
    press.key === "End" ||
    press.key === "ArrowLeft" ||
    press.key === "ArrowRight");
