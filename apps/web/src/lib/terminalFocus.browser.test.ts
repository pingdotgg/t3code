import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { useRightPanelStore } from "../rightPanelStore";
import { hasCommandForKeyDown, registerCommands } from "../shortcuts/dispatcher";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { isMacPlatform } from "./utils";
import { isBrowserSurfaceFocused, isPanelFindAvailable, isPreviewFocused } from "./previewFocus";

import {
  consumePendingTerminalFocus,
  focusTerminal,
  focusTerminalOnNavigation,
  focusTerminalViewport,
  getTerminalFocusOwner,
  isTerminalFocused,
  registerTerminalFocusTarget,
  restoreFocusOnThreadEnter,
  subscribeToTerminalFocusChanges,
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
        return document.activeElement === input;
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
});

function openPopoutWindow(): Window & typeof globalThis {
  const popout = window.open("about:blank", "", "popup,width=480,height=320");
  if (popout === null) throw new Error("expected pop-out window to open");
  return popout as Window & typeof globalThis;
}

describe("popped-out thread window focus", () => {
  it("detects terminal focus owner, notifies listeners, and routes shortcuts in a pop-out window", () => {
    const popout = openPopoutWindow();
    using _popout = { [Symbol.dispose]: () => popout.close() };
    const listener = vi.fn();
    using _unsubscribe = { [Symbol.dispose]: subscribeToTerminalFocusChanges(listener, popout) };
    const terminalSplit = vi.fn();
    const diffToggle = vi.fn();
    using _commands = {
      [Symbol.dispose]: registerCommands(
        {
          "terminal.split": () => void terminalSplit(),
          "diff.toggle": () => void diffToggle(),
        },
        { view: popout },
      ),
    };

    const drawer = popout.document.createElement("div");
    drawer.dataset.terminalOwner = "drawer";
    const drawerInput = popout.document.createElement("textarea");
    drawer.append(drawerInput);
    const panel = popout.document.createElement("div");
    panel.dataset.terminalOwner = "right-panel";
    const panelInput = popout.document.createElement("textarea");
    panel.append(panelInput);
    popout.document.body.append(drawer, panel);

    drawerInput.focus();
    expect(popout.document.activeElement).toBe(drawerInput);
    expect(getTerminalFocusOwner(popout.document)).toBe("drawer");
    expect(isTerminalFocused(popout.document)).toBe(true);
    expect(listener).toHaveBeenCalled();

    const mac = isMacPlatform(navigator.platform);
    const splitEvent = new popout.KeyboardEvent("keydown", {
      key: "d",
      metaKey: mac,
      ctrlKey: !mac,
      view: popout,
      cancelable: true,
      bubbles: true,
    });
    drawerInput.dispatchEvent(splitEvent);
    expect(hasCommandForKeyDown(splitEvent)).toBe(true);
    expect(terminalSplit).toHaveBeenCalledOnce();
    expect(diffToggle).not.toHaveBeenCalled();

    panelInput.focus();
    expect(getTerminalFocusOwner(popout.document)).toBe("right-panel");
  });

  it("detects preview focus, browser surface focus, and panel find in a pop-out window", () => {
    const popout = openPopoutWindow();
    using _popout = { [Symbol.dispose]: () => popout.close() };

    const panel = popout.document.createElement("div");
    panel.setAttribute("data-preview-panel-mode", "inline");
    const tab = popout.document.createElement("button");
    tab.textContent = "Files";
    const filesResponder = popout.document.createElement("div");
    filesResponder.setAttribute("data-panel-find-responder", "");
    filesResponder.textContent = "files";
    panel.append(tab, filesResponder);
    popout.document.body.append(panel);

    tab.focus();
    expect(popout.document.activeElement).toBe(tab);
    expect(isPreviewFocused(popout.document)).toBe(true);
    expect(isBrowserSurfaceFocused(popout.document)).toBe(false);
    expect(isPanelFindAvailable(popout.document)).toBe(true);

    const browser = popout.document.createElement("div");
    browser.setAttribute("data-preview-view", "");
    browser.tabIndex = 0;
    panel.append(browser);
    browser.focus();
    expect(isPreviewFocused(popout.document)).toBe(true);
    expect(isBrowserSurfaceFocused(popout.document)).toBe(true);
    expect(isPanelFindAvailable(popout.document)).toBe(true);

    const terminal = popout.document.createElement("div");
    terminal.dataset.terminalOwner = "right-panel";
    const terminalInput = popout.document.createElement("textarea");
    terminal.append(terminalInput);
    panel.append(terminal);
    terminalInput.focus();
    expect(isPreviewFocused(popout.document)).toBe(false);
  });

  it.each(["keydown", "pointerdown"] as const)(
    "cancels pending terminal focus on pop-out composer %s before mount",
    (interaction) => {
      const popout = openPopoutWindow();
      using _popout = { [Symbol.dispose]: () => popout.close() };
      const ref = scopeThreadRef(
        EnvironmentId.make("env"),
        ThreadId.make(`popout-cancel-${interaction}`),
      );
      const root = popout.document.createElement("div");
      const composer = popout.document.createElement("textarea");
      composer.dataset.workspaceArea = "composer";
      root.append(composer);
      popout.document.body.append(root);
      useTerminalUiStateStore
        .getState()
        .ensureTerminal(ref, "drawer", { open: true, active: true });
      using _leave = {
        [Symbol.dispose]: restoreFocusOnThreadEnter(ref, {
          root,
          focusComposer: () => composer.focus(),
        }),
      };

      expect(popout.document.activeElement).toBe(composer);
      focusTerminal(ref, "drawer");
      if (interaction === "keydown") {
        composer.dispatchEvent(new popout.KeyboardEvent("keydown", { key: "a", bubbles: true }));
      } else {
        composer.dispatchEvent(new popout.PointerEvent("pointerdown", { bubbles: true }));
      }

      const terminalInput = popout.document.createElement("textarea");
      root.append(terminalInput);
      const unregister = registerTerminalFocusTarget({
        threadRef: ref,
        terminalId: "drawer",
        element: terminalInput,
        focus: () => {
          terminalInput.focus();
          return popout.document.activeElement === terminalInput;
        },
      });
      using _unregister = { [Symbol.dispose]: unregister };

      expect(popout.document.activeElement).toBe(composer);
    },
  );

  it("tracks entered threads per document so pop-out and main windows do not clobber each other", () => {
    const popout = openPopoutWindow();
    using _popout = { [Symbol.dispose]: () => popout.close() };

    using mainThread = mountThread("main-window-thread");
    const leaveMain = mainThread.enter();

    const popoutRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("popout-thread"));
    const popoutRoot = popout.document.createElement("div");
    const popoutComposer = popout.document.createElement("textarea");
    popoutComposer.dataset.workspaceArea = "composer";
    const popoutTerminal = popout.document.createElement("textarea");
    popoutRoot.append(popoutComposer, popoutTerminal);
    popout.document.body.append(popoutRoot);
    useTerminalUiStateStore
      .getState()
      .ensureTerminal(popoutRef, "drawer", { open: true, active: true });
    const unregisterPopoutTerminal = registerTerminalFocusTarget({
      threadRef: popoutRef,
      terminalId: "drawer",
      element: popoutTerminal,
      focus: () => {
        popoutTerminal.focus();
        return popout.document.activeElement === popoutTerminal;
      },
    });
    const leavePopout = restoreFocusOnThreadEnter(popoutRef, {
      root: popoutRoot,
      focusComposer: () => popoutComposer.focus(),
    });

    // Main switches to another thread while the pop-out stays open on popoutRef.
    leaveMain();
    using otherMain = mountThread("other-main-thread");
    using _leaveOtherMain = { [Symbol.dispose]: otherMain.enter() };

    // A pending terminal focus in the pop-out survives main-window navigation.
    focusTerminal(popoutRef, "late-drawer");
    using thirdMain = mountThread("third-main-thread");
    using _leaveThirdMain = { [Symbol.dispose]: thirdMain.enter() };
    const lateTerminal = popout.document.createElement("textarea");
    popoutRoot.append(lateTerminal);
    using _unregisterLate = {
      [Symbol.dispose]: registerTerminalFocusTarget({
        threadRef: popoutRef,
        terminalId: "late-drawer",
        element: lateTerminal,
        focus: () => {
          lateTerminal.focus();
          return popout.document.activeElement === lateTerminal;
        },
      }),
    };
    expect(popout.document.activeElement).toBe(lateTerminal);

    // Clicking the sidebar terminal indicator for the already-popped-out thread must not leave
    // a stale navigation mark that skips composer restoration when the pop-out closes back here.
    focusTerminalOnNavigation(popoutRef, "drawer", popout.document);
    expect(popout.document.activeElement).toBe(popoutTerminal);
    popoutComposer.focus();
    leavePopout();
    unregisterPopoutTerminal();

    // Bring popoutRef back into the main window: its remembered composer focus must restore.
    const broughtBackRoot = document.createElement("div");
    const broughtBackComposer = document.createElement("textarea");
    broughtBackComposer.dataset.workspaceArea = "composer";
    broughtBackRoot.append(broughtBackComposer);
    document.body.append(broughtBackRoot);
    using _broughtBackRoot = { [Symbol.dispose]: () => broughtBackRoot.remove() };
    (document.activeElement as HTMLElement | null)?.blur();
    using _leaveBroughtBack = {
      [Symbol.dispose]: restoreFocusOnThreadEnter(popoutRef, {
        root: broughtBackRoot,
        focusComposer: () => broughtBackComposer.focus(),
      }),
    };

    expect(document.activeElement).toBe(broughtBackComposer);
  });

  it("restores the target after another window consumes a lost navigation request", () => {
    const popout = openPopoutWindow();
    using _popout = { [Symbol.dispose]: () => popout.close() };

    using currentMain = mountThread("focus-race-current-main");
    using _leaveCurrentMain = { [Symbol.dispose]: currentMain.enter() };

    const targetRef = scopeThreadRef(
      EnvironmentId.make("env"),
      ThreadId.make("focus-race-target-main"),
    );
    useTerminalUiStateStore
      .getState()
      .ensureTerminal(targetRef, "drawer", { open: true, active: true });
    focusTerminalOnNavigation(targetRef, "drawer", document);

    const popoutRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("focus-race-popout"));
    const popoutRoot = popout.document.createElement("div");
    const popoutComposer = popout.document.createElement("textarea");
    popoutComposer.dataset.workspaceArea = "composer";
    popoutRoot.append(popoutComposer);
    popout.document.body.append(popoutRoot);
    using _leavePopout = {
      [Symbol.dispose]: restoreFocusOnThreadEnter(popoutRef, {
        root: popoutRoot,
        focusComposer: () => popoutComposer.focus(),
      }),
    };

    const targetRoot = document.createElement("div");
    const targetComposer = document.createElement("textarea");
    targetComposer.dataset.workspaceArea = "composer";
    targetRoot.append(targetComposer);
    document.body.append(targetRoot);
    using _targetRoot = { [Symbol.dispose]: () => targetRoot.remove() };
    using _leaveTarget = {
      [Symbol.dispose]: restoreFocusOnThreadEnter(targetRef, {
        root: targetRoot,
        focusComposer: () => targetComposer.focus(),
      }),
    };

    expect(document.activeElement).toBe(targetComposer);
  });
});
