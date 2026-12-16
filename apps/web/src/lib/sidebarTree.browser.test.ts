import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import {
  installSidebarTree,
  type SidebarTreeRevealOptions,
  type SidebarTreeVirtualRow,
} from "./sidebarTree";

function setup() {
  const root = document.createElement("div");
  document.body.append(root);
  let dispose: (() => void) | undefined;
  const row = (id: string, parent?: string) => {
    const element = document.createElement("button");
    element.dataset.sidebarRow = id;
    if (parent) element.dataset.sidebarParent = parent;
    element.textContent = id;
    root.append(element);
    return element;
  };
  return {
    root,
    row,
    install: () => {
      dispose = installSidebarTree(root);
    },
    [Symbol.dispose]() {
      dispose?.();
      root.remove();
    },
  };
}

function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe("sidebar keyboard navigation", () => {
  it("moves focus without activating rows, clamps at the ends, and keeps every row in the Tab order", () => {
    using tree = setup();
    const first = tree.row("first");
    const second = tree.row("second");
    const last = tree.row("last");
    const activate = vi.fn();
    tree.root.addEventListener("click", activate);
    tree.install();
    first.focus();
    press(first, "ArrowDown");
    expect(document.activeElement).toBe(second);
    press(second, "End");
    expect(document.activeElement).toBe(last);
    press(last, "ArrowDown");
    expect(document.activeElement).toBe(last);
    press(last, "Home");
    expect(document.activeElement).toBe(first);
    expect(activate).not.toHaveBeenCalled();
    expect([first.tabIndex, second.tabIndex, last.tabIndex]).toEqual([0, 0, 0]);
  });

  it("expands a group before entering its first child and returns to the parent", () => {
    using tree = setup();
    const group = tree.row("project");
    group.setAttribute("aria-expanded", "false");
    group.addEventListener("click", () => {
      const expanded = group.getAttribute("aria-expanded") === "true";
      group.setAttribute("aria-expanded", String(!expanded));
      if (expanded) tree.root.querySelector('[data-sidebar-row="thread"]')?.remove();
      else tree.row("thread", "project");
    });
    tree.install();
    group.focus();
    press(group, "ArrowRight");
    expect(group.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(group);
    press(group, "ArrowRight");
    const child = document.activeElement as HTMLElement;
    expect(child.dataset.sidebarRow).toBe("thread");
    press(child, "ArrowLeft");
    expect(document.activeElement).toBe(group);
    press(group, "ArrowLeft");
    expect(group.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not pull focus back after a click outside the rows", async () => {
    using tree = setup();
    const first = tree.row("first");
    tree.install();
    const text = document.createElement("p");
    text.textContent = "Chat text";
    document.body.append(text);
    using _text = { [Symbol.dispose]: () => text.remove() };
    const spacer = document.createElement("div");
    spacer.textContent = "Empty list space";
    tree.root.append(spacer);
    for (const target of [text, spacer]) {
      first.focus();
      await userEvent.click(target);
      expect(document.activeElement).toBe(document.body);
      // A status change re-renders the list while the user works elsewhere.
      tree.row(`second-${target.tagName}`);
      // The list's mutation observer callback is queued ahead of this continuation.
      await Promise.resolve();
      expect(document.activeElement).toBe(document.body);
    }
  });

  it("keeps automatic focus recovery scroll-free while explicit navigation and Tab reveal across spacers", async () => {
    const root = document.createElement("ul");
    document.body.append(root);
    const rows: SidebarTreeVirtualRow[] = [{ id: "r0" }, { id: "r1" }, { id: "r2" }, { id: "r3" }];
    const mountItem = (id: string, withAction = false) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.dataset.sidebarRow = id;
      btn.textContent = id;
      li.append(btn);
      let action: HTMLButtonElement | null = null;
      if (withAction) {
        action = document.createElement("button");
        action.dataset.sidebarActionFor = id;
        action.textContent = `${id}-action`;
        li.append(action);
      }
      root.append(li);
      return { li, btn, action };
    };
    const r0 = mountItem("r0");
    const r1 = mountItem("r1", true);
    const spacer = document.createElement("li");
    spacer.dataset.virtualSpacer = "";
    root.append(spacer);
    const r3 = mountItem("r3");

    const revealCalls: Array<{ id: string; options: SidebarTreeRevealOptions | undefined }> = [];
    const dispose = installSidebarTree(root, {
      getRows: () => rows,
      revealRow: (id, onMounted, options) => {
        revealCalls.push({ id, options });
        const existing = root.querySelector<HTMLElement>(`[data-sidebar-row="${id}"]`);
        if (existing) {
          onMounted(existing);
          return;
        }
        const mounted = mountItem(id, id === "r2");
        onMounted(mounted.btn);
      },
    });
    using _cleanup = {
      [Symbol.dispose]() {
        dispose();
        root.remove();
      },
    };

    // Automatic focus recovery on an unmounted row uses preventScroll: true.
    r1.btn.focus();
    r1.li.remove();
    await Promise.resolve();
    expect(revealCalls.at(-1)).toEqual({ id: "r1", options: { preventScroll: true } });

    // Restore r1 before r3 so r2 stays unmounted across the spacer.
    root.querySelector('[data-sidebar-row="r1"]')?.closest("li")?.remove();
    const r1Again = mountItem("r1", true);
    root.insertBefore(r1Again.li, spacer);

    // Tab inside a row stays native (does not preventDefault).
    r1Again.btn.focus();
    expect(press(r1Again.btn, "Tab").defaultPrevented).toBe(false);

    // Tab from the row's last tabbable across the spacer reveals r2 (without preventScroll).
    r1Again.action!.focus();
    const tabAcross = press(r1Again.action!, "Tab");
    expect(tabAcross.defaultPrevented).toBe(true);
    expect(revealCalls.at(-1)).toEqual({ id: "r2", options: undefined });
    expect((document.activeElement as HTMLElement)?.dataset.sidebarRow).toBe("r2");

    // Shift+Tab from pinned r3 across the spacer reveals r2 and lands on its last tabbable control.
    root.querySelector('[data-sidebar-row="r2"]')?.closest("li")?.remove();
    r3.btn.focus();
    const shiftTabAcross = press(r3.btn, "Tab", { shiftKey: true });
    expect(shiftTabAcross.defaultPrevented).toBe(true);
    expect((document.activeElement as HTMLElement)?.dataset.sidebarActionFor).toBe("r2");

    // Leaving the list at either logical end preserves native Tab.
    r0.btn.focus();
    expect(press(r0.btn, "Tab", { shiftKey: true }).defaultPrevented).toBe(false);
    r3.btn.focus();
    expect(press(r3.btn, "Tab").defaultPrevented).toBe(false);
  });
});
