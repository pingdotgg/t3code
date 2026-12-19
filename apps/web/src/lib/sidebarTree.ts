const ROW = "[data-sidebar-row]";

export interface SidebarTreeVirtualizer {
  readonly revealRow: (rowId: string) => boolean;
  readonly revealEdge: (edge: "start" | "end") => string | null;
  readonly revealAdjacent: (rowId: string, direction: 1 | -1) => string | null;
}

/** Ref callback for a sidebar list; installs its keyboard navigation and returns its cleanup. */
export function attachSidebarTree(
  element: HTMLElement | null,
  virtualizer?: SidebarTreeVirtualizer,
) {
  return element ? installSidebarTree(element, virtualizer) : undefined;
}

/**
 * Arrow keys move focus between rows without opening them, as in VS Code's list commands.
 * Rows stay ordinary buttons in the Tab order so screen readers can browse the list.
 */
export function installSidebarTree(root: HTMLElement, virtualizer?: SidebarTreeVirtualizer) {
  let focusedId: string | undefined;
  let focusedParent: string | undefined;
  let focusedIndex = -1;
  let ownsFocus = false;
  let contextMenuRow: HTMLElement | undefined;
  let pendingFocusId: string | undefined;

  const isVisibleRow = (row: HTMLElement) => {
    const hidden = row.closest('[hidden], [inert], [aria-hidden="true"]');
    // A dialog can temporarily make the whole workspace inert. Keep rows navigable
    // for its return while still excluding exiting row clones.
    return (!hidden || !root.contains(hidden)) && !row.matches(":disabled");
  };
  const visibleRows = () =>
    Array.from(root.querySelectorAll<HTMLElement>(ROW)).filter(isVisibleRow);

  const ownerRow = (element: HTMLElement) => {
    const row = element.closest<HTMLElement>(ROW);
    if (row) return row;
    const linked = element.dataset.sidebarActionFor;
    return linked
      ? root.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(linked)}"]`)
      : null;
  };

  const focusRow = (row: HTMLElement) => {
    // Revealing before focusing also materializes content-visibility:auto descendants.
    row.scrollIntoView({ block: "nearest" });
    row.focus({ preventScroll: true });
  };

  const findRowById = (rowId: string) => {
    const candidate = root.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(rowId)}"]`);
    return candidate !== null && isVisibleRow(candidate) ? candidate : null;
  };

  const focusOrPend = (rowId: string | null) => {
    if (rowId === null) return;
    const existing = findRowById(rowId);
    if (existing) {
      pendingFocusId = undefined;
      focusRow(existing);
      return;
    }
    pendingFocusId = rowId;
  };

  // A row that moves shelves remounts and drops focus to the body; follow it.
  const restoreFocus = () => {
    if (pendingFocusId !== undefined) {
      const target = findRowById(pendingFocusId);
      if (target) {
        pendingFocusId = undefined;
        focusRow(target);
        return;
      }
    }
    if (!ownsFocus || focusedId === undefined) return;
    const active = document.activeElement;
    const lost =
      active === document.body ||
      (active instanceof HTMLElement &&
        root.contains(active) &&
        active.matches(ROW) &&
        !isVisibleRow(active));
    if (!lost) return;
    const rows = visibleRows();
    const target =
      rows.find((row) => row.dataset.sidebarRow === focusedId) ??
      rows.find((row) => row.dataset.sidebarRow === focusedParent) ??
      rows[Math.min(Math.max(focusedIndex, 0), rows.length - 1)];
    // A settled row moves to the bottom shelf; scrolling after it fights the route reveal.
    target?.focus({ preventScroll: true });
  };

  // Clicking non-focusable content, including empty list space, drops focus to the body
  // without a focusin event. A click on the focused row fires no focusin either.
  const onPointerDown = (event: PointerEvent) => {
    pendingFocusId = undefined;
    const focusable =
      event.target instanceof Element
        ? event.target.closest(`${ROW}, button, a[href], input, [tabindex]`)
        : null;
    ownsFocus = focusable !== null && root.contains(focusable);
  };
  const onFocus = (event: FocusEvent) => {
    ownsFocus = root.contains(event.target as Node);
    if (!ownsFocus || !(event.target instanceof HTMLElement)) return;
    const row = ownerRow(event.target);
    if (!row) return;
    focusedId = row.dataset.sidebarRow;
    focusedParent = row.dataset.sidebarParent;
    focusedIndex = visibleRows().indexOf(row);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const row = event.target;
    if (
      !event.defaultPrevented &&
      !event.isComposing &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) &&
      row instanceof HTMLElement &&
      row.matches(ROW)
    ) {
      event.preventDefault();
      event.stopPropagation();
      contextMenuRow = row;
      return;
    }
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (!(row instanceof HTMLElement) || !row.matches(ROW)) return;
    const rows = visibleRows();
    const index = rows.indexOf(row);
    if (index < 0) return;
    let target: HTMLElement | undefined;
    let pendingTargetId: string | null = null;
    const currentRowId = row.dataset.sidebarRow;
    switch (event.key) {
      case "ArrowDown": {
        const revealed =
          currentRowId === undefined
            ? null
            : (virtualizer?.revealAdjacent(currentRowId, 1) ?? null);
        if (revealed !== null) pendingTargetId = revealed;
        else target = rows[Math.min(index + 1, rows.length - 1)];
        break;
      }
      case "ArrowUp": {
        const revealed =
          currentRowId === undefined
            ? null
            : (virtualizer?.revealAdjacent(currentRowId, -1) ?? null);
        if (revealed !== null) pendingTargetId = revealed;
        else target = rows[Math.max(index - 1, 0)];
        break;
      }
      case "Home": {
        const revealed = virtualizer?.revealEdge("start") ?? null;
        if (revealed !== null) pendingTargetId = revealed;
        else target = rows[0];
        break;
      }
      case "End": {
        const revealed = virtualizer?.revealEdge("end") ?? null;
        if (revealed !== null) pendingTargetId = revealed;
        else target = rows.at(-1);
        break;
      }
      case "ArrowRight":
        if (row.getAttribute("aria-expanded") === "false") row.click();
        else
          target = rows.find(
            (candidate) => candidate.dataset.sidebarParent === row.dataset.sidebarRow,
          );
        break;
      case "ArrowLeft":
        if (row.getAttribute("aria-expanded") === "true") row.click();
        else {
          const parentId = row.dataset.sidebarParent;
          target = rows.find((candidate) => candidate.dataset.sidebarRow === parentId);
          if (!target && parentId && virtualizer?.revealRow(parentId)) {
            pendingTargetId = parentId;
          }
        }
        break;
      // Row handlers own Enter, Space, F2 rename, and the context menu.
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (pendingTargetId !== null) focusOrPend(pendingTargetId);
    else if (target) {
      pendingFocusId = undefined;
      focusRow(target);
    }
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (!contextMenuRow || (event.key !== "ContextMenu" && event.key !== "F10")) return;
    const row = contextMenuRow;
    contextMenuRow = undefined;
    event.preventDefault();
    event.stopPropagation();
    if (document.activeElement !== row || !row.isConnected) return;
    const rect = row.getBoundingClientRect();
    // Like VS Code's list, suppress keydown and open on release. Reuse the row's
    // selection-aware handler, including its Electron native menu route.
    row.dispatchEvent(
      // A PointerEvent, as Chromium sends, keeps button -1 (a MouseEvent clamps it to 0),
      // which contextMenuSourceOf reads as a keyboard-opened menu.
      new PointerEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: -1,
        clientX: rect.left,
        clientY: rect.bottom,
      }),
    );
  };
  const observer = new MutationObserver(restoreFocus);
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "inert", "aria-hidden"],
  });
  document.addEventListener("focusin", onFocus);
  document.addEventListener("pointerdown", onPointerDown, true);
  root.addEventListener("keydown", onKeyDown, true);
  root.addEventListener("keyup", onKeyUp, true);
  return () => {
    observer.disconnect();
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("pointerdown", onPointerDown, true);
    root.removeEventListener("keydown", onKeyDown, true);
    root.removeEventListener("keyup", onKeyUp, true);
  };
}
