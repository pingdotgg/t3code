import { markdownWithHtml } from "@t3tools/client-runtime/markdown-html";
import { visibleCommentMarkdown as visible } from "@t3tools/client-runtime/pull-request-comment-body";

import { cached } from "../markdown/markdownDocument.ts";

// Both parse the body, and a row asks again on every render.
export const visibleCommentMarkdown = cached(visible);
export const forgeMarkdownWithHtml = cached(markdownWithHtml);
