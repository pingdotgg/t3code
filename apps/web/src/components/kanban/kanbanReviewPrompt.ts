import type { PullRequestListEntry } from "@t3tools/contracts";

/** The first message of a review thread until the user writes their own in Settings. */
export const DEFAULT_REVIEW_PROMPT_TEMPLATE = `Merge request to review: {{mr_title}}
{{mr_url}}
Branch {{source_branch}} into {{target_branch}}, by {{mr_author}}.

Start with a short, plain summary of what it changes and how to test it, without em dashes. Then wait for my questions.`;

export const REVIEW_PROMPT_PLACEHOLDERS = [
  "mr_url",
  "mr_title",
  "mr_author",
  "source_branch",
  "target_branch",
  "mr_labels",
  "project",
] as const;

type ReviewPromptEntry = Pick<
  PullRequestListEntry,
  "url" | "title" | "author" | "headBranch" | "baseBranch" | "labels" | "projectTitle"
>;

/** Fills `{{placeholder}}`s from the request; unknown ones stay as typed. */
export function fillReviewPrompt(template: string, entry: ReviewPromptEntry): string {
  const values: Record<(typeof REVIEW_PROMPT_PLACEHOLDERS)[number], string> = {
    mr_url: entry.url,
    mr_title: entry.title,
    mr_author: entry.author?.name || entry.author?.login || "unknown",
    source_branch: entry.headBranch,
    target_branch: entry.baseBranch,
    mr_labels: entry.labels.map((label) => label.name).join(", "),
    project: entry.projectTitle,
  };
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/gu, (match, key: string) =>
    Object.hasOwn(values, key) ? values[key as keyof typeof values] : match,
  );
}
