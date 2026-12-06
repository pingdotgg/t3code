import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "./i18n/messages";
import { trackSafePolygon, type SafePolygonSide } from "./lib/safePolygon";

import { MENU_ITEM_ROW_CLASS, MENU_SUB_TRIGGER_ROW_CLASS } from "./components/ui/menu";
import { prepareFocusReturn } from "./components/ui/focus-return";
import { createContextMenuIconSvg, hasContextMenuIcon } from "./contextMenuIcons";

function createLeadingSpacer(): HTMLSpanElement {
  const spacer = document.createElement("span");
  spacer.className = "-mx-0.5 size-[15px] shrink-0";
  spacer.style.cssText =
    "display:inline-block;width:15px;height:15px;margin-inline:-0.125rem;flex-shrink:0;";
  spacer.setAttribute("aria-hidden", "true");
  return spacer;
}

function clampMenuPosition(menu: HTMLDivElement, preferredLeft: number, preferredTop: number) {
  const rect = menu.getBoundingClientRect();
  const left = Math.min(
    Math.max(4, preferredLeft),
    Math.max(4, window.innerWidth - rect.width - 4),
  );
  const top = Math.min(
    Math.max(4, preferredTop),
    Math.max(4, window.innerHeight - rect.height - 4),
  );
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function isNodeWithinMenuStack(target: EventTarget | null, menuStack: readonly HTMLDivElement[]) {
  if (typeof Node !== "undefined" && target instanceof Node) {
    return menuStack.some((menu) => menu.contains(target));
  }
  if (!target || typeof target !== "object") {
    return false;
  }

  let current: unknown = target;
  while (current && typeof current === "object") {
    if (menuStack.includes(current as HTMLDivElement)) {
      return true;
    }
    current = (current as { parent?: unknown }).parent;
  }
  return false;
}

function resolveSubmenuSide(trigger: HTMLElement, submenu: HTMLElement): SafePolygonSide {
  const triggerRect = trigger.getBoundingClientRect();
  const submenuRect = submenu.getBoundingClientRect();
  return submenuRect.left + submenuRect.width / 2 < triggerRect.left + triggerRect.width / 2
    ? "left"
    : "right";
}

interface SubmenuSafePolygon {
  readonly trigger: HTMLButtonElement;
  pendingAction: (() => void) | null;
  stop: () => void;
}

let activeContextMenuDismiss: ((restoreFocus?: boolean) => void) | null = null;

export function isContextMenuOpen(): boolean {
  return activeContextMenuDismiss !== null;
}

export function dismissContextMenu(restoreFocus = true): void {
  activeContextMenuDismiss?.(restoreFocus);
  activeContextMenuDismiss = null;
}

export function showContextMenuFallback<T extends string>(
  items: readonly ContextMenuItem<T>[],
  position?: { x: number; y: number },
  source?: ContextMenuSource,
): Promise<T | null> {
  dismissContextMenu();
  return new Promise<T | null>((resolve) => {
    let focusedElement = document.activeElement;
    while (focusedElement?.shadowRoot?.activeElement) {
      focusedElement = focusedElement.shadowRoot.activeElement;
    }
    const previouslyFocusedElement = focusedElement instanceof HTMLElement ? focusedElement : null;
    const menuStack: HTMLDivElement[] = [];
    const submenuTriggerStack: Array<HTMLButtonElement | undefined> = [];
    const safePolygonByLevel: Array<SubmenuSafePolygon | undefined> = [];
    let isDisposed = false;
    let keyboardInteraction = !position;
    let canDismissFromPointer = false;

    const stopSafePolygonFromLevel = (minLevel: number) => {
      for (let index = minLevel; index < safePolygonByLevel.length; index += 1) {
        const guard = safePolygonByLevel[index];
        if (!guard) continue;
        safePolygonByLevel[index] = undefined;
        guard.stop();
      }
      safePolygonByLevel.length = Math.min(safePolygonByLevel.length, minLevel);
    };

    const dismiss = (restoreFocus = true) => cleanup(null, restoreFocus);

    const cleanup = (result: T | null, restoreFocus = true) => {
      if (isDisposed) {
        return;
      }
      isDisposed = true;
      stopSafePolygonFromLevel(0);
      if (activeContextMenuDismiss === dismiss) {
        activeContextMenuDismiss = null;
      }
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("blur", onWindowBlur);
      const shouldRestoreFocus =
        restoreFocus && isNodeWithinMenuStack(document.activeElement, menuStack);
      for (const menu of menuStack) {
        menu.remove();
      }
      if (shouldRestoreFocus && previouslyFocusedElement?.isConnected) {
        prepareFocusReturn(document);
        const focusOptions = { preventScroll: true, focusVisible: keyboardInteraction };
        previouslyFocusedElement.focus(focusOptions);
      }
      resolve(result);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return;
      const level = menuStack.findIndex((menu) =>
        isNodeWithinMenuStack(document.activeElement, [menu]),
      );
      if (level < 0) return;
      keyboardInteraction = true;
      const menu = menuStack[level]!;
      const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button")].filter(
        (button) => !button.disabled,
      );
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      let target: HTMLButtonElement | undefined;
      switch (event.key) {
        case "ArrowDown":
          target = buttons[(index + 1) % buttons.length];
          break;
        case "ArrowUp":
          target =
            buttons[(index < 0 ? buttons.length - 1 : index - 1 + buttons.length) % buttons.length];
          break;
        case "Home":
          target = buttons[0];
          break;
        case "End":
          target = buttons.at(-1);
          break;
        case "ArrowRight":
          if (buttons[index]?.getAttribute("aria-haspopup") !== "menu") return;
          buttons[index]?.click();
          break;
        case " ":
        case "Enter":
          // Keyboard activation must not depend on the opening pointer gesture's frame.
          canDismissFromPointer = true;
          buttons[index]?.click();
          break;
        case "ArrowLeft":
          if (level === 0) return;
        // Fall through to cancel this submenu only.
        case "Escape": {
          const parent = submenuTriggerStack[level];
          if (parent) {
            parent.focus({ preventScroll: true });
            closeMenusFromLevel(level);
          } else cleanup(null);
          break;
        }
        case "Tab":
          // Tab closes the menu and continues from the element that opened it.
          cleanup(null);
          return;
        default:
          return;
      }
      stopSafePolygonFromLevel(0);
      event.preventDefault();
      event.stopPropagation();
      if (target && target !== submenuTriggerStack[level + 1]) closeMenusFromLevel(level + 1);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    };

    const onFocusIn = (event: FocusEvent) => {
      if (!isNodeWithinMenuStack(event.target, menuStack)) cleanup(null, false);
    };
    const onWindowBlur = () => cleanup(null, false);

    const onPointerDown = (event: PointerEvent) => {
      keyboardInteraction = false;
      if (!canDismissFromPointer || isNodeWithinMenuStack(event.target, menuStack)) {
        return;
      }
      cleanup(null);
    };

    const onContextMenu = (event: MouseEvent) => {
      if (!canDismissFromPointer || isNodeWithinMenuStack(event.target, menuStack)) {
        return;
      }
      event.preventDefault();
      cleanup(null);
    };

    const closeMenusFromLevel = (level: number) => {
      stopSafePolygonFromLevel(Math.max(0, level - 1));
      if (
        level > 0 &&
        menuStack.length > level &&
        isNodeWithinMenuStack(document.activeElement, menuStack.slice(level))
      ) {
        menuStack[level - 1]?.focus({ preventScroll: true });
      }
      while (menuStack.length > level) {
        submenuTriggerStack.pop()?.setAttribute("aria-expanded", "false");
        menuStack.pop()?.remove();
      }
    };

    const openMenu = (
      entries: readonly ContextMenuItem<T>[],
      preferredLeft: number,
      preferredTop: number,
      level: number,
      parentTrigger?: HTMLButtonElement,
    ) => {
      closeMenusFromLevel(level);

      const menu = document.createElement("div");
      menu.className =
        "surface-popover fixed z-[10000] min-w-40 max-w-sm overflow-hidden rounded-card text-popover-foreground outline-none";
      menu.style.cssText =
        "position:fixed;z-index:10000;min-width:10rem;max-width:24rem;overflow:hidden;border-radius:var(--radius-card);color:var(--contrast-popover-foreground);outline:none;pointer-events:auto;";
      // Web context menus keep their design widths even when labels are short.
      // Use action ids so native menu contracts and localized labels stay unchanged.
      const ids = new Set<string>(entries.map((item) => item.id));
      const minWidth =
        ids.has("rename") && ids.has("mark-unread")
          ? 256
          : ids.has("snooze:custom")
            ? 220
            : ids.has("open-in-preview")
              ? 232
              : 180;
      menu.style.minWidth = `${Math.min(minWidth, Math.max(1, window.innerWidth - 8))}px`;
      menu.style.left = `${preferredLeft}px`;
      menu.style.top = `${preferredTop}px`;
      menu.dataset.level = String(level);
      menu.dataset.contextMenu = "true";
      // Theme CSS styles menus through this documented hook, like the component menus.
      menu.dataset.slot = "menu-popup";
      menu.setAttribute("role", "menu");
      menu.setAttribute("aria-label", parentTrigger?.textContent ?? m(msg("Context menu")));
      menu.tabIndex = -1;

      // Size to the content and scroll only past the viewport; clampMenuPosition
      // keeps the same viewport clearance on each edge.
      const inner = document.createElement("div");
      inner.className =
        "max-h-[calc(100vh-0.5rem)] min-w-0 max-w-sm overflow-y-auto overflow-x-hidden p-1";
      inner.style.cssText =
        "max-height:calc(100vh - 0.5rem);min-width:0;max-width:24rem;overflow-x:hidden;overflow-y:auto;padding:0.25rem;--popup-item-radius:calc(var(--radius-card) - 5px);display:flex;flex-direction:column;";

      const hasLeadingVisual = entries.some(
        (entry) =>
          entry.header !== true &&
          (typeof entry.checked === "boolean" ||
            typeof entry.iconImage === "string" ||
            (typeof entry.icon === "string" && hasContextMenuIcon(entry.icon))),
      );

      for (const item of entries) {
        if (item.separatorBefore === true && inner.children.length > 0) {
          const separator = document.createElement("div");
          separator.className = "mx-2 my-1 h-px shrink-0 bg-hairline";
          separator.style.cssText =
            "height:1px;flex-shrink:0;margin:0.25rem 0.5rem;background:var(--hairline);";
          separator.dataset.contextMenuSeparator = "true";
          separator.setAttribute("role", "separator");
          inner.appendChild(separator);
        }

        if (item.header === true) {
          const header = document.createElement("div");
          header.className = "px-2 py-1.5 text-meta text-dim-foreground";
          header.textContent = item.label;
          inner.appendChild(header);
          continue;
        }

        const hasChildren = Array.isArray(item.children) && item.children.length > 0;
        const isLeafDestructive =
          !hasChildren && (item.destructive === true || item.id === ("delete" as T));

        const button = document.createElement("button");
        button.type = "button";
        const isDisabled = item.disabled === true;
        button.disabled = isDisabled;
        button.tabIndex = -1;
        button.setAttribute("role", "menuitem");
        button.setAttribute("aria-disabled", String(isDisabled));
        const rowBase = `${hasChildren ? MENU_SUB_TRIGGER_ROW_CLASS : MENU_ITEM_ROW_CLASS} [&>svg:not(:last-child)]:-mx-0.5 w-full text-left`;
        button.dataset.variant = isLeafDestructive ? "destructive" : "default";
        button.className = rowBase;
        if (isDisabled) button.dataset.disabled = "";
        button.style.cssText =
          "display:flex;width:100%;min-height:1.75rem;align-items:center;gap:0.5rem;border:0;border-radius:var(--popup-item-radius,8px);background:transparent;padding:0.25rem 0.5rem;color:var(--contrast-foreground);font-family:var(--font-sans,system-ui,sans-serif);font-weight:500;line-height:1.25rem;text-align:left;cursor:default;";
        if (isLeafDestructive) {
          button.style.color = "var(--destructive-foreground)";
        }
        if (isDisabled) {
          button.style.color = "var(--contrast-muted-foreground)";
          button.style.opacity = "0.45";
          button.style.pointerEvents = "none";
        }

        if (typeof item.checked === "boolean") {
          button.setAttribute("role", "menuitemradio");
          button.setAttribute("aria-checked", item.checked ? "true" : "false");
          if (item.checked) {
            button.dataset.selected = "";
            button.style.background = "var(--selected-soft-fill)";
          }
          const check = item.checked ? createContextMenuIconSvg("check", "neutral") : null;
          button.appendChild(check ?? createLeadingSpacer());
        } else if (typeof item.iconImage === "string") {
          const image = document.createElement("img");
          image.src = item.iconImage;
          image.alt = "";
          image.className = "size-4.5 shrink-0 sm:size-4";
          button.appendChild(image);
        } else if (typeof item.icon === "string") {
          const icon = createContextMenuIconSvg(
            item.icon,
            isLeafDestructive ? "destructive" : "neutral",
          );
          if (icon) {
            button.appendChild(icon);
          } else if (hasLeadingVisual) {
            button.appendChild(createLeadingSpacer());
          }
        } else if (hasLeadingVisual) {
          button.appendChild(createLeadingSpacer());
        }

        const label = document.createElement("span");
        label.className = "min-w-0 flex-1 truncate";
        label.textContent = item.label;
        button.appendChild(label);

        if (item.detail) {
          // The comma gives screen readers a pause between label and detail.
          button.setAttribute("aria-label", `${item.label}, ${item.detail}`);
          const detail = document.createElement("span");
          detail.className = "ms-auto shrink-0 ps-4 text-muted-foreground text-xs";
          detail.style.cssText =
            "margin-inline-start:auto;flex-shrink:0;padding-inline-start:1rem;color:var(--contrast-muted-foreground);font-size:0.75rem;";
          detail.textContent = item.detail;
          button.appendChild(detail);
        }
        if (item.shortcut && !hasChildren) {
          const shortcut = document.createElement("span");
          shortcut.className = "ms-auto shrink-0 font-sans text-meta text-dim-foreground";
          shortcut.textContent = item.shortcut;
          button.appendChild(shortcut);
        }

        if (hasChildren) {
          button.setAttribute("aria-haspopup", "menu");
          button.setAttribute("aria-expanded", "false");
          const chevron = createContextMenuIconSvg("chevron-right", "neutral");
          if (chevron) {
            chevron.setAttribute("class", "ms-auto size-3.5 shrink-0 text-muted-foreground");
            chevron.setAttribute("aria-hidden", "true");
            chevron.dataset.contextMenuChevron = "true";
            button.appendChild(chevron);
          }
        }

        if (!isDisabled) {
          let isHovered = false;
          let isFocused = false;
          const updateHighlight = () => {
            const isHighlighted = isHovered || isFocused;
            if (isHighlighted) button.dataset.highlighted = "";
            else delete button.dataset.highlighted;
            button.style.background =
              isHighlighted || item.checked ? "var(--selected-soft-fill)" : "transparent";
            button.style.color = isHighlighted
              ? isLeafDestructive
                ? "var(--destructive-foreground)"
                : "var(--contrast-accent-foreground)"
              : isLeafDestructive
                ? "var(--destructive-foreground)"
                : "var(--contrast-foreground)";
          };
          const openSubmenu = (focusFirstItem = false) => {
            if (submenuTriggerStack[level + 1] !== button || !menuStack[level + 1]) {
              const rect = button.getBoundingClientRect();
              const nextLeft = rect.right + 4;
              const nextTop = rect.top;
              openMenu(item.children!, nextLeft, nextTop, level + 1, button);
              button.setAttribute("aria-expanded", "true");
            }

            const childMenu = menuStack[level + 1];
            if (!childMenu) {
              return;
            }
            if (focusFirstItem) {
              [...childMenu.querySelectorAll<HTMLButtonElement>("button")]
                .find((childButton) => !childButton.disabled)
                ?.focus();
            }
          };
          const activateHover = () => {
            button.focus({ preventScroll: true });
            isHovered = true;
            updateHighlight();
            if (hasChildren) {
              openSubmenu();
            } else {
              closeMenusFromLevel(level + 1);
            }
          };
          button.addEventListener("mouseenter", () => {
            keyboardInteraction = false;
            const guard = safePolygonByLevel[level];
            if (guard) {
              if (guard.trigger === button) {
                stopSafePolygonFromLevel(level);
                button.focus({ preventScroll: true });
                isHovered = true;
                updateHighlight();
              } else {
                guard.pendingAction = activateHover;
              }
              return;
            }
            activateHover();
          });
          button.addEventListener("mouseleave", (event) => {
            isHovered = false;
            updateHighlight();
            const activeGuard = safePolygonByLevel[level];
            if (activeGuard) {
              if (activeGuard.pendingAction === activateHover) {
                activeGuard.pendingAction = isNodeWithinMenuStack(event.relatedTarget, [menu])
                  ? () => closeMenusFromLevel(level + 1)
                  : null;
              }
              return;
            }
            if (hasChildren && submenuTriggerStack[level + 1] === button) {
              const submenu = menuStack[level + 1];
              if (!submenu || isNodeWithinMenuStack(event.relatedTarget, [submenu])) {
                return;
              }
              const guard: SubmenuSafePolygon = {
                trigger: button,
                pendingAction: isNodeWithinMenuStack(event.relatedTarget, [menu])
                  ? () => closeMenusFromLevel(level + 1)
                  : null,
                stop: () => {},
              };
              safePolygonByLevel[level] = guard;
              const tracker = trackSafePolygon({
                reference: button,
                floating: submenu,
                side: resolveSubmenuSide(button, submenu),
                origin: { x: event.clientX, y: event.clientY },
                leaveEvent: {
                  type: event.type,
                  clientX: event.clientX,
                  clientY: event.clientY,
                  target: event.target,
                  relatedTarget: event.relatedTarget,
                },
                hasOpenChild: () => menuStack.length > level + 2,
                onLand() {
                  if (safePolygonByLevel[level] === guard) {
                    safePolygonByLevel[level] = undefined;
                  }
                },
                onClose() {
                  if (safePolygonByLevel[level] !== guard) return;
                  safePolygonByLevel[level] = undefined;
                  const nextAction = guard.pendingAction;
                  if (nextAction) {
                    nextAction();
                  } else {
                    closeMenusFromLevel(level + 1);
                  }
                },
              });
              if (tracker.active) {
                guard.stop = tracker.stop;
              } else if (safePolygonByLevel[level] === guard) {
                safePolygonByLevel[level] = undefined;
              }
            }
          });
          button.addEventListener("focus", () => {
            isFocused = true;
            updateHighlight();
          });
          button.addEventListener("blur", () => {
            isFocused = false;
            updateHighlight();
          });

          if (hasChildren) {
            button.addEventListener("click", (event) => {
              event.preventDefault();
              stopSafePolygonFromLevel(level);
              openSubmenu(true);
            });
          } else {
            button.addEventListener("click", () => {
              stopSafePolygonFromLevel(level);
              if (canDismissFromPointer) cleanup(item.id);
            });
          }
        }

        inner.appendChild(button);
      }

      menu.appendChild(inner);

      menu.addEventListener("mouseenter", () => {
        if (level > 0) {
          stopSafePolygonFromLevel(level - 1);
        }
        const guard = safePolygonByLevel[level];
        if (guard) {
          guard.pendingAction = () => closeMenusFromLevel(level + 1);
          return;
        }
        closeMenusFromLevel(level + 1);
      });
      // Like a native menu, take thumb Back/Forward presses instead of letting Chromium
      // run the app router's history underneath.
      const swallowThumbButton = (event: MouseEvent) => {
        if (event.button === 3 || event.button === 4) event.preventDefault();
      };
      menu.addEventListener("mousedown", swallowThumbButton);
      menu.addEventListener("mouseup", swallowThumbButton);

      document.body.appendChild(menu);
      menuStack[level] = menu;
      submenuTriggerStack[level] = parentTrigger;

      requestAnimationFrame(() => {
        if (!parentTrigger) {
          clampMenuPosition(menu, preferredLeft, preferredTop);
          return;
        }
        // A fixed menu near the right edge shrinks to the space left; measure its real width.
        menu.style.width = "max-content";
        menu.style.maxWidth = "min(24rem, calc(100vw - 0.5rem))";
        const { width } = menu.getBoundingClientRect();
        const roomLeft = parentTrigger.getBoundingClientRect().left - 4;
        const roomRight = window.innerWidth - preferredLeft;
        const flipLeft = width > roomRight && roomLeft > roomRight;
        clampMenuPosition(menu, flipLeft ? roomLeft - width : preferredLeft, preferredTop);
      });
    };

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("contextmenu", onContextMenu, true);
    openMenu(items, position?.x ?? 0, position?.y ?? 0, 0);
    activeContextMenuDismiss = dismiss;
    // A keyboard-opened menu starts on its first action, a pointer-opened one on the menu itself.
    // Without a source, guess from :focus-visible, which screen reader browse mode does not set.
    // Text fields always match :focus-visible, so they say nothing about how the menu opened.
    const openedFromKeyboard =
      source === "keyboard" ||
      (previouslyFocusedElement?.matches(":focus-visible") &&
        !previouslyFocusedElement.matches('input, textarea, select, [contenteditable="true"]'));
    const firstAction = openedFromKeyboard
      ? menuStack[0]?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      : null;
    (firstAction ?? menuStack[0])?.focus({ preventScroll: true });
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("blur", onWindowBlur);

    requestAnimationFrame(() => {
      canDismissFromPointer = true;
    });
  });
}
