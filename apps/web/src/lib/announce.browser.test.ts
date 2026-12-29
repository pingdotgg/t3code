import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import { type ThreadPopout, useThreadPopoutStore } from "../threadPopoutStore";
import { announce, cancelAnnouncement, CLEAR_SPOKEN_AFTER_MS } from "./announce";

function spokenText(target: Document = document) {
  return Array.from(target.querySelectorAll('[aria-live="polite"]'), (region) =>
    region.textContent?.trim(),
  ).filter(Boolean);
}

function openTestPopout(key = "env:thread-1") {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (!popoutWindow) throw new Error("expected pop-out window to open");
  const popout = { key, window: popoutWindow } as ThreadPopout;
  return {
    popout,
    window: popoutWindow,
    document: popoutWindow.document,
    [Symbol.dispose]: () => {
      useThreadPopoutStore.setState({ popouts: [], workingKey: null });
      popoutWindow.close();
    },
  };
}

describe("announce", () => {
  it("waits for focus to settle, then speaks waiting messages together", () => {
    using _timers = fakeTimers();
    using _drain = { [Symbol.dispose]: () => vi.advanceTimersByTime(CLEAR_SPOKEN_AFTER_MS) };
    const composer = document.createElement("textarea");
    document.body.append(composer);
    using _composer = { [Symbol.dispose]: () => composer.remove() };

    announce("Settled 1 thread, Ctrl+Z to undo");
    announce("Model: Claude Sonnet 5.5");
    vi.advanceTimersByTime(200);
    composer.focus();
    vi.advanceTimersByTime(200);
    expect(spokenText()).toEqual([]);

    vi.advanceTimersByTime(50);
    expect(spokenText()).toEqual(["Settled 1 thread, Ctrl+Z to undo. Model: Claude Sonnet 5.5"]);
  });

  it("routes announcements to the active popped-out thread window, defers on pop-out focusin, and clears across documents", () => {
    using _timers = fakeTimers();
    using _drain = { [Symbol.dispose]: () => vi.advanceTimersByTime(CLEAR_SPOKEN_AFTER_MS) };
    using popout = openTestPopout();
    using _unfocused = vi.spyOn(popout.document, "hasFocus").mockReturnValue(false);
    useThreadPopoutStore.setState({ popouts: [popout.popout], workingKey: popout.popout.key });

    const composer = popout.document.createElement("textarea");
    popout.document.body.append(composer);

    announce("Settled 1 thread, Ctrl+Z to undo", "thread-undo-notice");
    vi.advanceTimersByTime(200);
    composer.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vi.advanceTimersByTime(200);
    expect(spokenText(popout.document)).toEqual([]);
    expect(spokenText(document)).toEqual([]);

    vi.advanceTimersByTime(50);
    expect(spokenText(popout.document)).toEqual(["Settled 1 thread, Ctrl+Z to undo"]);
    expect(spokenText(document)).toEqual([]);

    // Switching back to the main window still lets cancelAnnouncement clear the pop-out's region.
    useThreadPopoutStore.setState({ workingKey: null });
    cancelAnnouncement("thread-undo-notice");
    expect(spokenText(popout.document)).toEqual([]);

    // Closing a pop-out after its message was already spoken cleans up without re-announcing.
    useThreadPopoutStore.setState({ workingKey: popout.popout.key });
    announce("Opened in VS Code");
    vi.advanceTimersByTime(250);
    expect(spokenText(popout.document)).toEqual(["Opened in VS Code"]);
    popout.window.dispatchEvent(new Event("pagehide"));
    expect(popout.document.querySelectorAll('[aria-live="polite"]').length).toBe(0);
    vi.advanceTimersByTime(250);
    expect(spokenText(document)).toEqual([]);
  });

  it("hands off pending announcements to the main document when a pop-out closes before flush", () => {
    using _timers = fakeTimers();
    using _drain = { [Symbol.dispose]: () => vi.advanceTimersByTime(CLEAR_SPOKEN_AFTER_MS) };
    using popout = openTestPopout("env:thread-2");
    using _unfocused = vi.spyOn(popout.document, "hasFocus").mockReturnValue(false);
    useThreadPopoutStore.setState({ popouts: [popout.popout], workingKey: popout.popout.key });

    // Archive closes the pop-out inside the 250 ms settle window: pagehide removes pop-out
    // regions and preserves the pending announcement (with its source) for the main document.
    announce("Archived 1 thread, Ctrl+Z to undo", "thread-undo-notice");
    vi.advanceTimersByTime(50);
    popout.window.dispatchEvent(new Event("pagehide"));
    expect(popout.document.querySelectorAll('[aria-live="polite"]').length).toBe(0);

    vi.advanceTimersByTime(250);
    expect(spokenText(popout.document)).toEqual([]);
    expect(popout.document.querySelectorAll('[aria-live="polite"]').length).toBe(0);
    expect(spokenText(document)).toEqual(["Archived 1 thread, Ctrl+Z to undo"]);

    // Preserved source lets undo clear the handed-off announcement in the main document.
    cancelAnnouncement("thread-undo-notice");
    expect(spokenText(document)).toEqual([]);

    // Closing a pop-out without pagehide still flushes its pending announcement to the main
    // document, and subsequent announcements fall back to the main document too.
    using closedPopout = openTestPopout("env:thread-3");
    using _closedUnfocused = vi.spyOn(closedPopout.document, "hasFocus").mockReturnValue(false);
    useThreadPopoutStore.setState({
      popouts: [closedPopout.popout],
      workingKey: closedPopout.popout.key,
    });

    announce("Archived 1 thread, Ctrl+Z to undo", "thread-undo-notice");
    closedPopout.window.close();
    vi.advanceTimersByTime(250);
    expect(spokenText(document)).toEqual(["Archived 1 thread, Ctrl+Z to undo"]);

    announce("Pinned 1 thread");
    vi.advanceTimersByTime(250);
    expect(spokenText(document)).toEqual(["Pinned 1 thread"]);
  });

  it("prefers a focused pop-out over workingKey and supersedes same-source pending messages across windows", () => {
    using _timers = fakeTimers();
    using _drain = { [Symbol.dispose]: () => vi.advanceTimersByTime(CLEAR_SPOKEN_AFTER_MS) };
    using first = openTestPopout("env:thread-a");
    using second = openTestPopout("env:thread-b");
    using firstFocus = vi.spyOn(first.document, "hasFocus").mockReturnValue(true);
    using secondFocus = vi.spyOn(second.document, "hasFocus").mockReturnValue(false);
    useThreadPopoutStore.setState({
      popouts: [first.popout, second.popout],
      workingKey: first.popout.key,
    });

    announce("Settled 1 thread, Ctrl+Z to undo", "thread-undo-notice");
    firstFocus.mockReturnValue(false);
    secondFocus.mockReturnValue(true);
    announce("Settled 2 threads, Ctrl+Z to undo", "thread-undo-notice");
    vi.advanceTimersByTime(250);

    expect(spokenText(first.document)).toEqual([]);
    expect(spokenText(second.document)).toEqual(["Settled 2 threads, Ctrl+Z to undo"]);
    expect(spokenText(document)).toEqual([]);
  });
});
