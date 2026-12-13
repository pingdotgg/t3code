import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import UiComposition from "~/components/chat/UiComposition";

import { cardSnapshot } from "./cardSnapshot";

function select(element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range;
}

function card(source: string) {
  return render(
    <section data-citation-kind="card" style={{ width: 540 }}>
      <UiComposition
        draftKey="snapshot"
        readOnly
        result={null}
        onAnswer={vi.fn()}
        view={{ type: "composition", title: "Data", mode: "display", source }}
      />
    </section>,
  );
}

it("captures the rendered plot with a marked value", async () => {
  await using screen = await card(
    'root = Stack([BarChart(["Mar", "Apr"], [Series("Orders", [23, 32])])])',
  );
  await screen.getByText("Details").click();
  await expect.element(screen.getByText("Apr: Orders: 32")).toBeVisible();
  await expect.poll(() => screen.container.querySelectorAll("svg path").length).toBeGreaterThan(0);
  const root = screen.container;
  const bar = await vi.waitFor(() => {
    const path = [...root.querySelectorAll<SVGPathElement>("svg path")].find(
      (p) =>
        p.getBoundingClientRect().height > 20 &&
        p.getBoundingClientRect().width > 8 &&
        getComputedStyle(p).fill !== "none",
    );
    if (!path) throw new Error("No painted bar");
    return path;
  });
  // Sample a distinctive color at the original plotted location, not just a PNG signature.
  bar.style.transition = "none";
  bar.style.fillOpacity = "1";
  bar.style.opacity = "1";
  bar.style.fill = "rgb(19, 113, 211)";
  const frame = bar.closest("[data-citation-region]")!.firstElementChild!.getBoundingClientRect();
  const rect = bar.getBoundingClientRect();
  const snapshot = cardSnapshot(root, select(screen.getByText("Apr: Orders: 32").element()));
  if (!snapshot || !("image" in snapshot)) throw new Error("Expected a chart image");
  expect(snapshot.image).toMatch(/^data:image\/png;base64,/);
  expect(snapshot.image.length).toBeLessThanOrEqual(2097152);
  const image = new Image();
  image.src = snapshot.image;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(image, 0, 0);
  const scale = image.width / frame.width;
  const pixel = (x: number, y: number) => Array.from(ctx.getImageData(x, y, 1, 1).data);
  // OpenUI paints a 30% white line down the center of the bar.
  const left = (rect.left - frame.left) * scale;
  const midY = (rect.top - frame.top + rect.height / 2) * scale;
  expect(pixel(left + (rect.width * scale) / 4, midY)).toEqual([19, 113, 211, 255]);
  expect(pixel(left + (rect.width * scale) / 2, midY)).toEqual([90, 156, 224, 255]);
  expect(snapshot.focusY).toBeGreaterThan(0);
  expect(snapshot.focusY).toBeLessThan(1);
  const [red, green, blue] = pixel(2, snapshot.focusY * image.height);
  expect(red).toBeGreaterThan(blue!);
  expect(green).toBeGreaterThan(blue!);
});

it("keeps table headings and the selected cell", async () => {
  await using screen = await card(
    'root = Stack([Table([Col("Stage", ["Canary", "Stable"]), Col("Count", [4, 12], "number")])])',
  );
  await screen.getByText("Details").click();
  await expect.element(screen.getByText("Stable", { exact: true })).toBeVisible();
  const stage = screen.getByText("Stable", { exact: true }).element();
  const partial = document.createRange();
  partial.setStart(stage.firstChild!, 1);
  partial.setEnd(stage.firstChild!, 4);
  expect(cardSnapshot(screen.container, partial)).toBeNull();
  const across = select(stage);
  across.setEndAfter(screen.getByText("12", { exact: true }).element());
  expect(cardSnapshot(screen.container, across)).toBeNull();
  const expected = {
    table: [
      ["Stage", "Count"],
      ["Canary", "4"],
      ["Stable", "12"],
    ],
    selectedRow: 2,
    selectedColumn: 1,
  };
  for (const label of ["12", "2: Count: 12"]) {
    const cell = screen.getByText(label, { exact: true });
    await expect.element(cell).toBeVisible();
    expect(cardSnapshot(screen.container, select(cell.element()))).toEqual(expected);
  }
  const detail = screen.getByText("2: Count: 12").element();
  const fragment = select(detail);
  fragment.setEnd(detail.firstChild!, 3);
  expect(cardSnapshot(screen.container, fragment)).toBeNull();
  expect(
    cardSnapshot(screen.container, select(screen.getByText("Stage", { exact: true }).element())),
  ).toEqual({ ...expected, selectedRow: 0, selectedColumn: 0 });
});

it("defers ordinary cards to the text snapshot", async () => {
  await using screen = await card('root = Stack([TextContent("Summary")])');
  const label = screen.getByText("Summary");
  await expect.element(label).toBeVisible();
  expect(cardSnapshot(screen.container, select(label.element()))).toBeNull();
});

it("keeps the row from Details even when it is on another table page", async () => {
  await using screen = await card(
    'root = Stack([Table([Col("Rank", [1,2,3,4,5,6,7,8,9,10,11,12]), Col("Code", [1,2,3,4,5,6,7,8,9,10,31,32])])])',
  );
  await screen.getByText("Details").click();
  const label = screen.getByText("12: Code: 32");
  await expect.element(label).toBeInTheDocument();
  expect(cardSnapshot(screen.container, select(label.element()))).toEqual({
    table: [
      ["Rank", "Code"],
      ["10", "10"],
      ["11", "31"],
      ["12", "32"],
    ],
    selectedRow: 3,
    selectedColumn: 1,
  });
});
