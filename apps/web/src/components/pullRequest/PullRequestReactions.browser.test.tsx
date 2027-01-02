import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestReaction } from "@t3tools/contracts/pullRequest";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.send }));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: { setReaction: {} } }));

import { PullRequestReactionBar } from "./PullRequestReactions";

it("shows a reaction removed on the host after its toggle synced", async () => {
  state.send.mockReset();
  state.send.mockResolvedValue({ _tag: "Success", value: undefined });
  const others: PullRequestReaction = {
    content: "thumbs-up",
    count: 1,
    viewerHasReacted: false,
    actors: ["other"],
  };
  const ui = (reactions: ReadonlyArray<PullRequestReaction>) => (
    <PullRequestReactionBar
      environmentId={EnvironmentId.make("test")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      reactions={reactions}
      canReact={true}
      onRefresh={() => {}}
    />
  );
  await using screen = await render(ui([others]));
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 1", exact: true }));
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  await screen.rerender(ui([{ ...others, count: 2, viewerHasReacted: true }]));
  await screen.rerender(ui([others]));
  expect(screen.getByRole("button", { name: "thumbs up, 2", exact: true }).elements().length).toBe(
    0,
  );
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 1", exact: true }))
    .toHaveAttribute("aria-pressed", "false");
});

it("opens the picker on the first press of a bar that had none mounted", async () => {
  state.send.mockReset();
  state.send.mockResolvedValue({ _tag: "Success", value: undefined });
  await using screen = await render(
    <PullRequestReactionBar
      environmentId={EnvironmentId.make("test")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      reactions={[]}
      canReact={true}
      onRefresh={() => {}}
    />,
  );
  const add = screen.getByRole("button", { name: "Add a reaction", exact: true });
  await expect.element(add).not.toHaveAttribute("data-slot", "popover-trigger");
  await expect.element(add).toHaveAttribute("aria-haspopup", "dialog");
  await expect.element(add).toHaveAttribute("aria-expanded", "false");

  await userEvent.click(add);
  await expect.element(screen.getByRole("button", { name: "heart", exact: true })).toBeVisible();
  await expect.element(add).toHaveAttribute("aria-expanded", "true");
  await expect.element(add).toHaveAttribute("data-slot", "popover-trigger");
  await expect.element(add).toHaveAttribute("aria-haspopup", "dialog");

  await userEvent.keyboard("{Escape}");
  await expect.element(add).toHaveAttribute("aria-expanded", "false");
  await expect.element(add).toHaveFocus();

  await userEvent.click(add);
  await userEvent.click(screen.getByRole("button", { name: "heart", exact: true }));
  await expect
    .element(screen.getByRole("button", { name: "heart, 1", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  expect(state.send).toHaveBeenCalledOnce();
});
