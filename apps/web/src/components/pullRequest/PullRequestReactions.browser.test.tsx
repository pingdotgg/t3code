import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestReaction } from "@t3tools/contracts/pullRequest";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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

it("opens the picker on the first press and reacts to its own comment", async () => {
  state.send.mockReset();
  state.send.mockResolvedValue({ _tag: "Success", value: undefined });
  await using screen = await render(
    ["first", "second"].map((subjectId) => (
      <section key={subjectId} aria-label={subjectId}>
        <PullRequestReactionBar
          environmentId={EnvironmentId.make("test")}
          reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
          reactions={[{ content: "heart", count: 1, viewerHasReacted: true, actors: ["me"] }]}
          canReact={true}
          subjectId={subjectId}
          onRefresh={() => {}}
        />
      </section>
    )),
  );
  const addReaction = (comment: string) =>
    screen
      .getByRole("region", { name: comment, exact: true })
      .getByRole("button", { name: "Add a reaction", exact: true });
  const commentsWithPopover = () =>
    ["first", "second"].filter(
      (comment) => addReaction(comment).element().dataset.slot === "popover-trigger",
    );
  const choices = page.getByRole("dialog").getByRole("button");

  expect(commentsWithPopover(), "idle comments mount no popover").toEqual([]);
  await userEvent.click(addReaction("second"));
  await expect.element(choices.first()).toHaveFocus();
  expect(commentsWithPopover()).toEqual(["second"]);
  expect(
    choices.elements().map((choice) => [choice.ariaLabel, choice.ariaPressed === "true"]),
  ).toEqual([
    ["thumbs up", false],
    ["thumbs down", false],
    ["laugh", false],
    ["hooray", false],
    ["confused", false],
    ["heart", true],
    ["rocket", false],
    ["eyes", false],
  ]);
  await userEvent.click(choices.nth(6));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.send).toHaveBeenCalledExactlyOnceWith({
    environmentId: "test",
    input: {
      projectId: "project",
      repository: "owner/repo",
      number: 1,
      subjectId: "second",
      content: "rocket",
      reacted: true,
    },
  });

  // The first press swaps the button for the popover's own, so focus must survive the swap.
  addReaction("first").element().focus();
  let focusedAfterPress: Element | null = null;
  window.addEventListener("click", () => (focusedAfterPress = document.activeElement), {
    once: true,
  });
  for (const key of ["{Enter}", " "]) {
    await userEvent.keyboard(key);
    await expect.element(choices.first()).toHaveFocus();
    expect(focusedAfterPress).toBe(addReaction("first").element());
    await userEvent.keyboard("{Escape}");
    await expect.element(addReaction("first")).toHaveFocus();
  }
});
