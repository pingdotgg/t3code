/** Images in a request's description, absolute. GitLab uploads are relative to the project. */
export function mergeRequestImages(body: string, requestUrl: string): ReadonlyArray<string> {
  const projectUrl = requestUrl.replace(/\/-\/merge_requests\/\d+.*$/u, "");
  const origin = URL.parse(requestUrl)?.origin ?? "";
  const found = [
    ...body.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/gu),
    ...body.matchAll(/<img[^>]+src=["']([^"']+)["']/giu),
  ].map((match) => match[1] ?? "");
  const urls = found.flatMap((raw) => {
    if (/^https?:\/\//iu.test(raw)) return [raw];
    if (raw.startsWith("/uploads/")) return [`${projectUrl}${raw}`];
    if (raw.startsWith("/")) return [`${origin}${raw}`];
    return [];
  });
  return [...new Set(urls)];
}

/** Links in the description that are not images, such as a review app's preview. */
export function mergeRequestLinks(
  body: string,
  images: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const links = [...body.matchAll(/https?:\/\/[^\s<>()[\]"'`]+/giu)].map((match) =>
    match[0].replace(/[.,;:!?]+$/u, ""),
  );
  return [...new Set(links)].filter((link) => !images.includes(link)).slice(0, 4);
}

export function mergeRequestBriefPrompt(input: {
  readonly title: string;
  readonly body: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly changedFiles: number;
  readonly additions: number;
  readonly deletions: number;
}): string {
  return [
    "Summarize this merge request for a reviewer in 3 to 6 short bullet points: what it changes, why, and what to test.",
    "Plain, simple words. No em dashes or en dashes. No headings. Write in the language of the description.",
    `Title: ${input.title}`,
    `Branch ${input.sourceBranch} into ${input.targetBranch}, ${input.changedFiles} files changed (+${input.additions} -${input.deletions}).`,
    "Description:",
    input.body.trim().length > 0 ? input.body.slice(0, 20_000) : "(none)",
  ].join("\n\n");
}

/** Models still slip dashes in; the summary must have none. */
export function withoutDashes(text: string): string {
  return text.replace(/\s*[—–]\s*/gu, ", ").trim();
}
