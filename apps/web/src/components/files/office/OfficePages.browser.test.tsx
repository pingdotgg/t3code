import { createElement } from "react";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../../test/render";
import { OfficePages } from "./OfficePages";

const pages = Array.from({ length: 60 }, () => ({ width: 600, height: 800 }));

async function open(positionKey: string) {
  const container = document.createElement("div");
  Object.assign(container.style, { display: "flex", width: "500px", height: "400px" });
  const screen = await render(
    createElement(OfficePages, {
      pages,
      paint: () => Promise.resolve(),
      kind: "page",
      onError: vi.fn(),
      positionKey,
    }),
    { container },
  );
  const scroller = container.querySelector<HTMLDivElement>("[data-office-pages]")!;
  return { screen, scroller };
}

async function readTo(positionKey: string, page: number, offset: number) {
  const { screen, scroller } = await open(positionKey);
  await vi.waitFor(() => expect(screen.getByRole("group", { name: "Page 60" })).toBeTruthy());
  const row = screen.getByRole("group", { name: `Page ${page}` }).element() as HTMLElement;
  scroller.scrollTop = row.offsetTop + offset;
  scroller.dispatchEvent(new Event("scroll"));
  const top = scroller.scrollTop;
  await screen[Symbol.asyncDispose]();
  return top;
}

it("reopens each document at the page and offset its reader left", async () => {
  const alpha = await readTo("alpha", 41, 100);
  const beta = await readTo("beta", 21, 100);
  // Past the bottom of the first 56 mounted pages, so the restore has to wait for the last batch.
  const gamma = await readTo("gamma", 56, 450);
  expect(alpha).toBeGreaterThan(beta);
  expect(gamma).toBeGreaterThan(alpha);

  for (const [key, top] of [
    ["alpha", alpha],
    ["beta", beta],
    ["gamma", gamma],
    ["alpha", alpha],
  ] as const) {
    const { screen, scroller } = await open(key);
    await using _screen = screen;
    await vi.waitFor(() => expect(Math.abs(scroller.scrollTop - top)).toBeLessThan(2));
  }
});
