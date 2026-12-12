import "~/index.css";
import { EnvironmentId, ProjectId, type PullRequestReaction } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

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

it("marks the viewer's reactions in Windows contrast themes", async () => {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value: "active" }],
  });
  try {
    await using screen = await render(
      <PullRequestReactionBar
        environmentId={EnvironmentId.make("test")}
        reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
        reactions={[
          { content: "thumbs-up", count: 1, viewerHasReacted: true, actors: ["me"] },
          { content: "heart", count: 1, viewerHasReacted: false, actors: ["other"] },
        ]}
        canReact={true}
        onRefresh={() => {}}
      />,
    );
    // Forced colors keep a background's alpha but paint it in Canvas, so a faint Canvas
    // fill over the Canvas page looks the same as any other: compare without alpha.
    const mark = (element: Element) => {
      const style = getComputedStyle(element);
      const opaque = style.backgroundColor.replace(/^rgba?\(([^,]+,[^,]+,[^,)]+).*$/, "rgb($1)");
      return [opaque, style.borderColor, style.outlineStyle].join(" ");
    };
    const mine = screen.getByRole("button", { name: "thumbs up, 1", exact: true });
    const theirs = screen.getByRole("button", { name: "heart, 1", exact: true });
    expect(mark(mine.element())).not.toBe(mark(theirs.element()));

    await userEvent.click(screen.getByRole("button", { name: "Add a reaction" }));
    const pickedMine = screen.getByRole("button", { name: "thumbs up", exact: true });
    const pickedNone = screen.getByRole("button", { name: "laugh", exact: true });
    await expect.element(pickedMine).toHaveAttribute("aria-pressed", "true");
    expect(mark(pickedMine.element())).not.toBe(mark(pickedNone.element()));
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});
