import { EnvironmentId, ThreadId, type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig, isMacPlatform } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { setRecentThreadSwitcherOpen } from "./recentThreads/recentThreadVisitsStore";
import {
  THREAD_JUMP_HINT_SHOW_DELAY_MS,
  useSnoozeWakeClock,
  useThreadJumpHintsVisible,
} from "./Sidebar.logic";

const MOUNTED_AT_MS = Date.parse("2026-10-24T08:00:00.000Z");

function WakeClock(props: { readonly threads: ReadonlyArray<{ readonly snoozedUntil: string }> }) {
  return <output>{useSnoozeWakeClock(props.threads)}</output>;
}

describe("useSnoozeWakeClock", () => {
  it("settles in one step when many distinct wakes passed during a sleep", async () => {
    using now = vi.spyOn(Date, "now").mockReturnValue(MOUNTED_AT_MS);
    // More distinct wakes than React's 25 render-phase re-render limit.
    const threads = Array.from({ length: 40 }, (_, index) => ({
      snoozedUntil: new Date(MOUNTED_AT_MS + 1 + index * 60_000).toISOString(),
    }));
    await using screen = await render(<WakeClock threads={threads} />, {
      // A bare hook host; nothing here links or navigates.
      router: false,
    });
    await expect.element(screen.getByRole("status")).toHaveTextContent(String(MOUNTED_AT_MS));

    // The machine resumes after every wake has passed; the first wake's timer fires late.
    const resumedAtMs = MOUNTED_AT_MS + 24 * 60 * 60_000;
    now.mockReturnValue(resumedAtMs);

    // The clock lands on the last elapsed wake, so every woken thread has left the shelf.
    const lastWakeMs = MOUNTED_AT_MS + 1 + 39 * 60_000;
    await expect.element(screen.getByRole("status")).toHaveTextContent(String(lastWakeMs));
  });
});

const ROUTE_THREAD_REF = {
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("thread-1"),
};

function JumpHints(props: { readonly keybindings: ResolvedKeybindingsConfig }) {
  const shown = useThreadJumpHintsVisible(props.keybindings, ROUTE_THREAD_REF);
  return <output>{shown ? "shown" : "hidden"}</output>;
}

it("returns when the recent threads switcher closes while the modifier is still held", async () => {
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
  ]);
  const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  await using screen = await render(<JumpHints keybindings={keybindings} />, {
    // A bare hook host; nothing here links or navigates.
    router: false,
  });
  using _timers = fakeTimers();
  const output = screen.getByRole("status");

  await userEvent.keyboard(`{${modifier}>}`);
  await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
  await expect.element(output).toHaveTextContent("shown");
  await act(() => setRecentThreadSwitcherOpen(true));
  await expect.element(output).toHaveTextContent("hidden");
  await act(() => setRecentThreadSwitcherOpen(false));
  await expect.element(output).toHaveTextContent("shown");
  await userEvent.keyboard(`{/${modifier}}`);
});
