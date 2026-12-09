import { toHtml } from "hast-util-to-html";
import type { Root } from "hast";
import { defaultSchema, default as rehypeSanitize } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

const markdown = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkRehype)
  .use(rehypeSanitize, {
    ...defaultSchema,
    tagNames: defaultSchema.tagNames?.filter((tag) => tag !== "img"),
    protocols: { ...defaultSchema.protocols, href: ["http", "https", "mailto"] },
  })
  .freeze();

/** Jira attachment images are supplied by the issue image RPC. Markdown cannot load other images. */
export function issueMarkdownHtml(text: string) {
  return toHtml(markdown.runSync(markdown.parse(text)) as Root);
}
