import type { IssueContextRecord } from "@t3tools/contracts";

export type IssueSnapshot = Omit<IssueContextRecord, "version" | "kind" | "contextId" | "label">;

const RELATED_CHECKBOX: Readonly<Record<string, string>> = {
  completed: "[x]",
  canceled: "[-]",
  duplicate: "[-]",
};

/**
 * One text rendering of an issue from any tracker, shared by the agent's context payload and a
 * pipeline's input. A section the tracker does not report is left out rather than shown empty.
 */
export function formatIssueMarkdown(snapshot: IssueSnapshot): string {
  const meta = [
    snapshot.scope,
    ...snapshot.containers.map((container) => container.name),
    snapshot.priorityLabel,
    snapshot.stateName,
  ].filter((part) => part.length > 0);
  // Bullets, not bare lines: a single newline renders as a space in the dialog's preview.
  const lines = [`# ${snapshot.displayKey} · ${snapshot.title}`, "", meta.join(" · "), ""];
  lines.push(`- ${snapshot.trackerName}: ${snapshot.url}`);
  if (snapshot.issueType) lines.push(`- Type: ${snapshot.issueType}`);
  if (snapshot.branchName) lines.push(`- Branch: ${snapshot.branchName}`);
  if (snapshot.assigneeName) lines.push(`- Assignee: ${snapshot.assigneeName}`);
  if (snapshot.labels.length > 0) lines.push(`- Labels: ${snapshot.labels.join(", ")}`);
  if (snapshot.description.trim()) lines.push("", snapshot.description.trim());
  const related = (heading: string, refs: IssueSnapshot["subIssues"]) => {
    if (refs === undefined || refs.length === 0) return;
    lines.push("", `## ${heading}`, "");
    for (const ref of refs) {
      lines.push(`- ${RELATED_CHECKBOX[ref.stateType] ?? "[ ]"} ${ref.displayKey} ${ref.title}`);
    }
  };
  related("Blocked by", snapshot.blockedBy);
  related("Sub-issues", snapshot.subIssues);
  if (snapshot.comments.length > 0) {
    lines.push("", "## Comments");
    for (const comment of snapshot.comments) {
      lines.push(
        "",
        `**${comment.author ?? "Unknown"}** · ${comment.createdAt}`,
        "",
        comment.body.trim(),
      );
    }
  }
  if (snapshot.linkedPullRequests.length > 0) {
    lines.push("", "## Linked pull requests", "");
    for (const pr of snapshot.linkedPullRequests) lines.push(`- ${pr}`);
  }
  return lines.join("\n");
}
