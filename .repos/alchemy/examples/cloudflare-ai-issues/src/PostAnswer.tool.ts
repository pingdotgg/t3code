import * as AI from "@alchemy.run/ai";
import * as Schema from "effect/Schema";

/** Hidden in every comment a session posts, so its own comments are never sent back to it. */
export const MARKER = "<!-- ai-issues -->";

/** Post a comment on an issue. */
export class PostAnswer extends AI.Tool<PostAnswer>()("post_answer", {
  description: "Post your answer on the issue as a comment, in Markdown.",
  parameters: Schema.Struct({ issue: Schema.String, markdown: Schema.String }),
  success: Schema.Struct({ url: Schema.String }),
}) {}
