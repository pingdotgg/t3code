import { EnvironmentId, ProjectId, type PullRequestReaction } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.send }));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: { setReaction: {} } }));

import { PullRequestReactionBar } from "./PullRequestReactions";

it("keeps the latest reaction choice when an older toggle fails", async () => {
  state.send.mockReset();
  let failFirst = () => {};
  let finishLater = () => {};
  state.send
    .mockReturnValueOnce(new Promise((resolve) => (failFirst = () => resolve({ _tag: "Failure" }))))
    .mockReturnValue(
      new Promise(
        (resolve) => (finishLater = () => resolve({ _tag: "Success", value: undefined })),
      ),
    );
  await using screen = await render(
    <PullRequestReactionBar
      environmentId={EnvironmentId.make("test")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      reactions={[{ content: "thumbs-up", count: 1, viewerHasReacted: false, actors: ["other"] }]}
      canReact={true}
      onRefresh={() => {}}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 1", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 2", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 1", exact: true }));
  const latest = screen.getByRole("button", { name: "thumbs up, 2", exact: true });
  await expect.element(latest).toHaveAttribute("aria-pressed", "true");

  await act(() => failFirst());
  await expect.element(latest).toHaveAttribute("aria-pressed", "true");
  await act(() => finishLater());
});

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

it("keeps an unsaved toggle through an unrelated reaction coming and going", async () => {
  state.send.mockReset();
  let finish = () => {};
  state.send.mockReturnValue(
    new Promise((resolve) => (finish = () => resolve({ _tag: "Success", value: undefined }))),
  );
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

  await screen.rerender(
    ui([others, { content: "heart", count: 1, viewerHasReacted: false, actors: ["other"] }]),
  );
  await screen.rerender(ui([others]));
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await act(() => finish());
});
