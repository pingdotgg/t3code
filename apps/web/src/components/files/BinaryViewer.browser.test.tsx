import JSZip from "jszip";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import BinaryViewer from "./BinaryViewer";

it.each(["", "reports/"])("returns to the same archive list position in %s", async (folder) => {
  const zip = new JSZip();
  for (let i = 0; i < 80; i += 1) {
    zip.file(`${folder}note-${String(i).padStart(2, "0")}.txt`, "memo");
  }
  zip.file(`${folder}summary.txt`, "quarterly totals");
  const src = URL.createObjectURL(await zip.generateAsync({ type: "blob" }));
  const container = document.createElement("div");
  Object.assign(container.style, { display: "flex", flexDirection: "column", height: "260px" });
  try {
    await using screen = await render(
      <BinaryViewer src={src} name="reports.zip" kind="archive" />,
      { container },
    );
    if (folder) await screen.getByRole("button", { name: "reports", exact: true }).click();
    const list = () =>
      screen.getByRole("table", { name: "Archive entries" }).element().parentElement!;
    const summary = screen.getByRole("button", { name: "summary.txt", exact: true });
    await expect.element(summary).toBeVisible();
    list().scrollTop = list().scrollHeight;
    const before = list().scrollTop;
    expect(before).toBeGreaterThan(1_000);
    await summary.click();
    await vi.waitFor(() =>
      expect(
        container.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-content]")
          ?.textContent,
      ).toContain("quarterly totals"),
    );
    await expect.element(summary).not.toBeInTheDocument();
    const back = screen.getByRole("button", { name: "Back to archive" });
    await expect.element(back).toHaveFocus();
    await back.click();
    await expect.element(summary).toBeVisible();
    expect(list().scrollTop).toBe(before);
    if (folder)
      await expect.element(screen.getByRole("button", { name: "Parent folder" })).toHaveFocus();
    else expect(document.activeElement).toBe(list());
  } finally {
    URL.revokeObjectURL(src);
  }
});
