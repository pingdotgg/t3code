export const ISSUE_URL = "https://github.com/holisticbiscuit/biscuit-code/issues/new";
// GitHub rejects very long request URLs; stay well under the limit.
const MAX_URL_CHARS = 7_000;
const MAX_DESCRIPTION_CHARS = 3_000;

export interface BugReportFields {
  readonly title: string;
  readonly area?: string;
  readonly version: string;
  readonly environment: string;
  readonly description?: string;
  readonly logs?: ReadonlyArray<string>;
}

/** A prefilled issue-form URL; the oldest log lines go first until it fits. `logs` is what was kept. */
export function buildBugReportUrl(fields: BugReportFields) {
  const logs = [...(fields.logs ?? [])];
  const build = () => {
    const url = new URL(ISSUE_URL);
    url.searchParams.set("template", "bug_report.yml");
    url.searchParams.set("title", fields.title);
    if (fields.area) url.searchParams.set("area", fields.area);
    url.searchParams.set("version", fields.version);
    url.searchParams.set("environment", fields.environment);
    if (fields.description) {
      url.searchParams.set("actual", fields.description.slice(0, MAX_DESCRIPTION_CHARS));
    }
    if (logs.length > 0) url.searchParams.set("logs", logs.join("\n"));
    return url.toString();
  };
  let url = build();
  while (url.length > MAX_URL_CHARS && logs.length > 0) {
    logs.shift();
    url = build();
  }
  return { url, logs };
}
