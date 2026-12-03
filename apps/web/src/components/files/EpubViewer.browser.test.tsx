import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import EpubViewer from "./EpubViewer";
import type { OfficeWorkerResult } from "./officePreviewProtocol";
import "~/index.css";

const book = {
  type: "epub",
  first: 0,
  rtl: false,
  chapters: [
    { title: "First", linear: true },
    { title: "Last", linear: true },
  ],
  contents: [],
} as const;

function Reader(props: { readonly first: number }) {
  const [response, setResponse] = useState<Extract<
    OfficeWorkerResult,
    { type: "epub-page" }
  > | null>(null);
  const loadPage = (index: number) =>
    setResponse({ type: "epub-page", index, result: { html: `<p>Chapter ${index + 1}</p>` } });
  return (
    <div className="flex h-[300px] w-[320px]">
      <EpubViewer
        name="book.epub"
        book={{ ...book, first: props.first }}
        response={response}
        sizeBytes={undefined}
        loadPage={loadPage}
      />
    </div>
  );
}

it.each([
  { button: "Next chapter", from: 0, presses: 1, to: 1 },
  { button: "Previous chapter", from: 1, presses: 1, to: 0 },
  { button: "Decrease reading size", from: 0, presses: 2 },
  { button: "Increase reading size", from: 0, presses: 4 },
  { button: "Reset reading size", from: 0, presses: 1, after: "Increase reading size" },
])(
  "keeps keyboard focus in the reader when $button reaches the end",
  async ({ button, from, presses, after, to = from }) => {
    await using screen = await render(<Reader first={from} />);
    if (after) await screen.getByRole("button", { name: after, exact: true }).click();
    const action = screen.getByRole("button", { name: button, exact: true });
    (action.element() as HTMLElement).focus();
    for (let press = 1; press < presses; press++) {
      await userEvent.keyboard("{Enter}");
      await expect.element(action).toHaveFocus();
    }
    await userEvent.keyboard("{Enter}");
    await expect.element(action).toBeDisabled();
    const chapter = book.chapters[to]!.title;
    await expect.element(screen.getByTitle(`book.epub: ${chapter}`)).toBeInTheDocument();
    expect(
      screen.container.querySelector('[role="region"]')?.contains(document.activeElement)
        ? "Focus is in the reader"
        : "Focus left the reader",
    ).toBe("Focus is in the reader");
  },
);
