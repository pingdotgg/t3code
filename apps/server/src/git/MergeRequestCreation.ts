import type { MergeRequestCreationRules } from "../vcs/VcsProjectConfig.ts";

export function stripMergeRequestCreationActions(body: string): string {
  let fence: { marker: string; length: number } | undefined;
  return body
    .split(/\r?\n/)
    .filter((line) => {
      const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (delimiter) {
        const marker = delimiter[1]!;
        if (!fence) fence = { marker: marker[0]!, length: marker.length };
        else if (
          marker[0] === fence.marker &&
          marker.length >= fence.length &&
          !delimiter[2]!.trim()
        )
          fence = undefined;
        return true;
      }
      return (
        fence !== undefined ||
        (!/^ {0,3}\/[a-z][a-z0-9_-]*(?:[ \t].*)?$/i.test(line) &&
          !/^ {0,3}(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s+#\d+[.!]?\s*$/i.test(line))
      );
    })
    .join("\n")
    .trim();
}

export function buildMergeRequestCreationBody(input: {
  readonly body: string;
  readonly branch: string;
  readonly subjects: readonly string[];
  readonly rules: MergeRequestCreationRules;
}): string {
  const { rules, subjects } = input;
  const kind = subjects.some((subject) => /^feat(?:\([^)]*\))?!?:/i.test(subject))
    ? "feature"
    : subjects.length > 0 && subjects.every((subject) => /^fix(?:\([^)]*\))?!?:/i.test(subject))
      ? "bugfix"
      : null;
  const conditional = kind === null ? undefined : rules[kind];
  const issue = /(?:^|\/)issue-(\d+)(?:$|[-/])/i.exec(input.branch)?.[1];
  const commands = [
    ...(rules.closeIssueFromBranch && issue ? [`Fixes #${issue}`] : []),
    ...(rules.copyIssueMetadata && issue ? [`/copy_metadata #${issue}`] : []),
    ...(rules.always?.commands ?? []),
    ...(conditional?.commands ?? []),
  ];
  const labels = [...new Set([...(rules.always?.labels ?? []), ...(conditional?.labels ?? [])])];
  if (labels.length)
    commands.push(`/label ${labels.map((label) => `~${JSON.stringify(label)}`).join(" ")}`);
  const body = stripMergeRequestCreationActions(input.body);
  return commands.length ? `${body}\n\n${[...new Set(commands)].join("\n")}` : body;
}
