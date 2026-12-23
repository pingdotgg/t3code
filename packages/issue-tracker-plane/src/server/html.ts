import { toHtml } from "hast-util-to-html";
import rehypeParse from "rehype-parse";
import rehypeRemark from "rehype-remark";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import remarkStringify from "remark-stringify";
import { unified } from "unified";

const fromPlane = unified()
  .use(rehypeParse, { fragment: true })
  .use(rehypeSanitize)
  .use(rehypeRemark)
  .use(remarkGfm)
  .use(remarkStringify);

// Preserve code-like prose such as "<Button>" as text instead of dropping raw HTML nodes.
const toPlane = unified()
  .data("micromarkExtensions", [{ disable: { null: ["htmlFlow", "htmlText"] } }])
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkRehype)
  .use(rehypeSanitize);

export function htmlToMarkdown(html: string) {
  return String(fromPlane.processSync(html)).trim();
}

export function markdownToHtml(markdown: string) {
  return toHtml(toPlane.runSync(toPlane.parse(markdown)));
}
