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
  });

  it("routes explicit document announcements, cleans up on pagehide, and falls back when a pop-out is closed", () => {
    using _timers = fakeTimers();
    using _drain = { [Symbol.dispose]: () => vi.advanceTimersByTime(CLEAR_SPOKEN_AFTER_MS) };
    using popout = openTestPopout("env:thread-2");
    useThreadPopoutStore.setState({ popouts: [popout.popout], workingKey: null });

    announce("Opened in VS Code", "open-in", popout.document);
    vi.advanceTimersByTime(250);
    expect(spokenText(popout.document)).toEqual(["Opened in VS Code"]);
    expect(spokenText(document)).toEqual([]);
    expect(popout.document.querySelectorAll('[aria-live="polite"]').length).toBe(2);

    // Queue another message then fire pagehide before flush; regions and timers are cleaned up.
    announce("Pending before close", "pending-close", popout.document);
    popout.window.dispatchEvent(new Event("pagehide"));
    expect(popout.document.querySelectorAll('[aria-live="polite"]').length).toBe(0);
    vi.advanceTimersByTime(250);
    expect(spokenText(popout.document)).toEqual([]);

    // Re-attaching and firing unload also disposes regions and pending timers.
    announce("Pending before unload", "pending-unload", popout.document);
    popout.window.dispatchEvent(new Event("unload"));
    expect(popout.document.querySelectorAll('[aria-live="polite"]').length).toBe(0);
    vi.advanceTimersByTime(250);
    expect(spokenText(popout.document)).toEqual([]);

    // A closed pop-out drops explicit-doc calls and falls back to the main document when workingKey.
    useThreadPopoutStore.setState({ popouts: [popout.popout], workingKey: popout.popout.key });
    popout.window.close();
    announce("Dropped for closed pop-out", undefined, popout.document);
    vi.advanceTimersByTime(250);
    expect(spokenText(document)).toEqual([]);

    announce("Pinned 1 thread");
    vi.advanceTimersByTime(250);
    expect(spokenText(document)).toEqual(["Pinned 1 thread"]);
  });

  it("prefers a focused pop-out over workingKey and supersedes same-source pending messages across windows", () => {
    using _timers = fakeTimers();
    using _drain = { [Symbol.dispose]: () => vi.advanceTimersByTime(CLEAR_SPOKEN_AFTER_MS) };
    using first = openTestPopout("env:thread-a");
    using second = openTestPopout("env:thread-b");
    using _firstFocus = vi.spyOn(first.document, "hasFocus").mockReturnValue(false);
    using _secondFocus = vi.spyOn(second.document, "hasFocus").mockReturnValue(true);
    useThreadPopoutStore.setState({
      popouts: [first.popout, second.popout],
      workingKey: first.popout.key,
    });

    announce("Settled 1 thread, Ctrl+Z to undo", "thread-undo-notice", first.document);
    announce("Settled 2 threads, Ctrl+Z to undo", "thread-undo-notice");
    vi.advanceTimersByTime(250);

    expect(spokenText(first.document)).toEqual([]);
    expect(spokenText(second.document)).toEqual(["Settled 2 threads, Ctrl+Z to undo"]);
    expect(spokenText(document)).toEqual([]);
  });
});
