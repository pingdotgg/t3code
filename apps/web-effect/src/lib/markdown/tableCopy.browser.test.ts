import { expect, it } from "vite-plus/test";

import { messagesFor } from "../../i18n/messages.ts";
import { renderWordsHtml, tableFrame, type TableCopy } from "../wordsMarkdown.ts";

const copyTable = (markdown: string) => {
  const root = document.body.appendChild(document.createElement("div"));
  root.innerHTML = renderWordsHtml(markdown);
  const table = root.querySelector("table");
  let copied: TableCopy | null = null;
  if (table !== null) {
    tableFrame(table, messagesFor("en"), (copy) => {
      copied = copy;
    });
  }
  root.querySelector<HTMLButtonElement>("[data-table-copy]")?.click();
  root.remove();
  return copied;
};

it("Copy as Markdown keeps a column's left alignment, as apps/web (#53316)", () => {
  const copy = copyTable(
    "| Name | Mid | Sum | Note |\n| :--- | :---: | ---: | --- |\n| a | b | 1 | x |",
  );
  expect(copy?.markdown.split("\n")[1]).toBe("| :--- | :---: | ---: | --- |");
});

it("Copy as Markdown and CSV keep values under their headers past a merged cell, as apps/web (#52427)", () => {
  const copy = copyTable(
    '<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td colspan="2">wide</td><td>c</td></tr></table>',
  );
  expect(copy?.markdown).toBe("| A | B | C |\n| --- | --- | --- |\n| wide |  | c |");
  expect(copy?.csv).toBe("A,B,C\nwide,,c");
});
