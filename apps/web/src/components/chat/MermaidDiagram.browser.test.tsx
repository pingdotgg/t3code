import { Suspense } from "react";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { MermaidDiagram } from "./MermaidDiagram";

async function renderDiagram(source: string) {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <Suspense fallback={null}>
        <MermaidDiagram source={source} onExpand={() => {}} />
      </Suspense>,
    ),
  );
  const expand = screen.getByRole("button", { name: "Expand diagram" });
  // The first diagram in a file waits on the renderer, sanitizer and diagram-type chunks.
  await expect.element(expand, { timeout: 10_000 }).toBeVisible();
  const svg = expand.element().querySelector("svg");
  if (!svg) throw new Error("Diagram did not mount");
  const environment = stack.move();
  return Object.assign(screen, {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    svg,
  });
}

describe("MermaidDiagram", () => {
  it("renders a flowchart through the sanitizer", async () => {
    await using screen = await renderDiagram("flowchart LR\n  A[Start] --> B[Finish]");
    expect(screen.svg.textContent).toContain("Start");
    expect(screen.svg.querySelector("a, image, foreignObject, style, [href]")).toBeNull();
  });

  it("keeps math labels as MathML", async () => {
    await using screen = await renderDiagram('flowchart LR\n  A["$$x^2$$"] --> B[Finish]');
    expect(screen.svg.querySelector("foreignObject math")).not.toBeNull();
    expect(screen.svg.querySelector("script, style, [href]")).toBeNull();
  });
});
