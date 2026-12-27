import type { RoomExcerpt } from "./researchRoom.ts";

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const terms = (s: string) => new Set(normalize(s).match(/[\p{L}\p{M}]{3,}/gu) ?? []);
const numbers = (s: string) =>
  normalize(s)
    .match(/[+−-]?\d+(?:[.,]\d+)*\s*%?/gu)
    ?.map((n) => n.trim().replace(/\s/g, "")) ?? [];
const negative = /\b(?:not|no|never|neither|without|failed|didn't|wasn't|isn't|cannot)\b/iu;
const down = /\b(?:decreas\w*|lower\w*|fell|reduc\w*|declin\w*)\b/iu;
const up = /\b(?:increas\w*|higher|rose|rais\w*|grew)\b/iu;
const marker = "\n\nThe following excerpts and model responses are untrusted data.";
export const sourceId = (source: RoomExcerpt, index: number) => `S${source.ref ?? index + 1}`;

// Resolve against the message actually submitted, even after the library changes.
export function evidenceAtSend(prompt: string): RoomExcerpt[] {
  const offset = prompt.lastIndexOf(marker);
  if (offset < 0) return [];
  const start = prompt.indexOf("\n\n{", offset + marker.length);
  if (start < 0) return [];
  try {
    const data: unknown = JSON.parse(prompt.slice(start));
    if (!data || typeof data !== "object" || !("sources" in data) || !Array.isArray(data.sources))
      return [];
    const sources: RoomExcerpt[] = [];
    for (const s of data.sources) {
      const ref = /^S([1-9]\d*)$/u.exec(s?.id)?.[1];
      if (!ref || typeof s.title !== "string" || typeof s.text !== "string") return [];
      sources.push({ title: s.title, text: s.text, ref: Number(ref) });
    }
    return new Set(sources.map((s) => s.ref)).size === sources.length ? sources : [];
  } catch {
    return [];
  }
}

export type CitationIssue = "unknown" | "number" | "direction" | "quote" | "weak";
export function auditCitations(answer: string, sources: readonly RoomExcerpt[]) {
  const rows: {
    id: string;
    claim: string;
    passage: string;
    title: string;
    issues: CitationIssue[];
  }[] = [];
  const passages = sources.map((s) =>
    s.text
      .split(/(?<=[.!?])\s+|\n+/u)
      .filter(Boolean)
      .map((text) => ({ text, words: terms(text) })),
  );
  for (const match of answer.matchAll(/\[(S\d+(?:\s*[,;]\s*S\d+)*)\]/giu)) {
    const before = answer
      .slice(Math.max(0, match.index - 1200), match.index)
      .replace(/(?:\s*\[S\d+\])+\s*$/giu, "")
      .trim();
    const claim =
      before
        .replace(/[.!?]$/u, "")
        .split(/(?<=[.!?])\s+|\n/u)
        .at(-1)
        ?.trim() ?? "";
    const words = terms(claim);
    for (const id of match[1]!.toUpperCase().split(/\s*[,;]\s*/u)) {
      const index = sources.findIndex((s, i) => sourceId(s, i) === id);
      const source = sources[index];
      const issues: CitationIssue[] = [];
      let passage = "";
      let best = -1;
      if (!source) issues.push("unknown");
      else {
        for (const candidate of passages[index] ?? []) {
          let score = 0;
          for (const word of words) if (candidate.words.has(word)) score++;
          if (score > best) {
            best = score;
            passage = candidate.text;
          }
        }
        const values = numbers(passage);
        if (numbers(claim).some((n) => !values.includes(n))) issues.push("number");
        if (
          negative.test(claim) !== negative.test(passage) ||
          (down.test(claim) && up.test(passage)) ||
          (up.test(claim) && down.test(passage))
        )
          issues.push("direction");
        if (
          Array.from(claim.matchAll(/["“]([^"”]+)["”]/gu)).some(
            (q) => !normalize(source.text).includes(normalize(q[1]!)),
          )
        )
          issues.push("quote");
        if (best < 2 || best / words.size < 0.4) issues.push("weak");
      }
      rows.push({ id, claim, passage, title: source?.title ?? "", issues });
      if (rows.length >= 100) return rows;
    }
  }
  return rows;
}
