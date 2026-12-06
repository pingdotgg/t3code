import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { MiddleTruncate } from "./middle-truncate";

import "~/index.css";

const narrow = (value: string) => (
  <div style={{ width: 80 }}>
    <MiddleTruncate value={value} className="w-full" />
  </div>
);

describe("MiddleTruncate", () => {
  it.each([
    ["t3/investigate-release-build-times", "ltr"],
    ["ענף/תיקון-בניית-השחרור-האיטית", "rtl"],
  ] as const)("cuts %j at the head's end inside an RTL row", async (value, direction) => {
    await using screen = await render(<div dir="rtl">{narrow(value)}</div>);
    const [head, tail] = [
      ...screen.container.querySelectorAll<HTMLElement>("[title] > span > span"),
    ];
    await expect.poll(() => head?.hasAttribute("data-overflow")).toBe(true);
    const headBox = head!.getBoundingClientRect();
    const tailBox = tail!.getBoundingClientRect();

    if (direction === "ltr") expect(headBox.left).toBeLessThan(tailBox.left);
    else expect(headBox.left).toBeGreaterThan(tailBox.left);
  });
});
