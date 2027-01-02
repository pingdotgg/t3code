import "~/index.css";

import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { FileSearchResults } from "./FileSearchResults";

function marks(container: Element) {
  return Array.from(container.querySelectorAll("mark"), (mark) => mark.textContent);
}

describe("FileSearchResults", () => {
  it("highlights a match anchored to the original indentation", async () => {
    await using screen = await render(
      <FileSearchResults
        pattern="^ {2}TODO"
        workspaceRoot={undefined}
        results={[{ fileName: "notes.txt", line: 1, preview: "  TODO: check" }]}
      />,
      { router: false },
    );
    expect(screen.container.querySelector("mark")?.parentElement?.textContent).toBe("TODO: check");
    expect(marks(screen.container)).toEqual(["TODO"]);
  });
  it("does not spend the highlight limit on hidden indentation", async () => {
    await using screen = await render(
      <FileSearchResults
        pattern="\W"
        workspaceRoot={undefined}
        results={[{ fileName: "a.ts", line: 1, preview: `${" ".repeat(20)}foo();` }]}
      />,
      { router: false },
    );
    expect(marks(screen.container)).toEqual(["(", ")", ";"]);
  });
  it("highlights a long line that only exceeds the limit through indentation", async () => {
    await using screen = await render(
      <FileSearchResults
        pattern="TODO"
        workspaceRoot={undefined}
        results={[{ fileName: "a.ts", line: 1, preview: `  TODO${"x".repeat(995)}` }]}
      />,
      { router: false },
    );
    expect(marks(screen.container)).toEqual(["TODO"]);
  });
  it("groups matches by file and highlights the pattern", async () => {
    await using screen = await render(
      <FileSearchResults
        pattern="export const \w+"
        workspaceRoot={undefined}
        results={[
          { fileName: "src/one.ts", line: 1, preview: 'export const heading = "intro";' },
          { fileName: "src/two.ts", line: 4, preview: "export const second = 2;" },
          { fileName: "src/one.ts", line: 3, preview: '    export const footer = "outro";' },
        ]}
      />,
      { router: false },
    );
    const sections = Array.from(screen.container.querySelectorAll("section"));
    expect(sections.map((section) => section.textContent)).toEqual([
      'src/one.ts2 matches1export const heading = "intro";3export const footer = "outro";',
      "src/two.ts4export const second = 2;",
    ]);
    expect(marks(screen.container)).toEqual([
      "export const heading",
      "export const footer",
      "export const second",
    ]);
  });
  it("highlights every case of the pattern once a line shows the search ignored case", async () => {
    await using screen = await render(
      <FileSearchResults
        pattern="todo"
        workspaceRoot={undefined}
        results={[
          { fileName: "src/a.ts", line: 3, preview: "// TODO: rename the todo list" },
          { fileName: "src/b.ts", line: 7, preview: "// Todo: drop this" },
        ]}
      />,
      { router: false },
    );
    expect(marks(screen.container)).toEqual(["TODO", "todo", "Todo"]);
  });
  it("highlights the way ripgrep reads Unicode in the pattern", async () => {
    await using screen = await render(
      <FileSearchResults
        pattern={"[🚀✨]|\\p{Emoji_Presentation}"}
        workspaceRoot={undefined}
        results={[
          { fileName: "src/a.ts", line: 2, preview: 'label: "🚀 Launch"' },
          { fileName: "src/b.ts", line: 5, preview: 'done: "🎉"' },
        ]}
      />,
      { router: false },
    );
    expect(marks(screen.container)).toEqual(["🚀", "🎉"]);
  });
  it("shows the leading spaces that tell two file names apart", async () => {
    await using screen = await render(
      <FileSearchResults
        pattern="needle"
        workspaceRoot={undefined}
        results={[
          { fileName: "a.ts", line: 1, preview: "needle" },
          { fileName: " a.ts", line: 2, preview: "needle" },
        ]}
      />,
      { router: false },
    );
    // innerText is what gets drawn: collapsed spaces are gone from it, unlike textContent.
    expect(
      Array.from(
        screen.container.querySelectorAll<HTMLElement>("section > div:first-child > span"),
        (path) => path.innerText,
      ),
    ).toEqual(["a.ts", " a.ts"]);
  });
  it("shows original paths only for files whose labels collide", async () => {
    await using screen = await render(
      <FileSearchResults
        pattern={undefined}
        workspaceRoot="/repo/demo"
        results={[{ fileName: "config.py" }, { fileName: "demo/config.py" }, { fileName: "a.ts" }]}
      />,
      { router: false },
    );
    expect(Array.from(screen.container.querySelectorAll("li"), (li) => li.textContent)).toEqual([
      "config.py",
      "demo/config.py",
      "demo/a.ts",
    ]);
  });
});
