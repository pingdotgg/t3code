import * as Predicate from "effect/Predicate";

export interface JiraAppIssue {
  readonly key: string;
  readonly summary?: string;
}

export const isJiraIssueSearch = (tool: string) =>
  /^(?:atlassian_)?searchJiraIssuesUsingJql$/i.test(tool);

const SINGLE_ISSUE_TOOL = /^(?:atlassian_)?(?:get|create|edit|transition)JiraIssue$/i;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-[0-9]+$/i;

function issueKey(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 80 && ISSUE_KEY.test(value)
    ? value.toUpperCase()
    : undefined;
}

function readJiraAppIssue(value: unknown, requestedKey?: string): JiraAppIssue | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const key = issueKey(value.key) ?? requestedKey;
  if (!key) return undefined;
  const raw = Predicate.isObject(value.fields)
    ? (value.fields.summary ?? value.summary)
    : value.summary;
  if (typeof raw !== "string") return { key };
  const title = raw.length > 256 ? raw.slice(0, 255).replace(/[\uD800-\uDBFF]$/u, "") + "…" : raw;
  const summary = title.replace(/\s+/gu, " ").trim();
  return summary ? { key, summary } : { key };
}

function resultIssue(value: unknown, requestedKey: string | undefined) {
  if (!Predicate.isObject(value) || Array.isArray(value) || Array.isArray(value.issues))
    return undefined;
  return readJiraAppIssue(value.issue ?? value, requestedKey);
}

export function jiraIssueForApp(
  tool: string,
  saved: unknown,
  result?: unknown,
  input?: unknown,
): JiraAppIssue | undefined {
  if (!SINGLE_ISSUE_TOOL.test(tool)) return undefined;
  const stored = readJiraAppIssue(saved);
  if (stored) return stored;
  const id = Predicate.isObject(input) ? input.issueIdOrKey : undefined;
  const requestedKey =
    issueKey(id) ??
    (typeof id === "string" && id.length <= 2048
      ? issueKey(/^https?:\/\/[^/]+\/browse\/([^/?#]+)\/?(?:[?#].*)?$/i.exec(id)?.[1])
      : undefined);
  const requested = requestedKey ? { key: requestedKey } : undefined;
  if (!Predicate.isObject(result) || result.isError === true) return requested;

  const structured = resultIssue(result.structuredContent, requestedKey);
  if (structured?.summary) return structured;
  // Claude and Codex can carry the Jira response as a single JSON text block.
  const block = Array.isArray(result.content) ? result.content[0] : undefined;
  if (block?.type === "text" && typeof block.text === "string" && block.text.length <= 256 * 1024) {
    try {
      const issue = resultIssue(JSON.parse(block.text), structured?.key ?? requestedKey);
      if (issue && (!structured || issue.key === structured.key)) return issue;
    } catch {
      // Plain text and truncated JSON still have the requested issue key.
    }
  }
  return structured ?? requested;
}
