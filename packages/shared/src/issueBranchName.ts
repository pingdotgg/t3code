import type { IssueDetail } from "@t3tools/contracts";

/** The variables a branch template may name, each as `{name}`. */
export const ISSUE_BRANCH_TEMPLATE_VARIABLES = ["key", "title", "user", "scope", "type"] as const;
export type IssueBranchTemplateVariable = (typeof ISSUE_BRANCH_TEMPLATE_VARIABLES)[number];

/** Linear's own shape, used when neither a template nor the tracker names the branch. */
export const DEFAULT_ISSUE_BRANCH_TEMPLATE = "{user}/{key}-{title}";

/** Branch names stay readable in lists; only `{title}` is shortened to fit. */
export const ISSUE_BRANCH_NAME_MAX_CHARS = 60;

export type IssueBranchValues = Readonly<Record<IssueBranchTemplateVariable, string>>;

/** What a template fills in for one issue. `{user}` is the tracker's signed-in viewer. */
export function issueBranchValues(
  detail: Pick<IssueDetail, "key" | "title" | "viewer" | "scope" | "issueType">,
): IssueBranchValues {
  return {
    key: detail.key,
    title: detail.title,
    user: detail.viewer ?? "",
    scope: detail.scope,
    type: detail.issueType ?? "",
  };
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * A git ref git accepts: no spaces, `~ ^ : ? * [ \`, `..`, `@{`, `//`, control characters, a
 * leading `-` or `.`, or a trailing `/`, `.` or `.lock`. Runs of separators left by an empty
 * variable collapse to one, preferring `/`.
 */
function sanitizeBranchName(value: string): string {
  let name = value
    .replace(/[\u0000- \u007f~^:?*[\\]+/g, "-")
    .replace(/@\{/g, "-")
    .replace(/[-/_.]{2,}/g, (run) => (run.includes("/") ? "/" : run[0]!));
  for (;;) {
    const next = name
      .replace(/^[-/_.]+/, "")
      .replace(/[-/_.]+$/, "")
      .replace(/\.lock(?=\/|$)/g, "")
      .replace(/\/\./g, "/");
    if (next === name) break;
    name = next;
  }
  return name === "@" ? "" : name;
}

function render(template: string, values: IssueBranchValues, title: string): string {
  return template.replace(/\{([^}]*)\}/g, (_match, variable: string) => {
    if (variable === "title") return title;
    return (ISSUE_BRANCH_TEMPLATE_VARIABLES as ReadonlyArray<string>).includes(variable)
      ? slug(values[variable as IssueBranchTemplateVariable])
      : "";
  });
}

/** Past git's practical ref length, only a pathological scope or user reaches. */
const ISSUE_BRANCH_NAME_HARD_MAX_CHARS = 255;

/**
 * Fills a template, shortening only `{title}`, at a word break, so the name fits the limit. The
 * other variables are never cut: a name already over the limit without its title keeps them whole.
 */
function renderIssueBranchTemplate(template: string, values: IssueBranchValues): string {
  const title = slug(values.title);
  const full = sanitizeBranchName(render(template, values, title));
  if (full.length <= ISSUE_BRANCH_NAME_MAX_CHARS) return full;
  const withoutTitle = sanitizeBranchName(render(template, values, ""));
  const budget = Math.max(0, ISSUE_BRANCH_NAME_MAX_CHARS - withoutTitle.length - 1);
  let short = title.slice(0, budget);
  if (title.length > budget && title[budget] !== "-") {
    const lastBreak = short.lastIndexOf("-");
    if (lastBreak > 0) short = short.slice(0, lastBreak);
  }
  const fitted = sanitizeBranchName(render(template, values, short));
  // A template naming `{title}` twice still fits, since the other parts do.
  if (
    fitted.length > ISSUE_BRANCH_NAME_MAX_CHARS &&
    withoutTitle.length < ISSUE_BRANCH_NAME_MAX_CHARS
  )
    return sanitizeBranchName(fitted.slice(0, ISSUE_BRANCH_NAME_MAX_CHARS));
  if (fitted.length <= ISSUE_BRANCH_NAME_HARD_MAX_CHARS) return fitted;
  return sanitizeBranchName(fitted.slice(0, ISSUE_BRANCH_NAME_HARD_MAX_CHARS));
}

/**
 * The branch a launch from an issue works on: the person's template for the tracker when set,
 * else the branch the tracker names itself (Linear), else `{user}/{key}-{title}`. Empty only when
 * every variable is. The caller still adds `-2`, `-3`… when the branch exists.
 */
export function resolveIssueBranchName(input: {
  readonly template: string | null | undefined;
  readonly trackerBranchName: string | null | undefined;
  readonly values: IssueBranchValues;
}): string {
  const template = input.template?.trim() ?? "";
  if (template.length > 0) {
    const named = renderIssueBranchTemplate(template, input.values);
    if (named.length > 0) return named;
  }
  // Used as the tracker gives it: the tracker links work by this exact name.
  const tracker = input.trackerBranchName?.trim() ?? "";
  if (tracker.length > 0) return tracker;
  return renderIssueBranchTemplate(DEFAULT_ISSUE_BRANCH_TEMPLATE, input.values);
}

/** Whether a template names only known variables, for the settings field's hint. */
export function unknownIssueBranchVariables(template: string): ReadonlyArray<string> {
  const unknown = new Set<string>();
  for (const match of template.matchAll(/\{([^}]*)\}/g)) {
    const name = match[1] ?? "";
    if (!(ISSUE_BRANCH_TEMPLATE_VARIABLES as ReadonlyArray<string>).includes(name)) {
      unknown.add(name);
    }
  }
  return [...unknown];
}
