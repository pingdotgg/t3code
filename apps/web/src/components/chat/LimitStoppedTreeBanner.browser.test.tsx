import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { limitStoppedTreeBannerItem } from "./LimitStoppedTreeBanner";
import type { LimitStoppedThread, LimitStoppedTree } from "./limitStoppedTree.logic";

const RESET_AT = "2026-11-20T12:00:00.000Z";

function stopped(id: string, state: LimitStoppedThread["state"] = "ready"): LimitStoppedThread {
  return {
    thread: makeThreadFixture({
      id: ThreadId.make(id),
      environmentId: EnvironmentId.make("env"),
      title: `Task ${id}`,
    }),
    runId: RunId.make(`run-${id}`),
    resetAt: RESET_AT,
    state,
  };
}

function tree(
  entries: LimitStoppedThread[],
  nextResumableAt: string | null = null,
): LimitStoppedTree {
  return {
    stopped: entries,
    ready: entries.filter((entry) => entry.state === "ready"),
    nextResumableAt,
  };
}

function Banner(props: {
  tree: LimitStoppedTree;
  arm: (entry: LimitStoppedThread) => Promise<void>;
}) {
  const item = limitStoppedTreeBannerItem({
    rootKey: "env:root",
    tree: props.tree,
    timestampFormat: "24-hour",
    arm: props.arm,
  });
  return <ComposerBannerStack items={item === null ? [] : [item]} />;
}

describe("LimitStoppedTreeBanner", () => {
  it("shows nothing when no thread in the tree hit a limit", async () => {
    await using screen = await render(<Banner tree={tree([])} arm={vi.fn()} />);
    expect(screen.container.textContent).toBe("");
  });

  it("explains a disabled Resume all while every limit is still active", async () => {
    const arm = vi.fn(async () => {});
    const future = "2099-01-01T12:00:00.000Z";
    await using screen = await render(
      <Banner tree={tree([stopped("a", "waiting"), stopped("b", "manual")], future)} arm={arm} />,
    );
    await expect.element(screen.getByText("2 threads stopped by usage limit")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Resume all" });
    await expect.element(screen.getByText(/^1 more can resume after /)).toBeInTheDocument();
    await expect.element(button).toHaveAttribute("aria-disabled", "true");
    await expect.element(button).toHaveAccessibleDescription(/^Available after /);
    // aria-disabled keeps it focusable, so keyboard users reach the explanation.
    (button.element() as HTMLElement).focus();
    expect(document.activeElement).toBe(button.element());
    await userEvent.keyboard("{Enter}");
    expect(arm).not.toHaveBeenCalled();
  });

  it("resumes each ready thread once, in order, even when double-clicked", async () => {
    const armed: string[] = [];
    const arm = vi.fn(async (entry: LimitStoppedThread) => {
      armed.push(entry.thread.id);
    });
    await using screen = await render(
      <Banner tree={tree([stopped("a"), stopped("b"), stopped("c", "scheduled")])} arm={arm} />,
    );
    await userEvent.dblClick(screen.getByRole("button", { name: "Resume all (2)" }));
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    await expect.element(screen.getByText("Queued 2 of 2")).toBeInTheDocument();
    expect(armed).toEqual(["a", "b"]);
    expect(screen.getByText("Queued 2 of 2").element().getAttribute("aria-live")).toBe("polite");
  });

  it("reports per-thread failures and keeps going", async () => {
    const arm = vi.fn(async (entry: LimitStoppedThread) => {
      if (entry.thread.id === "a") throw new Error("The provider limit changed.");
    });
    await using screen = await render(
      <Banner tree={tree([stopped("a"), stopped("b")])} arm={arm} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Resume all (2)" }));
    await expect.element(screen.getByText("Queued 1 of 2; 1 failed")).toBeInTheDocument();
    expect(arm).toHaveBeenCalledTimes(2);
  });

  it("stops before the next thread when cancelled", async () => {
    const arm = vi.fn(async () => {});
    await using screen = await render(
      <Banner tree={tree([stopped("a"), stopped("b"), stopped("c")])} arm={arm} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Resume all (3)" }));
    await expect.element(screen.getByText("Queued 1 of 3")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect
      .element(screen.getByText("Stopped after 1 of 3; those still resume"))
      .toBeInTheDocument();
    expect(arm).toHaveBeenCalledTimes(1);
  });
});
