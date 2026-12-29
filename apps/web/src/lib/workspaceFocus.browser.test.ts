import { describe, expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../../test/render";
import {
  canReturnFocusTo,
  createWorkspaceFocusController,
  moveWorkspaceFocus,
  requestWorkspaceFocus,
  startWorkspaceFocusIn,
} from "./workspaceFocus";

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

function setupPopout() {
  const frame = document.createElement("iframe");
  frame.style.cssText = "width: 400px; height: 300px; border: 0;";
  document.body.append(frame);
  const view = frame.contentWindow as Window & typeof globalThis;
  const doc = frame.contentDocument!;
  const root = doc.createElement("div");
  doc.body.append(root);
  const stop = startWorkspaceFocusIn(doc);
  const area = (name: string, order: number, parent: HTMLElement = root) => {
    const element = doc.createElement("section");
    element.dataset.workspaceArea = name;
    element.dataset.workspaceOrder = String(order);
    element.tabIndex = -1;
    const button = doc.createElement("button");
    button.textContent = name;
    element.append(button);
    parent.append(element);
    return { element, button };
  };
  return {
    frame,
    view,
    doc,
    area,
    stop,
    [Symbol.dispose]() {
      stop();
      frame.remove();
    },
  };
}

function stubAnimationFrames(view: Window & typeof globalThis) {
  let nextId = 1;
  const pending = new Map<number, FrameRequestCallback>();
  const request = vi
    .spyOn(view, "requestAnimationFrame")
    .mockImplementation((callback: FrameRequestCallback) => {
      const id = nextId++;
      pending.set(id, callback);
      return id;
    });
  const cancel = vi.spyOn(view, "cancelAnimationFrame").mockImplementation((id: number) => {
    pending.delete(id);
  });
  return {
    pending,
    request,
    cancel,
    flush() {
      const callbacks = Array.from(pending.entries());
      pending.clear();
      for (const [, callback] of callbacks) callback(0);
    },
    [Symbol.dispose]() {
      request.mockRestore();
      cancel.mockRestore();
    },
  };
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
    if (source === "conversation") {
      // Timeline prompts sit in the scrolling timeline among other controls.
      const timeline = conversationScroller(50);
      const other = document.createElement("button");
      other.style.cssText = "display: block; height: 100px";
      timeline.append(control, other);
      area.element.append(timeline);
    } else area.element.append(control);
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

  it("reads styles and schedules focus requests on a pop-out's owning window", async () => {
    using popout = setupPopout();
    const conversation = popout.area("conversation", 1);
    const scroller = popout.doc.createElement("div");
    scroller.style.cssText = "height: 40px; overflow-y: auto;";
    const tall = popout.doc.createElement("div");
    tall.style.cssText = "height: 120px;";
    const item = popout.doc.createElement("button");
    item.textContent = "Item";
    scroller.append(item, tall);
    conversation.element.append(scroller);
    const composer = popout.area("composer", 2);

    using mainStyles = vi.spyOn(window, "getComputedStyle");
    using popoutStyles = vi.spyOn(popout.view, "getComputedStyle");
    using mainRaf = vi.spyOn(window, "requestAnimationFrame");
    using popoutRaf = vi.spyOn(popout.view, "requestAnimationFrame");
    using mainTimeout = vi.spyOn(window, "setTimeout");
    using popoutTimeout = vi.spyOn(popout.view, "setTimeout");

    item.focus();
    expect(canReturnFocusTo(item)).toBe(true);
    expect(moveWorkspaceFocus(1, undefined, popout.doc)).toBe(true);
    expect(popout.doc.activeElement).toBe(composer.button);
    expect(popoutStyles).toHaveBeenCalled();
    expect(mainStyles).not.toHaveBeenCalled();

    requestWorkspaceFocus({ area: "panel" }, popout.doc);
    expect(popoutRaf).toHaveBeenCalled();
    expect(popoutTimeout).toHaveBeenCalledWith(expect.any(Function), 2000);
    expect(mainRaf).not.toHaveBeenCalled();
    expect(mainTimeout).not.toHaveBeenCalled();

    const panel = popout.area("panel", 3);
    await vi.waitFor(() => expect(popout.doc.activeElement).toBe(panel.button));
  });

  it("cancels pending focus-loss recovery frames on dispose", () => {
    using popout = setupPopout();
    using frames = stubAnimationFrames(popout.view);
    using mainRaf = vi.spyOn(window, "requestAnimationFrame");
    const composer = popout.area("composer", 2);
    const details = popout.area("details", 3);
    const composerFocused = vi.fn();
    composer.button.addEventListener("focus", composerFocused);

    details.button.focus();
    details.button.remove();
    expect(frames.pending.size).toBe(1);
    expect(mainRaf).not.toHaveBeenCalled();

    popout.stop();
    expect(frames.cancel).toHaveBeenCalledTimes(1);
    expect(frames.pending.size).toBe(0);
    frames.flush();
    expect(composerFocused).not.toHaveBeenCalled();
    expect(popout.doc.activeElement).toBe(popout.doc.body);
  });

  it("cancels pending input-triggered deferred recovery frames on dispose", async () => {
    using popout = setupPopout();
    using frames = stubAnimationFrames(popout.view);
    using mainRaf = vi.spyOn(window, "requestAnimationFrame");
    const composer = popout.area("composer", 2);
    const details = popout.area("details", 3);
    const composerFocused = vi.fn();
    composer.button.addEventListener("focus", composerFocused);

    details.button.focus();
    requestWorkspaceFocus({ area: "panel" }, popout.doc);
    await Promise.resolve();
    details.button.remove();
    // Run the initial recovery frame while the request is still pending so it defers recovery.
    frames.flush();
    expect(popout.doc.activeElement).toBe(popout.doc.body);

    popout.doc.body.dispatchEvent(
      new popout.view.KeyboardEvent("keydown", { key: "w", bubbles: true }),
    );
    expect(frames.pending.size).toBe(1);
    expect(mainRaf).not.toHaveBeenCalled();

    popout.stop();
    expect(frames.pending.size).toBe(0);
    frames.flush();
    expect(composerFocused).not.toHaveBeenCalled();
    expect(popout.doc.activeElement).toBe(popout.doc.body);
  });

  it("disposes cleanly after a pop-out window closes without cancelling main-window timers", () => {
    using popout = setupPopout();
    const details = popout.area("details", 3);
    using mainStyles = vi.spyOn(window, "getComputedStyle");
    using mainCancelRaf = vi.spyOn(window, "cancelAnimationFrame");
    using mainClearTimeout = vi.spyOn(window, "clearTimeout");
    using popoutCancelRaf = vi.spyOn(popout.view, "cancelAnimationFrame");
    using popoutClearTimeout = vi.spyOn(popout.view, "clearTimeout");

    requestWorkspaceFocus({ area: "panel" }, popout.doc);
    popout.frame.remove();
    expect(popout.doc.defaultView).toBeNull();
    expect(canReturnFocusTo(details.button)).toBe(false);
    expect(mainStyles).not.toHaveBeenCalled();

    expect(() => popout.stop()).not.toThrow();
    expect(popoutCancelRaf).toHaveBeenCalled();
    expect(popoutClearTimeout).toHaveBeenCalled();
    expect(mainCancelRaf).not.toHaveBeenCalled();
    expect(mainClearTimeout).not.toHaveBeenCalled();
  });
});
