import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { DiffStatLabel } from "./DiffStatLabel";

describe("DiffStatLabel", () => {
  it("rounds exact half-step line counts up in every unit", async () => {
    const counts = [1_149, 1_150, 1_151, 9_950, 1_150_000, 1_150_000_000];
    await using screen = await render(
      <>
        {counts.map((count) => (
          <DiffStatLabel key={count} additions={count} deletions={0} />
        ))}
      </>,
      { router: false },
    );
    const shown = [...screen.container.querySelectorAll(".text-diff-addition-foreground")].map(
      (node) => node.textContent,
    );
    expect(shown).toEqual(["+1.1k", "+1.2k", "+1.2k", "+10k", "+1.2m", "+1.2b"]);
  });
});
