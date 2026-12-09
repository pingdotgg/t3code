import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import { announce } from "./announce";

function spokenText() {
  return Array.from(document.querySelectorAll('[aria-live="polite"]'), (region) =>
    region.textContent?.trim(),
  ).filter(Boolean);
}

describe("announce", () => {
  it("waits for focus to settle, then speaks waiting messages together", () => {
    using _timers = fakeTimers();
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
});
