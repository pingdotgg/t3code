import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import NotebookPreview from "./NotebookPreview";

it("shows the saved output when the browser cannot decode a notebook image", async () => {
  const image = "data:image/jpeg;base64,/9j/wAARCABaAKADAREA";
  await using screen = await render(
    <NotebookPreview
      notebook={{
        type: "notebook",
        language: "python",
        cells: [
          {
            kind: "code",
            source: "",
            outputs: [
              { kind: "image", text: image, fallback: { kind: "text", text: "Revenue: $125" } },
              { kind: "image", text: image, fallback: { kind: "html", text: "<b>Chart</b>" } },
            ],
          },
        ],
      }}
    />,
  );
  await expect.element(screen.getByText("Revenue: $125")).toBeInTheDocument();
  await vi.waitFor(() => {
    expect(screen.container.querySelector("img")).toBeNull();
    expect(screen.container.querySelector("iframe")).not.toBeNull();
  });
});
