import { describe, expect, it, vi } from "vite-plus/test";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DraftId } from "../composerDraftStore";
import { selectFocusedTab } from "../layout/layoutModel";
import { useLayoutStore } from "../layout/layoutStore";
import {
  createWorkspaceFocusController,
  holdSurfaceFocusOrigin,
  isReturnedSurfaceFocus,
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

describe("workspace area focus", () => {
  it("returns a closing surface to its origin and leaves focus elsewhere alone", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 4);
    sidebar.button.focus();
    const release = holdSurfaceFocusOrigin(panel.element, document.activeElement);
    // Opening another pane can blur the original control before the new pane takes focus.
    sidebar.button.blur();
    panel.button.focus();
    release();
    expect(document.activeElement).toBe(sidebar.button);
    expect(isReturnedSurfaceFocus()).toBe(true);

    const releaseAgain = holdSurfaceFocusOrigin(panel.element, document.activeElement);
    panel.button.focus();
    composer.button.focus();
    expect(isReturnedSurfaceFocus()).toBe(false);
    releaseAgain();
    expect(document.activeElement).toBe(composer.button);
  });

  it("ignores an initial origin already inside the surface host so reusing the host never steals layout focus back", () => {
    using fixture = setup();
    const original = useLayoutStore.getState().layout;
    using _restore = { [Symbol.dispose]: () => useLayoutStore.setState({ layout: original }) };
    const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("draft"));
    useLayoutStore.getState().openTab({ kind: "surface", threadRef: ref, surfaceId: "file:a.ts" });
    const tabA = selectFocusedTab(useLayoutStore.getState().layout)!;
    useLayoutStore.getState().openTab({ kind: "surface", threadRef: ref, surfaceId: "file:b.ts" });
    const tabB = selectFocusedTab(useLayoutStore.getState().layout)!;

    const host = fixture.append(`<div data-layout-tab-id="${tabA.id}"></div>`);
    const panel = fixture.area("panel", 4, host);
    panel.button.focus();
    const release = holdSurfaceFocusOrigin(host, document.activeElement);
    release();

    expect(selectFocusedTab(useLayoutStore.getState().layout)?.id).toBe(tabB.id);
  });

  it("cycles through matching areas in separate panes and remembers each control", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const firstPane = fixture.append('<div data-layout-tab-id="first"></div>');
    const secondPane = fixture.append('<div data-layout-tab-id="second"></div>');
    const first = fixture.area("composer", 2, firstPane);
    const second = fixture.area("composer", 2, secondPane);
    const remembered = document.createElement("button");
    remembered.textContent = "Second control";
    second.element.append(remembered);
    remembered.focus();
    sidebar.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(first.button);
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(remembered);
    expect(fixture.controller.move(-1)).toBe(true);
    expect(document.activeElement).toBe(first.button);
  });

  it("waits for a requested panel in its originating pane", async () => {
    using fixture = setup();
    const firstPane = fixture.append('<div data-layout-tab-id="first"></div>');
    const secondPane = fixture.append('<div data-layout-tab-id="second"></div>');
    const composer = fixture.area("composer", 2, firstPane);
    fixture.area("panel", 4, secondPane);
    composer.button.focus();
    fixture.controller.request({ area: "panel" });
    const panel = fixture.area("panel", 4, firstPane);
    await vi.waitFor(() => expect(document.activeElement).toBe(panel.button));
  });

  it("waits for the requested thread's surface instead of another panel", async () => {
    using fixture = setup();
    const original = useLayoutStore.getState().layout;
    using _restore = { [Symbol.dispose]: () => useLayoutStore.setState({ layout: original }) };
    const otherRef = scopeThreadRef(EnvironmentId.make("other"), ThreadId.make("thread"));
    const targetRef = scopeThreadRef(EnvironmentId.make("target"), ThreadId.make("thread"));
    useLayoutStore.getState().openTab({ kind: "surface", threadRef: otherRef, surfaceId: "diff" });
    const otherTab = selectFocusedTab(useLayoutStore.getState().layout)!;
    useLayoutStore
      .getState()
      .openTab(
        { kind: "surface", threadRef: targetRef, surfaceId: "diff" },
        { placement: "new-column" },
      );
    const targetTab = selectFocusedTab(useLayoutStore.getState().layout)!;
    const otherPane = fixture.append("<div></div>");
    otherPane.dataset.layoutTabId = otherTab.id;
    const other = fixture.area("panel", 4, otherPane);
    other.button.focus();
    fixture.controller.request({
      area: "panel",
      surface: { threadKey: scopedThreadKey(targetRef), surfaceId: "diff" },
    });
    const targetPane = fixture.append("<div></div>");
    targetPane.dataset.layoutTabId = targetTab.id;
    const target = fixture.area("panel", 4, targetPane);
    await vi.waitFor(() => expect(document.activeElement).toBe(target.button));
  });

  it("skips a pane outside the clipped layout viewport", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const clip = fixture.append(
      '<div data-layout-clip="" style="position:relative;width:100px;height:100px;overflow:hidden"></div>',
    );
    const pane = document.createElement("div");
    pane.dataset.layoutTabId = "offscreen";
    pane.style.cssText = "position:absolute;left:200px;top:0;width:100px;height:100px";
    clip.append(pane);
    fixture.area("composer", 2, pane);
    sidebar.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(sidebar.button);
  });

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

  it("recovers inside a pane's content, never to its tab strip, and leaves a page's hidden list to the page", async () => {
    using fixture = setup();
    const page = fixture.area("workflows", 20);
    page.element.insertAdjacentHTML(
      "afterbegin",
      '<header data-pane-header=""><span data-layout-tab-strip-slot="" class="contents"><button>New thread</button></span><button data-layout-new-tab="" aria-label="New tab"></button></header>',
    );
    // Entering the page, as Pull Requests and Issues request, lands in it too.
    expect(fixture.controller.focus("workflows")).toBe(true);
    expect(document.activeElement).toBe(page.button);
    const answer = document.createElement("button");
    answer.textContent = "Answer";
    page.element.append(answer);
    answer.focus();
    answer.remove();
    await vi.waitFor(() => expect(document.activeElement).toBe(page.button));

    // A narrow page hides its list while the detail shows and reads its keys on the body.
    const section = document.createElement("section");
    const list = document.createElement("div");
    list.setAttribute("role", "listbox");
    list.tabIndex = 0;
    list.dataset.workspaceFocusDefault = "";
    section.append(list);
    page.element.append(section);
    list.focus();
    const frames: FrameRequestCallback[] = [];
    using _frames = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => frames.push(callback));
    section.hidden = true;
    // The browser's focus fixup for the hidden list, without waiting for its next frame.
    list.blur();
    for (const frame of frames.splice(0)) frame(0);
    expect(document.activeElement).toBe(document.body);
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

  it("cycles to the launcher and returns there when a panel disappears", async () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const launcher = fixture.area("launcher", 1);
    const panel = fixture.area("panel", 4);
    sidebar.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(launcher.button);
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(panel.button);
    panel.element.hidden = true;
    await vi.waitFor(() => expect(document.activeElement).toBe(launcher.button));
  });

  it("waits for a requested area to mount", async () => {
    using fixture = setup();
    fixture.area("composer", 2);
    fixture.controller.request({ area: "pull-requests" });
    const list = fixture.area("pull-requests", 1);
    await vi.waitFor(() => expect(document.activeElement).toBe(list.button));
  });

  it("cycles through every area of each visible pane and skips inactive tabs", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const first = fixture.append('<div data-layout-tab-id="first"></div>');
    const firstTabs = fixture.area("tabs", 0.5, first);
    const firstConversation = fixture.area("conversation", 1, first);
    const firstComposer = fixture.area("composer", 2, first);
    const second = fixture.append('<div data-layout-tab-id="second"></div>');
    const secondTabs = fixture.area("tabs", 0.5, second);
    const secondConversation = fixture.area("conversation", 1, second);
    const secondComposer = fixture.area("composer", 2, second);
    const inactive = fixture.append('<div data-layout-tab-id="inactive" inert></div>');
    fixture.area("composer", 2, inactive);
    sidebar.button.focus();
    for (const target of [
      firstTabs.button,
      firstConversation.element,
      firstComposer.button,
      secondTabs.button,
      secondConversation.element,
      secondComposer.button,
      sidebar.button,
    ]) {
      expect(fixture.controller.move(1)).toBe(true);
      expect(document.activeElement).toBe(target);
    }
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(secondComposer.button);
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(secondConversation.element);
  });

  it("restores panel controls independently in panes with the same surface key", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const first = fixture.append('<div data-layout-tab-id="first"></div>');
    const firstPanel = fixture.area("panel", 3, first);
    firstPanel.element.dataset.workspaceFocusKey = "panel:files";
    const firstControl = document.createElement("button");
    firstControl.setAttribute("aria-label", "Expand folder");
    firstPanel.element.append(firstControl);
    const second = fixture.append('<div data-layout-tab-id="second"></div>');
    const secondPanel = fixture.area("panel", 3, second);
    secondPanel.element.dataset.workspaceFocusKey = "panel:files";
    const secondControl = firstControl.cloneNode() as HTMLButtonElement;
    secondPanel.element.append(secondControl);
    firstControl.focus();
    secondControl.focus();
    sidebar.button.focus();
    fixture.controller.move(1);
    expect(document.activeElement).toBe(firstControl);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(secondControl);
  });

  it("targets content and panel requests in the focused pane", () => {
    using fixture = setup();
    const first = fixture.append('<div data-layout-tab-id="first"></div>');
    fixture.area("composer", 2, first);
    const firstPanel = fixture.area("panel", 3, first);
    const second = fixture.append(
      '<div data-layout-tab-id="second" data-layout-pane-focused="true"></div>',
    );
    const composer = fixture.area("composer", 2, second);
    const panel = fixture.area("panel", 3, second);
    expect(fixture.controller.focus("content")).toBe(true);
    expect(document.activeElement).toBe(composer.button);
    expect(fixture.controller.focus("panel")).toBe(true);
    expect(document.activeElement).toBe(panel.button);
    composer.element.hidden = true;
    expect(fixture.controller.focus("content")).toBe(true);
    expect(document.activeElement).toBe(panel.button);
    expect(fixture.controller.move(-1, "panel")).toBe(true);
    expect(document.activeElement).toBe(firstPanel.button);
    panel.button.focus();
    panel.element.hidden = true;
    expect(fixture.controller.focus("content")).toBe(false);
    const mountedComposer = fixture.area("composer", 2, second);
    expect(fixture.controller.focus("content")).toBe(true);
    expect(document.activeElement).toBe(mountedComposer.button);
  });

  it("changes keyboard ownership only when explicitly moving focus to a pane", () => {
    using fixture = setup();
    const original = useLayoutStore.getState().layout;
    using _restore = { [Symbol.dispose]: () => useLayoutStore.setState({ layout: original }) };
    useLayoutStore.getState().openTab({
      kind: "chat",
      target: { kind: "draft", draftId: DraftId.make("focus-first") },
    });
    const firstTab = selectFocusedTab(useLayoutStore.getState().layout)!;
    useLayoutStore
      .getState()
      .openTab(
        { kind: "chat", target: { kind: "draft", draftId: DraftId.make("focus-second") } },
        { placement: "new-column" },
      );
    const secondTab = selectFocusedTab(useLayoutStore.getState().layout)!;
    const first = fixture.append("<div></div>");
    first.dataset.layoutTabId = firstTab.id;
    const firstComposer = fixture.area("composer", 2, first);
    const second = fixture.append("<div></div>");
    second.dataset.layoutTabId = secondTab.id;
    const secondComposer = fixture.area("composer", 2, second);
    firstComposer.button.focus();
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.id).toBe(secondTab.id);
    secondComposer.button.focus();
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(firstComposer.button);
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.id).toBe(firstTab.id);
  });

  it("keeps layout focus where it moved when the pane it left goes inert", () => {
    using fixture = setup();
    const original = useLayoutStore.getState().layout;
    using _restore = { [Symbol.dispose]: () => useLayoutStore.setState({ layout: original }) };
    const frames: FrameRequestCallback[] = [];
    using _frames = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => frames.push(callback));
    const openDraft = (draftId: string) => {
      useLayoutStore
        .getState()
        .openTab(
          { kind: "chat", target: { kind: "draft", draftId: DraftId.make(draftId) } },
          { placement: "new-column" },
        );
      return selectFocusedTab(useLayoutStore.getState().layout)!;
    };
    const chatTab = openDraft("inert-chat");
    const terminalTab = openDraft("inert-terminal");
    const nextTab = openDraft("inert-next");
    const chat = fixture.append("<div></div>");
    chat.dataset.layoutTabId = chatTab.id;
    fixture.area("composer", 2, chat);
    const terminalPane = fixture.append("<div></div>");
    terminalPane.dataset.layoutTabId = terminalTab.id;
    const terminal = fixture.area("terminal", 5, terminalPane);
    useLayoutStore.getState().focusTab(terminalTab.id);
    terminal.button.focus();
    useLayoutStore.getState().focusTab(nextTab.id);
    terminal.button.blur();
    terminalPane.inert = true;
    for (const frame of frames.splice(0)) frame(0);
    expect(selectFocusedTab(useLayoutStore.getState().layout)?.id).toBe(nextTab.id);
    expect(document.activeElement).toBe(document.body);
  });
});
