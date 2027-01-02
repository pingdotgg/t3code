import { createPortal } from "react-dom";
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

    expect(screen.container.querySelector("[title] > span:last-child")?.textContent).toBe(
      "x a b.txt",
    );
  });

  it("truncates and clips cleanly when portaled into another window", async () => {
    const iframe = document.createElement("iframe");
    iframe.style.width = "300px";
    iframe.style.height = "120px";
    document.body.append(iframe);
    try {
      const childDoc = iframe.contentDocument!;
      const style = childDoc.createElement("style");
      style.textContent = `
        * { box-sizing: border-box; font-family: sans-serif; font-size: 14px; }
        [title] { display: inline-flex; min-width: 0; max-width: 100%; overflow: hidden; white-space: nowrap; }
        [title] > span:first-child { min-width: 0; overflow: hidden; white-space: pre; }
        [title] > span:last-child { flex-shrink: 0; white-space: pre; }
      `;
      childDoc.head.append(style);
      const host = childDoc.createElement("div");
      childDoc.body.append(host);

      await using _screen = await render(
        createPortal(
          <div style={{ width: 80 }}>
            <MiddleTruncate value="t3/investigate-release-build-times" className="w-full" />
          </div>,
          host,
        ),
      );
      const head = () => host.querySelector<HTMLElement>("[title] > span:first-child");
      await expect.poll(() => head()?.hasAttribute("data-overflow")).toBe(true);
      await expect.poll(() => head()?.style.clipPath ?? "").toContain("inset(");
    } finally {
      iframe.remove();
    }
  });
});
