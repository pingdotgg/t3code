const CLAUDE_ARTIFACT_TOOL_NAME = "Artifact";

export interface ClaudeArtifactReference {
  readonly url: string;
  readonly title: string;
  readonly description?: string;
}

const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 400;
const MAX_OUTPUT_CHARS = 8192;
const MAX_OUTPUT_DEPTH = 4;
// The publish result names the page in its first sentence. A refused publish hands back the live
// version's URL without that sentence, so a URL alone is not enough.
const PUBLISHED_URL =
  /\bPublished\b[^\n]*?\b(https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]{1,128})(?![A-Za-z0-9_/-])/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function collectText(value: unknown, depth: number, budget: { remaining: number }): string {
  if (budget.remaining <= 0 || depth > MAX_OUTPUT_DEPTH) return "";
  if (typeof value === "string") {
    const text = value.slice(0, budget.remaining);
    budget.remaining -= text.length;
    return text;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => collectText(entry, depth + 1, budget)).join("\n");
  }
  if (!isRecord(value)) return "";
  return [value.text, value.content, value.result]
    .map((entry) => collectText(entry, depth + 1, budget))
    .join("\n");
}

const titleFromFilePath = (filePath: string) => {
  const name = filePath.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  const stem = dot === -1 ? name : name.slice(0, dot);
  const words = stem.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

// A cut between the halves of an emoji would leave a lone surrogate that renders as a replacement character.
const truncate = (text: string, maxLength: number) => {
  const cut = text.slice(0, maxLength);
  return /[\uD800-\uDBFF]$/.test(cut) && cut.length < text.length ? cut.slice(0, -1) : cut;
};

const clean = (value: unknown, maxLength: number) =>
  typeof value === "string" ? truncate(value.replace(/\s+/g, " ").trim(), maxLength) : "";

/**
 * The page Claude's `Artifact` tool just published to claude.ai.
 * Only a finished publish counts: reads, listings, deletes and asset uploads name a URL too.
 */
export function claudeArtifactFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly input?: unknown;
  readonly output?: unknown;
}): ClaudeArtifactReference | undefined {
  if (item.toolName !== CLAUDE_ARTIFACT_TOOL_NAME || !isRecord(item.input)) return undefined;
  const { action, asset, file_path: filePath, title, description } = item.input;
  if ((action !== undefined && action !== "publish") || asset === true) return undefined;
  const text = collectText(item.output, 0, { remaining: MAX_OUTPUT_CHARS });
  const url = PUBLISHED_URL.exec(text)?.[1];
  if (url === undefined) return undefined;
  const name =
    clean(title, MAX_TITLE_LENGTH) ||
    (typeof filePath === "string" ? truncate(titleFromFilePath(filePath), MAX_TITLE_LENGTH) : "");
  const summary = clean(description, MAX_DESCRIPTION_LENGTH);
  return {
    url,
    title: name || "Artifact",
    ...(summary.length === 0 ? {} : { description: summary }),
  };
}

export function claudeArtifactReferencesEqual(
  left: ClaudeArtifactReference,
  right: ClaudeArtifactReference,
) {
  return (
    left.url === right.url && left.title === right.title && left.description === right.description
  );
}
