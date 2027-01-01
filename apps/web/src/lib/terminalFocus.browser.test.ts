import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";

import { isPanelFindAvailable, isPreviewFocused } from "./previewFocus";
import {
  consumePendingTerminalFocus,
  focusTerminal,
  focusTerminalOnNavigation,
  focusTerminalViewport,
  getTerminalFocusOwner,
  registerTerminalFocusTarget,
  restoreFocusOnThreadEnter,
} from "./terminalFocus";

// The drawer's collapsed shape: a 0fr grid row that clips the viewport, which
// stays focusable, around a surface whose input refuses focus while hidden.
function mountClippedViewport() {
  const drawer = document.createElement("div");
  drawer.style.cssText = "display:grid;grid-template-rows:0fr;overflow:clip";
  const clip = document.createElement("div");
  clip.style.cssText = "min-height:0;overflow:clip";
  const mount = document.createElement("div");
  mount.tabIndex = -1;
  const input = document.createElement("textarea");
  mount.append(input);
  clip.append(mount);
  drawer.append(clip);
  document.body.append(drawer);
  const state = { visible: false };
  const surface = {
    focus() {
      if (state.visible) input.focus({ preventScroll: true });
    },
  };
  const focus = () =>
    focusTerminalViewport({ mount, surface, canOperate: true, visible: state.visible });
  return {
    input,
    state,
    focus,
    [Symbol.dispose]: () => drawer.remove(),
  };
}

describe("focusTerminalViewport", () => {
  it("keeps a request made while the drawer is hidden until it shows", () => {
    const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("hidden-drawer"));
    using viewport = mountClippedViewport();
    const unregister = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: "a",
      focus: viewport.focus,
    });
    using _unregister = { [Symbol.dispose]: unregister };

    focusTerminal(ref, "a");
    viewport.state.visible = true;
    consumePendingTerminalFocus(ref, "a");

    expect(document.activeElement).toBe(viewport.input);
  });
});

function openPopout() {
  const popout = window.open("about:blank", "", "popup,width=480,height=320")!;
  return Object.assign(popout, { [Symbol.dispose]: () => popout.close() });
}

function enterOtherThread(threadId: string) {
  restoreFocusOnThreadEnter(scopeThreadRef(EnvironmentId.make("env"), ThreadId.make(threadId)), {
    root: document.createElement("div"),
    focusComposer: () => {},
  })();
}

function mountThread(threadId: string, environmentId = "env") {
  const ref = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const root = document.createElement("div");
  const composer = document.createElement("textarea");
  composer.ariaLabel = "Composer";
  composer.dataset.workspaceArea = "composer";
  root.append(composer);
  document.body.append(root);
  const drawerState = { visible: true };
  const mountTerminal = (id: string) => {
    const input = document.createElement("textarea");
    input.ariaLabel = id;
    root.append(input);
    const unregister = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: id,
      element: input,
      focus: () => {
        if (id === "drawer" && !drawerState.visible) return false;
        input.focus();
        return input.ownerDocument.activeElement === input;
      },
    });
    return {
      input,
      [Symbol.dispose]() {
        unregister();
        input.remove();
      },
    };
  };
  useTerminalUiStateStore.getState().ensureTerminal(ref, "drawer", { open: true, active: true });
  useRightPanelStore.getState().openTerminal(ref, "panel");
  return {
    ref,
    root,
    composer,
    drawerState,
    mountTerminal,
    enter: () => restoreFocusOnThreadEnter(ref, { root, focusComposer: () => composer.focus() }),
    [Symbol.dispose]: () => root.remove(),
  };
}

