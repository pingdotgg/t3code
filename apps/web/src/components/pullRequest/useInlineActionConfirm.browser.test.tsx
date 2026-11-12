import { fakeTimers, render } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";
import { commands, userEvent } from "vite-plus/test/browser";

import { PullRequestMergeControl } from "./PullRequestMergeControl";
import { useInlineActionConfirm } from "./useInlineActionConfirm";

function MergeButton({ scopeKey, onConfirm }: { scopeKey: string; onConfirm: () => void }) {
  const confirm = useInlineActionConfirm(scopeKey);
  return (
    <button type="button" {...confirm.props("merge", onConfirm)}>
      {confirm.isArmed("merge") ? "Confirm merge?" : "Merge"}
    </button>
  );
}

function pressEscape(): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  window.dispatchEvent(event);
  return event;
}

// userEvent.click advances fake timers in real time while Playwright waits, so a slow click
// can outlast the 3s disarm. A raw press where the arming click left the pointer takes no fake time.
async function clickAgain(): Promise<void> {
  await commands.pointerDown();
  await commands.pointerUp();
}

it("confirms on the second click and disarms on Escape", async () => {
  const onConfirm = vi.fn();
  await using screen = await render(<MergeButton scopeKey="a" onConfirm={onConfirm} />);
  // An armed action disarms after 3s, and a slow runner can take longer between two clicks.
  using _timers = fakeTimers();
  const button = screen.getByRole("button");

  await userEvent.click(button);
  await expect.element(button).toHaveTextContent("Confirm merge?");
  expect(pressEscape().defaultPrevented).toBe(true);
  await expect.element(button).toHaveTextContent("Merge");

  await userEvent.click(button);
  await clickAgain();
  expect(onConfirm).toHaveBeenCalledTimes(1);
  await expect.element(button).toHaveTextContent("Merge");
});

it("stops swallowing Escape once the scope changes", async () => {
  const onConfirm = vi.fn();
  await using screen = await render(<MergeButton scopeKey="a" onConfirm={onConfirm} />);
  const button = screen.getByRole("button");

  await userEvent.click(button);
  await expect.element(button).toHaveTextContent("Confirm merge?");
  await screen.rerender(<MergeButton scopeKey="b" onConfirm={onConfirm} />);
  await expect.element(button).toHaveTextContent("Merge");
  expect(pressEscape().defaultPrevented).toBe(false);

  await screen.rerender(<MergeButton scopeKey="a" onConfirm={onConfirm} />);
  await expect.element(button).toHaveTextContent("Merge");
});

it.each(["merge", "enable-auto-merge"] as const)(
  "keeps a blocked %s action reachable without arming or performing it",
  async (primaryAction) => {
    const perform = vi.fn(async (_action: string, _method?: string) => true);
    const { PullRequestPrimaryAction } = await import("./PullRequestDetailActions");
    const control = (mergeBlockedReason: string | null) => (
      <PullRequestPrimaryAction
        primaryAction={primaryAction}
        autoMergeArmed={false}
        armedAutoMergeLabel="Auto-merge enabled"
        statePresentation={null}
        pendingAction={null}
        perform={perform}
        resolveConflicts={null}
        mergeControl={(autoMerge) => (
          <PullRequestMergeControl
            label={autoMerge ? "Auto-merge (squash)" : "Squash and merge"}
            methodLabel="Squash and merge"
            baseBranch="main"
            autoMerge={autoMerge}
            canAdminOverride={false}
            pending={false}
            blockedReason={mergeBlockedReason}
            onConfirm={() => perform(primaryAction, "squash")}
          />
        )}
      />
    );
    await using screen = await render(control("Checking stack membership…"));
    using _timers = fakeTimers();
    const button = screen.getByRole("button");
    await userEvent.tab();
    await expect.element(button).toHaveFocus();
    await userEvent.keyboard("{Enter}{Enter} ");
    expect(perform).not.toHaveBeenCalled();
    await expect.element(button).toHaveAccessibleDescription("Checking stack membership…");
    await screen.rerender(control(null));
    await userEvent.click(button);
    expect(perform).not.toHaveBeenCalled();
    await clickAgain();
    expect(perform).toHaveBeenCalledExactlyOnceWith(primaryAction, "squash");
  },
);
