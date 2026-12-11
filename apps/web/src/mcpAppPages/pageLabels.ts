const RAW_IDENTIFIER_PATTERN = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;
const APP_SLUG_PREFIX_PATTERN = /^mcp[-_]apps[-_](?=.+)/i;

function humanizeIdentifier(value: string): string {
  const words = value.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (words.length === 0) return value;
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
}

/**
 * Turns a raw MCP tool name (such as `notes.show_note` or `show_note`) into a readable label
 * while keeping human-authored tool titles (such as `Inbox` or `Q3 Report`) unchanged.
 */
export function formatAppPageTitle(title: string | undefined, fallbackTool: string): string {
  const candidate = title?.trim() || fallbackTool.trim();
  if (candidate.length === 0) return "";
  const bare =
    !candidate.includes(" ") && candidate.includes(".")
      ? candidate.slice(candidate.lastIndexOf(".") + 1)
      : candidate;
  if (bare.length === 0) return candidate;
  return RAW_IDENTIFIER_PATTERN.test(bare) ? humanizeIdentifier(bare) : bare;
}

/**
 * Header text for an app page: when a sidebar row is open, show the row's own title cleanly
 * instead of prefixing the raw tool name (`show_note · Site visit` -> `Site visit`).
 */
export function formatAppPageHeading(input: {
  readonly pageTitle?: string | undefined;
  readonly pageTool: string;
  readonly rowTitle?: string | null | undefined;
}): string {
  const rowTitle = input.rowTitle?.trim();
  if (rowTitle) return rowTitle;
  return formatAppPageTitle(input.pageTitle, input.pageTool);
}

/** Readable sidebar heading for an Executor app slug (e.g. `mcp-apps-inbox` -> `Inbox`). */
export function formatAppHeading(appId: string): string {
  const trimmed = appId.trim();
  if (trimmed.length === 0) return "";
  const stripped = trimmed.replace(APP_SLUG_PREFIX_PATTERN, "");
  return RAW_IDENTIFIER_PATTERN.test(stripped) ? humanizeIdentifier(stripped) : stripped;
}
