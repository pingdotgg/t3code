import "~/index.css";

import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { MermaidDiagram } from "./MermaidDiagram";

it("covers the lifeline behind a note in the default dark theme", async () => {
  document.documentElement.classList.add("dark");
  try {
    await using _screen = await render(
      <MermaidDiagram
        source={"sequenceDiagram\n  A->>B: hello\n  Note over A: waits"}
        onExpand={() => {}}
      />,
    );

    await expect.poll(() => document.querySelector(".pele-notes")).not.toBeNull();
    const context = document.createElement("canvas").getContext("2d")!;
    context.fillStyle = getComputedStyle(document.querySelector(".pele-notes")!).fill;
    context.fillRect(0, 0, 1, 1);
    expect(context.getImageData(0, 0, 1, 1).data[3]).toBe(255);
  } finally {
    document.documentElement.classList.remove("dark");
  }
});
