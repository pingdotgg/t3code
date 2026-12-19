import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";
import EpubViewer from "./EpubViewer";

it("lays out right-to-left chapter titles right to left in the chapter list", async () => {
  await using _screen = await render(
    <EpubViewer
      name="book.epub"
      book={{
        type: "epub",
        first: 0,
        rtl: true,
        chapters: [
          { title: "פרק ראשון", linear: true },
          { title: "פרק שני", linear: true },
        ],
        contents: [
          { index: 0, title: "פרק ראשון" },
          { index: 1, title: "פרק שני" },
        ],
      }}
      response={null}
      sizeBytes={undefined}
      loadPage={() => {}}
    />,
  );
  await userEvent.click(page.getByRole("combobox", { name: "Chapter" }));
  const option = page.getByRole("option", { name: "פרק שני" });
  await expect.element(option.getByText("פרק שני")).toHaveAttribute("dir", "rtl");
});