describe("thread focus restoration", () => {
  it.each(["composer", "drawer", "panel", "remounted composer"] as const)(
    "restores %s focus when returning to a thread with both terminals open",
    (control) => {
      using thread = mountThread(`return-${control}`);
      using drawer = thread.mountTerminal("drawer");
      using panel = thread.mountTerminal("panel");
      const leave = thread.enter();
      if (control === "panel") document.body.append(panel.input);
      const remount = control === "remounted composer";
      const initial =
        control === "composer" || remount
          ? thread.composer
          : control === "drawer"
            ? drawer.input
            : panel.input;
      initial.focus();
      expect(document.activeElement).toBe(initial);
      if (remount) focusTerminal(thread.ref, "not-ready");
      leave();
      thread.root.hidden = true;
      if (!remount) enterOtherThread("other-thread");
      drawer[Symbol.dispose]();
      panel[Symbol.dispose]();
      if (remount) thread.root.remove();
      using remountedThread = remount ? mountThread(`return-${control}`) : undefined;
      const returnedThread = remountedThread ?? thread;
      returnedThread.root.hidden = false;
      using remountedDrawer = returnedThread.mountTerminal("drawer");
      using remountedPanel = returnedThread.mountTerminal("panel");
      if (control === "panel") document.body.append(remountedPanel.input);
      using _leave = { [Symbol.dispose]: returnedThread.enter() };
      const expected =
        control === "composer" || remount
          ? returnedThread.composer
          : control === "drawer"
            ? remountedDrawer.input
            : remountedPanel.input;

      expect(document.activeElement).toBe(expected);
    },
  );

  it("keeps an explicit terminal navigation request ahead of remembered composer focus", () => {
    using thread = mountThread("explicit-reveal");
    using _drawer = thread.mountTerminal("drawer");
    using panel = thread.mountTerminal("panel");
    const leave = thread.enter();
    thread.composer.focus();
    leave();
    enterOtherThread("before-reveal");

    focusTerminalOnNavigation(thread.ref, "panel");
    using _leave = { [Symbol.dispose]: thread.enter() };

    expect(document.activeElement).toBe(panel.input);
  });

  it("falls back to the composer when the remembered drawer terminal was closed", () => {
    using thread = mountThread("closed-remembered");
    using drawer = thread.mountTerminal("drawer");
    const leave = thread.enter();
    drawer.input.focus();
    expect(document.activeElement).toBe(drawer.input);
    leave();
    useTerminalUiStateStore.getState().setTerminalOpen(thread.ref, false);
    thread.drawerState.visible = false;
    using _leave = { [Symbol.dispose]: thread.enter() };

    expect(document.activeElement).toBe(thread.composer);
  });

  it.each(["focus", "keydown", "pointerdown"] as const)(
    "cancels a waiting terminal focus request on composer %s before mount",
    (interaction) => {
      using thread = mountThread(`cancel-pending-${interaction}`);
      using _leave = { [Symbol.dispose]: thread.enter() };
      if (interaction === "focus") thread.composer.blur();

      focusTerminal(thread.ref, "drawer");
      if (interaction === "focus") {
        thread.composer.focus();
      } else if (interaction === "keydown") {
        thread.composer.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      } else {
        thread.composer.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      }

      using drawer = thread.mountTerminal("drawer");
      expect(document.activeElement).toBe(thread.composer);
      expect(document.activeElement).not.toBe(drawer.input);
    },
  );

  it.each(["composer", "mounted terminal", "unmounted terminal"] as const)(
    "keeps a pop-out's waiting terminal request when the main window switches to a thread that restores its %s",
    (remembered) => {
      using popout = openPopout();
      using thread = mountThread(`pop-out-waiting-${remembered}`);
      popout.document.body.append(thread.root);
      using _leave = { [Symbol.dispose]: thread.enter() };
      using destination = mountThread(`main-window-switch-${remembered}`);
      using drawer = destination.mountTerminal("drawer");
      const leaveDestination = destination.enter();
      (remembered === "composer" ? destination.composer : drawer.input).focus();
      leaveDestination();
      if (remembered === "unmounted terminal") drawer[Symbol.dispose]();
      enterOtherThread(`main-window-away-${remembered}`);

      focusTerminal(thread.ref, "late");
      using _leaveDestination = { [Symbol.dispose]: destination.enter() };
      using late = thread.mountTerminal("late");

      expect(popout.document.activeElement).toBe(late.input);
      if (remembered === "unmounted terminal") {
        // Each window keeps its own waiting request.
        using remounted = destination.mountTerminal("drawer");
        expect(document.activeElement).toBe(remounted.input);
      } else {
        expect(document.activeElement).toBe(
          remembered === "composer" ? destination.composer : drawer.input,
        );
      }
    },
  );

  it("focuses a terminal revealed before its pop-out's chat enters", () => {
    using popout = openPopout();
    using shownInMain = mountThread("main-window-thread");
    using _leaveMain = { [Symbol.dispose]: shownInMain.enter() };
    using thread = mountThread("pop-out-revealed");
    popout.document.body.append(thread.root);

    focusTerminalOnNavigation(thread.ref, "late");
    using _leave = { [Symbol.dispose]: thread.enter() };
    using late = thread.mountTerminal("late");

    expect(popout.document.activeElement).toBe(late.input);
  });

  it("recognizes focus and typing in elements a pop-out's window made", () => {
    using popout = openPopout();
    using thread = mountThread("pop-out-elements");
    popout.document.body.append(thread.root);
    const composer = popout.document.createElement("textarea");
    composer.dataset.workspaceArea = "composer";
    const panel = popout.document.createElement("div");
    panel.dataset.previewPanelMode = "docked";
    const terminal = popout.document.createElement("textarea");
    terminal.dataset.terminalOwner = "drawer";
    const findResponder = popout.document.createElement("button");
    findResponder.dataset.panelFindResponder = "";
    findResponder.textContent = "Files";
    panel.append(findResponder);
    thread.root.append(composer, terminal, panel);
    using _leave = { [Symbol.dispose]: thread.enter() };

    terminal.focus();
    expect(getTerminalFocusOwner(popout.document)).toBe("drawer");
    findResponder.focus();
    expect(isPreviewFocused(popout.document)).toBe(true);
    expect(isPanelFindAvailable(popout.document)).toBe(true);
    expect(isPanelFindAvailable()).toBe(false);

    focusTerminal(thread.ref, "late");
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    using late = thread.mountTerminal("late");
    expect(popout.document.activeElement).not.toBe(late.input);
  });
});
