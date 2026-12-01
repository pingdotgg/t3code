import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { MiddleTruncate } from "./middle-truncate";

import "~/index.css";

const narrow = (value: string) => (
  <div style={{ width: 80 }}>
    <MiddleTruncate value={value} className="w-full" />
  </div>
);

describe("MiddleTruncate", () => {
  it("does not clip a short value that replaces a truncated one", async () => {
    await using screen = await render(narrow("t3/investigate-release-build-times"));
    const label = () => screen.container.querySelector("[title] > span");
    await expect.poll(() => label()?.hasAttribute("data-overflow")).toBe(true);

    await screen.rerender(narrow("main"));

    expect(label()).toHaveTextContent("main");
    expect(label()).not.toHaveAttribute("data-overflow");
    expect(label()).toHaveStyle({ clipPath: "none" });
  });

  it("fits every head mounted in the same commit", async () => {
    const values = ["t3/investigate-release-build-times", "t3/remove-stale-worktree-branches"];
    await using screen = await render(
      <>
        {values.map((value) => (
          <div key={value}>{narrow(value)}</div>
        ))}
      </>,
    );
    const heads = () => [
      ...screen.container.querySelectorAll<HTMLElement>("[title] > span:first-child"),
    ];

    await vi.waitFor(() =>
      expect(heads().filter((head) => head.hasAttribute("data-overflow"))).toHaveLength(2),
    );
  });

  it("shows the branch prefix when the final grapheme cannot fit", async () => {
    const tail = `${"👩‍".repeat(30)}💻`;
    const value = `feature/abcdefghijklmnop${tail}`;
    const label = (width: number) => (
      <div style={{ width }}>
        <MiddleTruncate value={value} className="w-full" data-testid="branch-label" />
      </div>
    );
    await using screen = await render(label(80));
    const visibleParts = () =>
      [...screen.getByTestId("branch-label").element().querySelectorAll("span")]
        .filter(
          (part) =>
            part.childElementCount === 0 &&
            part.getBoundingClientRect().width > 0 &&
            getComputedStyle(part).visibility === "visible",
        )
        .map((part) => part.textContent);

    await expect.poll(() => visibleParts().some((part) => part?.startsWith("feature/"))).toBe(true);

    await screen.rerender(label(1000));

    await expect.poll(visibleParts).toContain(tail);
  });

  it.each([
    ["Fix the sidebar", 7],
    ["report\u2003\u2003draft.txt", 9],
  ])("renders %j split as wide as whole", async (value, tail) => {
    await using screen = await render(
      <div>
        <MiddleTruncate value={value} tail={tail} data-testid="split" />
        <span data-testid="whole" className="whitespace-nowrap">
          {value}
        </span>
      </div>,
    );
    const width = (id: string) => screen.getByTestId(id).element().getBoundingClientRect().width;

    expect(width("split")).toBeCloseTo(width("whole"), 0);
  });

  it("keeps the raw value's tail when collapsing its spaces", async () => {
    await using screen = await render(<MiddleTruncate value={"longprefix a  b.txt"} />);

    expect(screen.container.querySelector("[title] > span:nth-child(2)")?.textContent).toBe(
      "x a b.txt",
    );
  });
});
