import type { PullRequestActivity } from "@t3tools/contracts";

const MAX_COMMENT_CHARS = 2_000;

const clip = (text: string) =>
  text.length > MAX_COMMENT_CHARS ? `${text.slice(0, MAX_COMMENT_CHARS)}…` : text;

/**
 * The first message of a thread that works through review feedback on the user's own merge
 * request: every unresolved discussion and the others' general comments, then how to go about it.
 */
export function mergeRequestFeedbackPrompt(input: {
  readonly url: string;
  readonly title: string;
  readonly viewerLogin: string | null;
  readonly activity: Pick<PullRequestActivity, "comments" | "reviewThreads">;
}): string {
  const isViewer = (login: string | undefined) =>
    input.viewerLogin !== null &&
    login !== undefined &&
    login.toLowerCase() === input.viewerLogin.toLowerCase();
  const discussions = input.activity.reviewThreads
    .filter((thread) => !thread.isResolved)
    .map((thread, index) => {
      const where = thread.line === null ? thread.path : `${thread.path}:${thread.line}`;
      const comments = thread.comments
        .map((comment) => `  - ${comment.author?.login ?? "?"}: ${clip(comment.body.trim())}`)
        .join("\n");
      return `${index + 1}. ${where}${thread.isOutdated ? " (outdated)" : ""}\n${comments}`;
    });
  const general = input.activity.comments
    .filter((comment) => !isViewer(comment.author?.login) && comment.body.trim().length > 0)
    .slice(-10)
    .map((comment) => `- ${comment.author?.login ?? "?"}: ${clip(comment.body.trim())}`);
  return [
    `Review feedback on my merge request "${input.title}": ${input.url}`,
    discussions.length > 0
      ? `Unresolved discussions:\n${discussions.join("\n\n")}`
      : "No unresolved discussion.",
    general.length > 0 ? `General comments from others:\n${general.join("\n")}` : null,
    [
      "Go through the discussions one by one with me:",
      "1. Read the whole discussion and the code it points to.",
      "2. Tell me in a sentence or two whether the remark is right and what you would do.",
      "3. Once I agree, apply the change in this worktree.",
      "4. At the end, propose a short, human reply for each discussion. Do not post anything or resolve a discussion without asking me.",
    ].join("\n"),
  ]
    .filter((part) => part !== null)
    .join("\n\n");
}
