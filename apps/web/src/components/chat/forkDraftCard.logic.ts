const DRAFT_LANGUAGE = /^draft$/i;
const SEND_PREAMBLE = "Post this draft exactly as written, with no changes.";
const BATCH_PREAMBLE = "Post each of these drafts separately, exactly as written, with no changes.";
const SEND_TARGET = " Target: ";
const FENCE_LINE = /^((?:[ \t]*>)*)[ \t]*(`{3,}|~{3,})(.*)$/;

export interface DraftFence {
  readonly label: string | null;
}

export function parseDraftFence(language: string, meta: string | undefined): DraftFence | null {
  if (!DRAFT_LANGUAGE.test(language)) return null;
  const label = meta?.trim() ?? "";
  return { label: label.length > 0 ? label : null };
}

export function normalizeDraftText(text: string): string {
  return text.replace(/\s+$/, "");
}

const quoteDepth = (prefix: string) => prefix.replace(/[^>]/g, "").length;

export function scanDraftFenceLabels(markdown: string): Array<string | null> {
  const labels: Array<string | null> = [];
  let open: { depth: number; char: string; length: number } | null = null;
  for (const line of markdown.split(/\r\n?|\n/)) {
    const match = FENCE_LINE.exec(line);
    if (open) {
      if (
        match &&
        quoteDepth(match[1]!) === open.depth &&
        match[2]![0] === open.char &&
        match[2]!.length >= open.length &&
        match[3]!.trim() === ""
      ) {
        open = null;
      }
      continue;
    }
    if (!match) continue;
    const fence = match[2]!;
    const info = match[3]!.trim();
    if (fence[0] === "`" && info.includes("`")) continue;
    open = { depth: quoteDepth(match[1]!), char: fence[0]!, length: fence.length };
    const space = /\s/.exec(info);
    const draft = parseDraftFence(
      space ? info.slice(0, space.index) : info,
      space ? info.slice(space.index) : undefined,
    );
    if (draft) labels.push(draft.label);
  }
  return labels;
}

function formatDraft(preamble: string, label: string | null, body: string): string {
  const text = normalizeDraftText(body);
  const longestRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const heading = label === null ? preamble : `${preamble}${SEND_TARGET}${label}`;
  return `${heading}\n\n${fence}\n${text}\n${fence}`;
}

export function buildDraftSendText(label: string | null, body: string): string {
  return formatDraft(SEND_PREAMBLE, label, body);
}

export interface SelectedDraft extends DraftFence {
  readonly original: string;
  readonly position?: number;
  readonly offset: number;
  readonly id: string;
  readonly body: string;
}

export function buildDraftBatchText(drafts: readonly SelectedDraft[]): string {
  const blocks = drafts
    .toSorted((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.offset - b.offset)
    .map(({ id, label, body }) => formatDraft(`Draft ${id}.`, label, body));
  return [BATCH_PREAMBLE, ...blocks].join("\n\n");
}

function findBatchBody(text: string, id: string, label: string | null): string | null {
  if (!text.startsWith(BATCH_PREAMBLE)) return null;
  const block =
    /\n\nDraft (\w+)\.(?: Target: ([^\n]+))?\n\n(`{3,})\n([\s\S]*?)\n\3(?=\n\nDraft |$)/y;
  block.lastIndex = BATCH_PREAMBLE.length;
  while (block.lastIndex < text.length) {
    const match = block.exec(text);
    if (!match) return null;
    if (match[1] === id && (match[2] ?? null) === label) return match[4]!;
  }
  return null;
}

export function parseDraftSendText(
  text: string,
): { readonly label: string | null; readonly body: string } | null {
  if (!text.startsWith(SEND_PREAMBLE)) return null;
  const match = /^(?: Target: ([^\n]+))?\n\n(`{3,})\n([\s\S]*)\n\2$/.exec(
    text.slice(SEND_PREAMBLE.length),
  );
  if (!match) return null;
  return { label: match[1] ?? null, body: match[3]! };
}

export function findSentDraftText(input: {
  readonly id: string;
  readonly label: string | null;
  readonly original: string;
  readonly sameLabelCount: number;
  readonly laterUserTexts: ReadonlyArray<string>;
}): string | null {
  const original = normalizeDraftText(input.original);
  const sends = input.laterUserTexts.flatMap((text) => {
    const sent = parseDraftSendText(text);
    return sent && sent.label === input.label ? [sent.body] : [];
  });
  for (const text of input.laterUserTexts) {
    const body = findBatchBody(text, input.id, input.label);
    if (body !== null) return body;
  }
  if (sends.includes(original)) return original;
  return input.sameLabelCount <= 1 ? (sends[0] ?? null) : null;
}
