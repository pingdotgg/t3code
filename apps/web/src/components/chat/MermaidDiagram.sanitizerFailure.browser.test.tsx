import { Suspense } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { MermaidDiagram } from "./MermaidDiagram";

const pele = vi.hoisted(() => ({
  detectType: vi.fn(() => "flowchart"),
  load: vi.fn(() => Promise.resolve()),
  mount: vi.fn(),
}));
vi.mock("pele/lazy", () => pele);
vi.mock("dompurify", () => {
  throw new Error("Failed to fetch dynamically imported module");
});

describe("MermaidDiagram without its sanitizer", () => {
  it("shows the load error and never mounts the diagram", async () => {
    await using screen = await render(
      <Suspense fallback={null}>
        <MermaidDiagram source={"flowchart LR\n  A --> B"} onExpand={() => {}} />
      </Suspense>,
    );
    await expect
      .element(screen.getByText("Unable to render diagram: The diagram renderer failed to load."), {
        timeout: 10_000,
      })
      .toBeVisible();
    expect(pele.mount).not.toHaveBeenCalled();
    expect(screen.container.querySelector("svg")).toBeNull();
  });
});
