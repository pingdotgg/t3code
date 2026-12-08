import "~/index.css";
import { useState } from "react";
import { it, expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SidebarContent } from "../../components/ui/sidebar";
import { WorkstreamColumns } from "./Layout";
function HiddenThreads() {
  const [hidden, setHidden] = useState(false);
  return (
    <div style={{ display: "flex", flexDirection: "column", height: 300, width: 400 }}>
      <button onClick={() => setHidden((h) => !h)}>Switch view</button>
      <div className={hidden ? "hidden" : "contents"}>
        <SidebarContent fixedHeader={<div>Threads header</div>}>
          {Array.from({ length: 80 }, (_, i) => (
            <div key={i} style={{ height: 32, flexShrink: 0 }}>
              {i}
            </div>
          ))}
        </SidebarContent>
      </div>
    </div>
  );
}
it("keeps the Threads scroll position when its wrapper is hidden and restored", async () => {
  await using screen = await render(<HiddenThreads />);
  const viewport = screen.container.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  )!;
  viewport.scrollTop = 600;
  expect(viewport.scrollTop).toBe(600);
  await page.getByRole("button", { name: "Switch view" }).click();
  await page.getByRole("button", { name: "Switch view" }).click();
  expect(viewport.scrollTop).toBe(600);
});
it("uses one column without overflow at 430px", async () => {
  await page.viewport(430, 900);
  await using screen = await render(
    <div style={{ width: 430, padding: 12, boxSizing: "border-box" }}>
      <WorkstreamColumns>
        <section className="min-w-0 wrap-anywhere">
          <h2>To pick it back up</h2>
          {"A-long-thread-title".repeat(20)}
        </section>
        <section className="min-w-0">
          <h2>Message a thread</h2>
          <textarea className="w-full min-w-0" />
        </section>
      </WorkstreamColumns>
    </div>,
  );
  const columns = screen.container.querySelector<HTMLElement>(".grid")!;
  expect(getComputedStyle(columns).gridTemplateColumns.split(" ")).toHaveLength(1);
  expect(columns.scrollWidth).toBeLessThanOrEqual(406);
  const [left, right] = [...columns.children].map((el) => el.getBoundingClientRect());
  expect(right!.top).toBeGreaterThanOrEqual(left!.bottom);
});
