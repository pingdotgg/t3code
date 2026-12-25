import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import appCss from "~/index.css?inline";
import { fakeTimers } from "../../test/render";
import { createWorkspaceFocusController } from "./workspaceFocus";

function setup() {
  const root = document.createElement("div");
  document.body.append(root);
  const controller = createWorkspaceFocusController(document);
  const area = (name: string, order: number, parent: HTMLElement = root) => {
    const element = document.createElement("section");
    element.dataset.workspaceArea = name;
    element.dataset.workspaceOrder = String(order);
    element.tabIndex = -1;
    const button = document.createElement("button");
    button.textContent = name;
    element.append(button);
    parent.append(element);
    return { element, button };
  };
  const append = (html: string) => {
    root.insertAdjacentHTML("beforeend", html);
    return root.lastElementChild as HTMLElement;
  };
  return {
    area,
    append,
    controller,
    [Symbol.dispose]() {
      controller.dispose();
      root.remove();
    },
  };
}

/** Mirrors MessagesTimeline's scroller, which takes focus so the keyboard scrolls it. */
function conversationScroller(height: number) {
  const timeline = document.createElement("div");
  timeline.style.cssText = `height: ${height}px; overflow-y: auto`;
  timeline.tabIndex = -1;
  timeline.dataset.workspaceFocusDefault = "";
  return timeline;
}

/** After a garbage collection, a pop-out's event recreates the root as its own window's class. */
function moveToPopoutRealm(root: ShadowRoot) {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const view = frame.contentWindow as Window & typeof globalThis;
  Object.setPrototypeOf(root, view.ShadowRoot.prototype);
  return { [Symbol.dispose]: () => frame.remove() };
}

/** Markup parsed from HTML in a pop-out is made by the pop-out's window. */
function moveElementToPopoutRealm(element: HTMLPreElement) {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const view = frame.contentWindow as Window & typeof globalThis;
  Object.setPrototypeOf(element, view.HTMLPreElement.prototype);
  return { [Symbol.dispose]: () => frame.remove() };
}

