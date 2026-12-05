import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { AgentPresenceStrip } from "./AgentPresenceStrip";
import { derivePresenceState, type PresenceInput } from "./presenceState";

const working = (overrides: Partial<PresenceInput> = {}): PresenceInput => ({
  status: "working",
  editedFileCount: 3,
  worktreeLabel: "t3/feature",
  turnNumber: 2,
  approvalCount: 0,
  userInputCount: 0,
  interruptible: true,
  ...overrides,
});

it("shows working scope, turn, steer hint and an interrupt action", async () => {
  const onInterrupt = vi.fn();
  await using screen = await render(
    <AgentPresenceStrip state={derivePresenceState(working())} onInterrupt={onInterrupt} />,
  );

  const strip = screen.container.querySelector('[data-agent-presence="working"]');
  expect(strip?.textContent).toContain("Working");
  expect(strip?.textContent).toContain("editing 3 files");
  expect(strip?.textContent).toContain("in worktree t3/feature");
  expect(strip?.textContent).toContain("turn 2");
  expect(strip?.textContent).toContain("You can type to steer the agent or queue");

  await userEvent.click(page.getByRole("button", { name: "Interrupt" }));
  expect(onInterrupt).toHaveBeenCalledOnce();
});

it("omits the interrupt action when the run cannot be interrupted", async () => {
  await using _screen = await render(
    <AgentPresenceStrip state={derivePresenceState(working({ interruptible: false }))} />,
  );

  expect(page.getByRole("button", { name: "Interrupt" })).not.toBeInTheDocument();
});

it("shows approval count and a one-click jump instead of the steer hint while waiting", async () => {
  const onJump = vi.fn();
  await using screen = await render(
    <AgentPresenceStrip
      state={derivePresenceState(working({ approvalCount: 2 }))}
      onJumpToApproval={onJump}
    />,
  );

  const strip = screen.container.querySelector('[data-agent-presence="waiting"]');
  expect(strip?.textContent).toContain("Waiting on you");
  expect(strip?.textContent).toContain("2 approvals");
  expect(strip?.textContent).not.toContain("You can type to steer");

  await userEvent.click(page.getByRole("button", { name: "Jump to approvals" }));
  expect(onJump).toHaveBeenCalledOnce();
});

it("renders idle without actions or a steer hint", async () => {
  await using screen = await render(
    <AgentPresenceStrip
      state={derivePresenceState(working({ status: "idle" }))}
      onInterrupt={vi.fn()}
      onJumpToApproval={vi.fn()}
    />,
  );

  const strip = screen.container.querySelector('[data-agent-presence="idle"]');
  expect(strip?.textContent).toContain("Idle");
  expect(page.getByRole("button", { name: "Interrupt" })).not.toBeInTheDocument();
  expect(page.getByRole("button", { name: /Jump to/ })).not.toBeInTheDocument();
});
