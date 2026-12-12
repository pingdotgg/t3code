import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import NotebookPreview from "./NotebookPreview";

it("shows the saved text when the browser cannot decode a notebook image", async () => {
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
              {
                kind: "image",
                text: "data:image/jpeg;base64,/9j/wAARCABaAKADAREA",
                fallback: "<Figure>",
              },
            ],
          },
        ],
      }}
    />,
  );
  await expect.element(screen.getByText("<Figure>")).toBeInTheDocument();
  expect(screen.container.querySelector("img")).toBeNull();
});