describe("workspace area focus", () => {
  it("cycles in workspace order in both directions, independent of DOM order", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const sidebar = fixture.area("sidebar", 0);
    const conversation = fixture.area("conversation", 1);
    const composer = fixture.area("composer", 2);
    sidebar.button.focus();
    fixture.controller.move(1);
    // Without a timeline (an empty thread), the region takes focus rather than its first button.
    expect(document.activeElement).toBe(conversation.element);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(panel.button);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(sidebar.button);
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(panel.button);
  });

  it("moves back out of a side chat whose areas reuse the main chat's names", () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 4);
    const sideComposer = fixture.area("composer", 2, panel.element);
    composer.button.focus();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(sideComposer.button);
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(composer.button);
  });

  it("returns to an editor whose shadow root belongs to a pop-out's window", () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 3);
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    editor.textContent = "const a = 1;";
    const host = document.createElement("div");
    panel.element.append(host);
    const root = host.attachShadow({ mode: "open" });
    root.append(editor);
    using _popout = moveToPopoutRealm(root);

    editor.focus();
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(composer.button);
    fixture.controller.move(1);
    expect(host.shadowRoot!.activeElement).toBe(editor);
  });

  it("returns to a code block parsed from HTML in a pop-out", () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const conversation = fixture.area("conversation", 1);
    const timeline = conversationScroller(100);
    timeline.innerHTML = '<pre tabindex="0">const a = 1;</pre>';
    conversation.element.append(timeline);
    const code = timeline.querySelector("pre")!;
    using _popout = moveElementToPopoutRealm(code);

    code.focus();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(code);
  });

  it("recovers focus when a focused code block parsed in a pop-out is removed", async () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const conversation = fixture.area("conversation", 1);
    conversation.element.insertAdjacentHTML("beforeend", '<pre tabindex="0">const a = 1;</pre>');
    const code = conversation.element.querySelector("pre")!;
    using _popout = moveElementToPopoutRealm(code);

    code.focus();
    code.remove();
    await vi.waitFor(() => expect(document.activeElement).toBe(composer.button));
  });

  it("skips hidden, inert, and maximized-away areas", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const conversation = fixture.area("conversation", 1);
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 3);
    const terminal = fixture.area("terminal", 4);
    conversation.element.dataset.chatColumnMaximizedAway = "true";
    composer.element.hidden = true;
    panel.element.dataset.workspaceUnavailable = "true";
    terminal.element.inert = true;
    sidebar.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(sidebar.button);
  });

  it("restores the last focused control and falls back when it is removed", () => {
    using fixture = setup();
    fixture.area("sidebar", 0);
    const composer = fixture.area("composer", 2);
    const remembered = document.createElement("button");
    remembered.textContent = "remembered";
    composer.element.append(remembered);
    remembered.focus();
    fixture.controller.move(-1);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(remembered);
    fixture.controller.move(-1);
    remembered.remove();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
  });

  it("keeps focus inside a dialog or an open popup", () => {
    using fixture = setup();
    fixture.area("sidebar", 0);
    fixture.area("panel", 3);
    const dialog = fixture.append('<div role="dialog" tabindex="-1">Confirm</div>');
    dialog.focus();
    expect(fixture.controller.move(1)).toBe(false);
    expect(document.activeElement).toBe(dialog);
    dialog.remove();

    const popup = fixture.append(
      '<div role="listbox" data-slot="select-popup"><button role="option">Choice</button></div>',
    );
    const choice = popup.querySelector("button")!;
    choice.focus();
    expect(fixture.controller.move(1)).toBe(false);
    expect(document.activeElement).toBe(choice);
  });

  it("keeps moving while a non-modal notification is visible", () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 4);
    fixture.append(
      '<div data-slot="toast-viewport"><div role="dialog" aria-modal="false" tabindex="0">Update available</div></div>',
    );
    composer.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(panel.button);
  });

  it("moves only between the areas of an open Settings modal", () => {
    using fixture = setup();
    fixture.area("sidebar", 0);
    fixture.area("composer", 2);
    const modal = fixture.append('<div role="dialog" data-app-modal=""></div>');
    const nav = fixture.area("settings-nav", 0, modal);
    const content = fixture.area("settings", 1, modal);
    nav.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(content.button);
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(nav.button);
  });

  it("enters the Settings sections on the open section", () => {
    using fixture = setup();
    const nav = fixture.area("settings-nav", 0);
    const content = fixture.area("settings", 1);
    nav.element.insertAdjacentHTML(
      "beforeend",
      '<button data-settings-section="/settings/general">General</button><button data-settings-section="/settings/chat" aria-current="page">Chat</button>',
    );
    content.button.focus();
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(nav.element.querySelector('[aria-current="page"]'));
  });

  it("keeps moving while a shortcut recorder is on the page but not focused", () => {
    using fixture = setup();
    const nav = fixture.area("settings-nav", 0);
    const content = fixture.area("settings", 1);
    fixture.append('<button data-keybinding-capture="">Record shortcut</button>');
    nav.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(content.button);
  });

  it("brings a restored control back into view inside its own list", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const list = document.createElement("div");
    list.style.cssText = "height: 50px; overflow-y: auto";
    const spacer = document.createElement("div");
    spacer.style.height = "400px";
    const row = document.createElement("button");
    row.textContent = "Last thread";
    list.append(spacer, row);
    sidebar.element.append(list);
    const composer = fixture.area("composer", 2);
    row.focus();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
    list.scrollTop = 0;
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(row);
    expect(list.scrollTop).toBeGreaterThan(0);
  });

  it("reveals a restored control through nested scrolling lists", () => {
    using fixture = setup();
    const settings = fixture.area("settings", 1);
    const page = document.createElement("div");
    page.style.cssText = "height: 80px; overflow-y: auto";
    const inner = document.createElement("div");
    inner.style.cssText = "height: 60px; overflow-y: auto";
    const field = document.createElement("button");
    field.textContent = "Provider field";
    inner.append(Object.assign(document.createElement("div"), { style: "height: 200px" }), field);
    page.append(inner, Object.assign(document.createElement("div"), { style: "height: 400px" }));
    settings.element.append(page);
    const nav = fixture.area("settings-nav", 0);
    field.focus();
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(nav.button);
    inner.scrollTop = 0;
    page.scrollTop = 300;
    fixture.controller.move(1);
    expect(document.activeElement).toBe(field);
    const box = page.getBoundingClientRect();
    const rect = field.getBoundingClientRect();
    expect(rect.bottom > box.top && rect.top < box.bottom).toBe(true);
  });

  it("does not scroll the conversation to an old control", () => {
    using fixture = setup();
    const conversation = fixture.area("conversation", 1);
    const timeline = conversationScroller(50);
    const copy = document.createElement("button");
    copy.textContent = "Copy";
    timeline.append(copy, Object.assign(document.createElement("div"), { style: "height: 400px" }));
    conversation.element.append(timeline);
    const composer = fixture.area("composer", 2);
    copy.focus();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
    // Live follow moved the timeline to the newest output.
    timeline.scrollTop = 300;
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(timeline);
    expect(timeline.scrollTop).toBe(300);
  });

  it("scrolls the conversation with the keyboard once an empty thread gets a timeline", async () => {
    using fixture = setup();
    const conversation = fixture.area("conversation", 1);
    conversation.button.remove();
    conversation.element.style.height = "200px";
    const composer = fixture.area("composer", 2);
    composer.button.focus();
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(conversation.element);
    fixture.controller.move(1);
    const timeline = conversationScroller(200);
    timeline.append(Object.assign(document.createElement("div"), { style: "height: 2000px" }));
    conversation.element.append(timeline);
    fixture.controller.move(-1);
    await userEvent.keyboard("{ArrowDown}{PageDown}");
    await vi.waitFor(() => expect(timeline.scrollTop).toBeGreaterThan(0));
  });

  it.each([
    ["panel", "panel", "removed"],
    ["conversation", "composer", "removed"],
    ["conversation", "composer", "disabled"],
  ])("recovers focus from a %s control to the %s when %s", async (source, destination, change) => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const area = fixture.area(source, 3);
    const control = document.createElement("button");
    control.id = "pending-request";
    control.textContent = "Submit";
    area.element.append(control);
    control.focus();
    if (change === "disabled") control.disabled = true;
    else control.remove();
    const expected = destination === "composer" ? composer.button : area.button;
    await vi.waitFor(() => expect(document.activeElement).toBe(expected));
  });

  it.each([
    ["side chat prompt", "removed"],
    ["side chat Send button", "disabled"],
    ["main Send button", "disabled"],
  ])("keeps recovery from a %s that is %s in its own chat", async (source, change) => {
    using fixture = setup();
    // The main chat comes first in DOM order; a side chat reuses its area names and labels.
    const chat = (parent: HTMLElement) => {
      const conversation = fixture.area("conversation", 1, parent);
      const composer = fixture.area("composer", 2, parent);
      const send = document.createElement("button");
      send.setAttribute("aria-label", "Send message");
      composer.element.append(send);
      return { conversation, composer, send };
    };
    const main = chat(fixture.append("<div></div>"));
    const pane = fixture.append("<div data-side-chat-pane></div>");
    const side = chat(pane);
    const own = source.startsWith("main") ? main : side;
    const control = source.endsWith("prompt")
      ? own.conversation.element.appendChild(document.createElement("button"))
      : own.send;
    control.focus();
    if (change === "disabled") control.disabled = true;
    else control.remove();
    await vi.waitFor(() => expect(document.activeElement).toBe(own.composer.button));
  });

  it("falls back to the main content when the whole area disappears", async () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const details = fixture.area("details", 3);
    details.button.focus();
    details.element.hidden = true;
    await vi.waitFor(() => expect(document.activeElement).toBe(composer.button));
  });

  it("keeps focus on the control a panel tab switch came from", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const content = document.createElement("div");
    content.setAttribute("data-right-panel-surface-content", "");
    const row = (name: string) => {
      const button = document.createElement("button");
      button.textContent = name;
      content.append(button);
      return button;
    };
    const earlierRow = row("reference-analysis.md");
    const clickedRow = row("print-guide.md");
    panel.element.append(content);
    panel.element.dataset.workspaceFocusKey = "panel:file:print-guide.md";
    earlierRow.focus();
    panel.element.dataset.workspaceFocusKey = "panel:file:reference-analysis.md";
    clickedRow.focus();
    panel.element.dataset.workspaceFocusKey = "panel:file:print-guide.md";
    expect(fixture.controller.focus("panel")).toBe(true);
    expect(document.activeElement).toBe(clickedRow);
  });

  it("waits for the selected tab's content while a kept document panel stays mounted", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const content = document.createElement("div");
    content.setAttribute("data-right-panel-surface-content", "");
    const kept = document.createElement("div");
    kept.setAttribute("data-right-panel-kept-surface", "");
    kept.inert = true;
    kept.append(document.createElement("button"));
    // A file panel still loading its chunk has a wrapper and nothing in it.
    const loading = document.createElement("div");
    loading.setAttribute("data-right-panel-kept-surface", "");
    content.append(kept, loading);
    panel.element.append(content);
    expect(fixture.controller.focus("panel")).toBe(false);
    expect(document.activeElement).toBe(document.body);
    const loaded = document.createElement("button");
    loading.append(loaded);
    expect(fixture.controller.focus("panel")).toBe(true);
    expect(kept.contains(document.activeElement)).toBe(false);
  });

  it("focuses a side chat's message input when the panel opens on it", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const content = document.createElement("div");
    content.setAttribute("data-right-panel-surface-content", "");
    const bringBack = document.createElement("button");
    bringBack.textContent = "Bring back";
    content.append(bringBack);
    panel.element.append(content);
    const timeline = conversationScroller(50);
    timeline.append(Object.assign(document.createElement("div"), { style: "height: 400px" }));
    fixture.area("conversation", 1, content).element.append(timeline);
    const composer = fixture.area("composer", 2, content);
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    composer.element.append(editor);
    expect(fixture.controller.focus("panel")).toBe(true);
    expect(document.activeElement).toBe(editor);
    // F6 from the message input moves on to the panel's own controls.
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(bringBack);
  });

  it("visits a side chat's areas in the panel's place in the cycle", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const conversation = fixture.area("conversation", 1);
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 4);
    const pane = panel.element.appendChild(document.createElement("div"));
    const sideConversation = fixture.area("conversation", 1, pane);
    const sideComposer = fixture.area("composer", 2, pane);
    const terminal = fixture.area("terminal", 5);
    const cycle = [
      sidebar.button,
      conversation.element,
      composer.button,
      sideConversation.element,
      sideComposer.button,
      panel.button,
      terminal.button,
    ];
    sidebar.button.focus();
    for (const expected of [...cycle.slice(1), sidebar.button]) {
      fixture.controller.move(1);
      expect(document.activeElement).toBe(expected);
    }
    for (const expected of cycle.toReversed()) {
      fixture.controller.move(-1);
      expect(document.activeElement).toBe(expected);
    }
  });

  it("leaves lost focus to a requested panel that is still loading", async () => {
    using _timers = fakeTimers();
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 3);
    const surface = document.createElement("div");
    surface.dataset.rightPanelSurfaceContent = "";
    panel.element.append(surface);
    const visited = vi.fn();
    composer.button.addEventListener("focus", visited);

    panel.button.focus();
    fixture.controller.request({ area: "panel" });
    panel.button.remove();
    vi.advanceTimersByTime(100);
    expect(visited).not.toHaveBeenCalled();

    const loaded = document.createElement("button");
    surface.append(loaded);
    await vi.advanceTimersByTimeAsync(100);
    expect(document.activeElement).toBe(loaded);
  });

  it("recovers focus lost during a request once the request times out", async () => {
    using _timers = fakeTimers();
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const details = fixture.area("details", 3);

    details.button.focus();
    fixture.controller.request({ area: "panel" });
    details.button.remove();
    await vi.advanceTimersByTimeAsync(2100);

    expect(document.activeElement).not.toBe(document.body);
    expect([composer.element, details.element]).toContain(
      document.activeElement?.closest("[data-workspace-area]"),
    );
  });

  it("recovers focus lost during a request when a key press cancels the request", async () => {
    using _timers = fakeTimers();
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const details = fixture.area("details", 3);

    details.button.focus();
    fixture.controller.request({ area: "panel" });
    details.button.remove();
    await vi.advanceTimersByTimeAsync(100);
    expect(document.activeElement).toBe(document.body);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await vi.advanceTimersByTimeAsync(2100);

    expect(document.activeElement).not.toBe(document.body);
    expect([composer.element, details.element]).toContain(
      document.activeElement?.closest("[data-workspace-area]"),
    );
  });

  it("waits for a requested area to mount", async () => {
    using fixture = setup();
    fixture.area("composer", 2);
    fixture.controller.request({ area: "pull-requests" });
    const list = fixture.area("pull-requests", 1);
    await vi.waitFor(() => expect(document.activeElement).toBe(list.button));
  });

  it("keeps focus on a control that React remounted elsewhere", async () => {
    using fixture = setup();
    fixture.area("composer", 2);
    const header = fixture.append("<header></header>");
    const toggle = document.createElement("button");
    toggle.setAttribute("aria-label", "Toggle right panel");
    header.append(toggle);
    toggle.focus();
    const moved = toggle.cloneNode() as HTMLButtonElement;
    toggle.remove();
    header.append(moved);
    await vi.waitFor(() => expect(document.activeElement).toBe(moved));
  });

  it("keeps moving while a hover popup without focus is open", () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const terminal = fixture.area("terminal", 4);
    fixture.append('<div data-slot="popover-popup">New split terminal</div>');
    composer.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(terminal.button);
  });

  it("rings an area reached with F6, but not a clicked one after a bare key press", async () => {
    using fixture = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const sidebar = fixture.area("sidebar", 0);
    const home = fixture.append(
      '<main data-workspace-area="home" data-workspace-order="1" tabindex="-1" style="height: 200px"></main>',
    );
    const outline = () => getComputedStyle(home).outlineStyle;

    await userEvent.click(home);
    expect(document.activeElement).toBe(home);
    expect(outline()).toBe("none");
    // A window switch can deliver a lone modifier key without moving focus.
    await userEvent.keyboard("{Shift}");
    expect(outline(), "a clicked area shows the focus ring after a bare key press").toBe("none");
    // Window activation refocuses the element that had focus, with nothing focused in between.
    home.blur();
    home.focus();
    expect(outline(), "a clicked area rings when the window regains focus").toBe("none");

    await userEvent.keyboard("{F6}");
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(sidebar.button);
    await userEvent.keyboard("{F6}");
    fixture.controller.move(1);
    expect(document.activeElement).toBe(home);
    expect(outline()).toBe("solid");

    // A dialog opened from the keyboard returns focus to the area when it closes.
    await userEvent.keyboard("{Enter}");
    sidebar.button.focus();
    await userEvent.keyboard("{Escape}");
    home.focus();
    expect(outline(), "an area loses its ring when keyboard focus returns to it").toBe("solid");

    await userEvent.click(home);
    expect(outline(), "clicking the ringed area removes its ring").toBe("none");

    // With no other area visible, F6 lands on the area that already has focus.
    sidebar.element.hidden = true;
    await userEvent.keyboard("{F6}");
    fixture.controller.move(1);
    expect(document.activeElement).toBe(home);
    expect(outline(), "F6 onto the only, already focused area shows no ring").toBe("solid");
  });
});
