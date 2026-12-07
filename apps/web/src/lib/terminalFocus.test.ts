import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import {
  focusPanelTerminalAfterClose,
  focusTerminal,
  registerTerminalFocusTarget,
  restoreFocusOnThreadEnter,
} from "./terminalFocus";

const threadRef = (threadId: string) =>
  scopeThreadRef(EnvironmentId.make("env"), ThreadId.make(threadId));

// Node has no DOM; entry only listens on the root's document for focus changes.
const enterThread = (ref: ReturnType<typeof threadRef>, preserveFocus = false) =>
  restoreFocusOnThreadEnter(ref, {
    root: {
      ownerDocument: Object.assign(new EventTarget(), { activeElement: null }),
    } as unknown as HTMLElement,
    focusComposer: () => {},
    preserveFocus,
  });

describe("focusTerminal", () => {
  it("waits for the requested terminal to mount, then consumes the request", () => {
    const ref = threadRef("pending");
    focusTerminal(ref, "b");

    const other = vi.fn(() => true);
    const unregisterOther = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: "a",
      focus: other,
    });
    const target = vi.fn(() => true);
    const unregisterTarget = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: "b",
      focus: target,
    });
    unregisterTarget();
    const remount = vi.fn(() => true);
    const unregisterRemount = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: "b",
      focus: remount,
    });

    expect(other).not.toHaveBeenCalled();
    expect(target).toHaveBeenCalledTimes(1);
    expect(remount).not.toHaveBeenCalled();
    unregisterOther();
    unregisterRemount();
  });

  it("keeps only the newest request for a thread", () => {
    const ref = threadRef("newest");
    focusTerminal(ref, "a");
    focusTerminal(ref, "b");

    const first = vi.fn(() => true);
    const unregisterFirst = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: "a",
      focus: first,
    });
    const second = vi.fn(() => true);
    const unregisterSecond = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: "b",
      focus: second,
    });

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    unregisterFirst();
    unregisterSecond();
  });

  it("entering a thread with its drawer open focuses the active drawer terminal", () => {
    const ref = threadRef("entered");
    useTerminalUiStateStore.getState().ensureTerminal(ref, "a", { open: true, active: true });
    const focus = vi.fn(() => true);
    const unregister = registerTerminalFocusTarget({ threadRef: ref, terminalId: "a", focus });

    const leave = enterThread(ref);

    expect(focus).toHaveBeenCalledTimes(1);
    leave();
    unregister();
  });

  it("keeps workspace focus when entering a pane with its drawer open", () => {
    const ref = threadRef("workspace-focus");
    useTerminalUiStateStore.getState().ensureTerminal(ref, "drawer", { open: true, active: true });
    const drawer = vi.fn(() => true);
    const unregister = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: "drawer",
      focus: drawer,
    });
    const leave = enterThread(ref, true);
    expect(drawer).not.toHaveBeenCalled();
    leave();
    const leaveAgain = enterThread(ref);
    expect(drawer).toHaveBeenCalledTimes(1);
    leaveAgain();
    unregister();
  });

  it("refocuses the panel terminal only when closing changed the active surface", () => {
    const ref = threadRef("panel-after-close");
    const panel = useRightPanelStore.getState();
    panel.openTerminal(ref, "a");
    const terminalSurfaceId = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      ref,
    ).activeSurfaceId!;
    panel.open(ref, "diff");
    const diffSurfaceId = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      ref,
    ).activeSurfaceId!;
    const focus = vi.fn(() => true);
    const unregister = registerTerminalFocusTarget({ threadRef: ref, terminalId: "a", focus });

    panel.activateSurface(ref, terminalSurfaceId);
    panel.closeSurface(ref, diffSurfaceId);
    focusPanelTerminalAfterClose(ref, terminalSurfaceId);
    expect(focus).not.toHaveBeenCalled();

    panel.open(ref, "diff");
    const reopenedDiffId = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      ref,
    ).activeSurfaceId!;
    panel.closeSurface(ref, reopenedDiffId);
    focusPanelTerminalAfterClose(ref, reopenedDiffId);
    expect(focus).toHaveBeenCalledTimes(1);
    unregister();
  });
});
