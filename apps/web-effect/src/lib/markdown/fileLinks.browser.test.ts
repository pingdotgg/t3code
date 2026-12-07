import { expect, it } from "vite-plus/test";

import { renderWordsHtml } from "../wordsMarkdown.ts";
import { findFileChips } from "./fileLinks.ts";

const rendered = (markdown: string) => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown, false, true);
  return template.content;
};

it.each([
  "file:///C:/work/[id]/page.tsx",
  String.raw`file:///C:\work\app\page.tsx`,
  "file:///home/me/[id]/page.tsx",
  String.raw`file:///C:\work\a]b\page.tsx`,
])("copies a file link's label as shown, as apps/web (#50660): %s", (url) => {
  const [found] = findFileChips(rendered(`See <${url}> here`), undefined);
  expect(found?.element.textContent).toBe(url);
  expect(rendered(found?.copy ?? "").querySelector("a")?.textContent).toBe(url);
});
