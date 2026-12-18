import { EnvironmentId, ProjectId, type PullRequestReaction } from "@t3tools/contracts";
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

it("keeps both reactions when two toggles happen before re-rendering", async () => {
  state.send.mockReset();
  const resolvers: Array<(value: { _tag: "Success"; value: undefined }) => void> = [];
  state.send.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolvers.push(resolve);
      }),
  );
  const thumbsUp: PullRequestReaction = {
    content: "thumbs-up",
    count: 1,
    viewerHasReacted: false,
    actors: ["other"],
  };
  const heart: PullRequestReaction = {
    content: "heart",
    count: 1,
    viewerHasReacted: false,
    actors: ["other"],
  };
  await using screen = await render(
    <PullRequestReactionBar
      environmentId={EnvironmentId.make("test")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      reactions={[thumbsUp, heart]}
      canReact={true}
      onRefresh={() => {}}
    />,
  );
  const thumbsUpButton = screen
    .getByRole("button", { name: "thumbs up, 1", exact: true })
    .element();
  const heartButton = screen.getByRole("button", { name: "heart, 1", exact: true }).element();
  if (
    !(thumbsUpButton instanceof HTMLButtonElement) ||
    !(heartButton instanceof HTMLButtonElement)
  ) {
    throw new Error("Expected reaction buttons to be HTMLButtonElements");
  }
  thumbsUpButton.click();
  heartButton.click();

  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(screen.getByRole("button", { name: "heart, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  expect(resolvers).toHaveLength(2);
  for (const resolve of resolvers) {
    resolve({ _tag: "Success", value: undefined });
  }
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(screen.getByRole("button", { name: "heart, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
});

it("keeps a saved reaction pressed when a stale poll adds another reaction", async () => {
  state.send.mockReset();
  state.send.mockResolvedValue({ _tag: "Success", value: undefined });
  const thumbsUp: PullRequestReaction = {
    content: "thumbs-up",
    count: 1,
    viewerHasReacted: false,
    actors: ["other"],
  };
  const heart: PullRequestReaction = {
    content: "heart",
    count: 1,
    viewerHasReacted: false,
    actors: ["someone-else"],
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
  await using screen = await render(ui([thumbsUp]));
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 1", exact: true }));
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  // Wait for the resolved RPC microtask to mark the pending entry as saved.
  await Promise.resolve();
  await Promise.resolve();

  // Stale poll brings another user's heart reaction before our thumbs-up appears.
  await screen.rerender(ui([thumbsUp, heart]));
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(screen.getByRole("button", { name: "heart, 1", exact: true }))
    .toHaveAttribute("aria-pressed", "false");

  // Fresh poll includes our thumbs-up, clearing the pending entry.
  await screen.rerender(ui([{ ...thumbsUp, count: 2, viewerHasReacted: true }, heart]));
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  // Subsequent external removal is reflected immediately.
  await screen.rerender(ui([thumbsUp, heart]));
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 1", exact: true }))
    .toHaveAttribute("aria-pressed", "false");
});
