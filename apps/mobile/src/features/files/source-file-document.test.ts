import { selectableSourceHtml } from "@t3tools/client-runtime/file-preview";
import { expect, it } from "vite-plus/test";
import { prepareSourceFileDocument } from "./source-file-document";

const style = {
  foreground: "#000000",
  selection: "#3366ff",
  fontSize: 14,
  rowHeight: 24,
  wordBreak: true,
  longLineNote: `Too "long" & <hidden>`,
};

it("preserves source whitespace and markup as literal selectable text", () => {
  const contents = "\n\tlead\r\n<script>alert(1)</script> &amp; > 😀\u00a0end\n";
  const html = selectableSourceHtml(contents, style);
  expect(selectableSourceHtml(prepareSourceFileDocument(contents).contents, style)).toBe(html);
  const page = new DOMParser().parseFromString(html, "text/html");

  expect(page.querySelector("script")).toBeNull();
  expect(page.body.textContent).toBe("\n\tlead\n<script>alert(1)</script> &amp; > 😀\u00a0end\n");
  expect(page.getElementById("L2")?.textContent).toBe("\tlead");

  const long = `<b>${"x".repeat(100_000)}\nend`;
  const longPage = new DOMParser().parseFromString(selectableSourceHtml(long, style), "text/html");
  expect(longPage.body.textContent).toBe(long);
  expect(longPage.querySelector("[role=note]")?.getAttribute("aria-label")).toBe(
    style.longLineNote,
  );
});
