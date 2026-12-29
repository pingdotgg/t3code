import {
  PIPELINE_REFERENCE_KINDS,
  type CrystalMaterialRef,
  type PipelineReferenceKind,
} from "@t3tools/contracts/pipelineKnowledge";

interface ParsedReference {
  kind: PipelineReferenceKind;
  id: string;
  segments: string[];
  uri: string;
}

const scheme = /^(?:pipeline|alma):\/\//i;
const inlineToken = /^@\[([^\]\r\n]{1,200})\]\(((?:pipeline|alma):\/\/[^\s()]+)\)/i;
const knownKinds = new Set<string>(PIPELINE_REFERENCE_KINDS);

export const SCRATCH_REFERENCE_TTL_MS = 30 * 60_000;
const SCRATCH_REFERENCE_REMIND_BEFORE_MS = 3 * 60_000;

export function scratchTimeRemaining(expiresAt: string, now: number) {
  const remaining = Date.parse(expiresAt) - now;
  return {
    minutes: Math.max(0, Math.ceil(remaining / 60_000)),
    status:
      remaining <= 0
        ? "expired"
        : remaining < SCRATCH_REFERENCE_REMIND_BEFORE_MS
          ? "expiring_soon"
          : "active",
  } as const;
}

function encodeSegment(segment: string) {
  return encodeURIComponent(segment.toWellFormed()).replace(
    /[()!'*]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );
}

export function formatReferenceUri(kind: PipelineReferenceKind, ...segments: string[]): string {
  const path = segments.map(encodeSegment);
  if (kind === "message") return `pipeline://thread/${path[0]}/message/${path[1]}`;
  return `pipeline://${kind}/${path.join("/")}`;
}

export function crystalMaterialSource(id: number, ref: CrystalMaterialRef): string {
  if (ref.kind === "note") return `note:${id}`;
  if (ref.kind === "bundle") return formatReferenceUri("bundle", ref.bundleId);
  return `pipeline://message/${encodeSegment(ref.threadId)}/${encodeSegment(ref.anchorId)}`;
}

export function formatMessageUri(threadId: string, messageId: string): string {
  return formatReferenceUri("message", threadId, messageId);
}

export function formatFileUri(projectId: string, path: string): string {
  return formatReferenceUri("file", projectId, ...path.split("/").filter(Boolean));
}

export function parseReferenceUri(raw: string | null | undefined): ParsedReference | null {
  if (!raw || raw.length > 4096) return null;
  const value = raw.trim();
  const prefix = scheme.exec(value);
  if (!prefix) return null;
  const [host = "", ...encoded] = value.slice(prefix[0].length).split(/[?#]/, 1)[0]!.split("/");
  const lower = host.toLowerCase();
  if (!knownKinds.has(lower)) return null;
  let kind = lower as PipelineReferenceKind;
  let segments: string[];
  try {
    segments = encoded.map(decodeURIComponent);
  } catch {
    return null;
  }
  if (
    segments.length === 0 ||
    segments.some((segment) => !segment || /[\u0000-\u001f]/.test(segment))
  )
    return null;
  if (kind === "thread") {
    if (segments[0] === "new") return null;
    if (segments.length === 3 && segments[1] === "message") {
      kind = "message";
      segments = [segments[0]!, segments[2]!];
    }
  }
  const expected = kind === "file" ? segments.length : kind === "message" ? 2 : 1;
  if (segments.length !== expected) return null;
  if (kind === "bws" && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(segments[0]!)) return null;
  return { kind, id: segments.join("/"), segments, uri: formatReferenceUri(kind, ...segments) };
}

export function formatReferenceToken(label: string, uri: string): string {
  const clean = label
    .replace(/[[\]()]|\s+/g, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 80)
    .trimEnd();
  return `@[${clean || "Reference"}](${parseReferenceUri(uri)?.uri ?? uri})`;
}

interface InlineReference {
  label: string;
  ref: ParsedReference;
  start: number;
  end: number;
}

export function extractReferences(text: string): InlineReference[] {
  const tokens: InlineReference[] = [];
  for (let index = text.indexOf("@["); index >= 0; index = text.indexOf("@[", index + 2)) {
    const match = inlineToken.exec(text.slice(index, index + 4400));
    if (!match) continue;
    const ref = parseReferenceUri(match[2]);
    if (!ref) continue;
    const end = index + match[0].length;
    tokens.push({ label: match[1]!, ref, start: index, end });
    index = end - 2;
  }
  return tokens;
}

export function readableReferenceText(text: string) {
  return replaceReferenceTokens(text)
    .replace(/(?:pipeline|alma):\/\/([a-z]+)\/[\w%./~-]+/gi, "$1")
    .replace(/\bturn:[\w%-]+/g, "turn");
}

export function extractReferenceUris(text: string): string[] {
  return [...new Set(extractReferences(text).map(({ ref }) => ref.uri))];
}

export function replaceReferenceTokens(
  text: string,
  render: (token: InlineReference) => string = ({ label }) => `@${label}`,
): string {
  let output = "";
  let cursor = 0;
  for (const token of extractReferences(text)) {
    output += text.slice(cursor, token.start) + render(token);
    cursor = token.end;
  }
  return output + text.slice(cursor);
}

const aliases: Record<PipelineReferenceKind, readonly string[]> = {
  crystal: ["cry", "结晶", "晶", "結晶"],
  file: ["f", "path", "文件"],
  thread: ["chat", "t", "会话", "线程", "对话"],
  message: ["msg", "m", "消息"],
  snippet: ["quote", "片段", "引用"],
  bundle: ["bun", "记录束", "束"],
  bws: ["密钥", "密鑰"],
  review: ["评审", "審查"],
  feishu: ["飞书", "飛書"],
  scratch: ["临时", "临时参考", "暂存"],
};
const kindsByPrefix = new Map(
  PIPELINE_REFERENCE_KINDS.flatMap((kind) =>
    [kind, ...aliases[kind]].map((prefix) => [prefix, kind] as const),
  ),
);

export function parsePickerQuery(raw: string): {
  kind: PipelineReferenceKind | null;
  query: string;
} {
  const value = raw.trimStart().replace(/^@/, "");
  const colon = value.search(/[:：]/);
  if (colon > 0 && colon <= 24) {
    const kind = kindsByPrefix.get(value.slice(0, colon).toLowerCase().replace(/\s+/g, ""));
    if (kind) return { kind, query: value.slice(colon + 1) };
  }
  return { kind: null, query: value };
}

export function cjkBigrams(text: string): string[] {
  return (text.match(/\p{Script=Han}+/gu) ?? []).flatMap((run) => {
    const chars = Array.from(run);
    return chars.slice(1).map((char, index) => chars[index] + char);
  });
}

const HAN_RE = /\p{Script=Han}/u;
const SINGLE_HAN_RE = /^\p{Script=Han}$/u;

let lastFuzzyQuery:
  | {
      readonly raw: string;
      readonly needle: string;
      readonly terms: readonly string[];
      readonly hasSurrogates: boolean;
    }
  | undefined;

function prepareFuzzyQuery(query: string) {
  if (lastFuzzyQuery?.raw === query) return lastFuzzyQuery;
  const needle = query.trim().toLowerCase();
  let terms: string[] = [];
  let hasSurrogates = false;
  if (needle) {
    const words = needle.split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      if (word.length >= 2 && !HAN_RE.test(word)) terms.push(word);
    }
    for (const bigram of cjkBigrams(needle)) terms.push(bigram);
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      if (SINGLE_HAN_RE.test(word)) terms.push(word);
    }
    for (let i = 0; i < needle.length; i++) {
      const code = needle.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdfff) {
        hasSurrogates = true;
        break;
      }
    }
  }
  lastFuzzyQuery = { raw: query, needle, terms, hasSurrogates };
  return lastFuzzyQuery;
}

export function fuzzyScore(
  query: string,
  ...fields: readonly (string | null | undefined)[]
): number {
  const { needle, terms, hasSurrogates } = prepareFuzzyQuery(query);
  if (!needle) return 1;
  const needleLen = needle.length;
  const termCount = terms.length;
  let best = 0;
  for (let index = 0; index < fields.length; index++) {
    const raw = fields[index];
    if (!raw) continue;
    const weight = index === 0 ? 1 : index === 1 ? 0.9 : 0.6;
    if (100 * weight <= best) continue;
    const field = raw.toLowerCase();
    if (field === needle) {
      best = 100 * weight;
      continue;
    }
    const offset = field.indexOf(needle);
    if (offset === 0) {
      const candidate = 80 * weight;
      if (candidate > best) best = candidate;
      continue;
    }
    if (offset > 0) {
      const candidate = (60 - Math.min(30, offset)) * weight;
      if (candidate > best) best = candidate;
      continue;
    }
    let matchedSubseq = false;
    if (!hasSurrogates) {
      let pos = 0;
      matchedSubseq = true;
      for (let k = 0; k < needleLen; k++) {
        const at = field.indexOf(needle[k]!, pos);
        if (at < 0) {
          matchedSubseq = false;
          break;
        }
        pos = at + 1;
      }
    } else {
      let consumed = 0;
      for (const char of field) {
        if (char === needle[consumed]) consumed++;
        if (consumed === needleLen) {
          matchedSubseq = true;
          break;
        }
      }
    }
    if (matchedSubseq) {
      const candidate = 20 * weight;
      if (candidate > best) best = candidate;
      continue;
    }
    if (termCount >= 2) {
      let hits = 0;
      for (let t = 0; t < termCount; t++) {
        if (field.includes(terms[t]!)) hits++;
      }
      const ratio = hits / termCount;
      if (hits >= 2 || ratio >= 0.5) {
        const candidate = (10 + 30 * ratio) * weight;
        if (candidate > best) best = candidate;
      }
    }
  }
  return best;
}

export function rankReferenceCandidates<
  T extends { uri: string; score: number; updatedAt: string; backlinkCount: number },
>(candidates: readonly T[], limit: number): T[] {
  return candidates
    .filter((candidate) => candidate.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.backlinkCount - a.backlinkCount ||
        a.uri.localeCompare(b.uri),
    )
    .slice(0, limit);
}
