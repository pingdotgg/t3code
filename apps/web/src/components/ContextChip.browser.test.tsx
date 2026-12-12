import { describe, expect, it } from "vite-plus/test";
import "~/index.css";
import { render } from "../../test/render";
import { ContextChip, ContextChipLabel } from "./ContextChip";

describe("ContextChip", () => {
  it("uses the theme's note accent for a note chip", async () => {
    const container = document.createElement("div");
    container.style.setProperty("--context-chip-note", "#7a5a00");
    await using screen = await render(
      <ContextChip kind="note">
        <ContextChipLabel>Release notes</ContextChipLabel>
      </ContextChip>,
      { container },
    );
    const label = screen.getByText("Release notes", { exact: true }).element();
    expect(getComputedStyle(label).color).toBe("rgb(122, 90, 0)");
  });
});
