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

export function fuzzyScore(
  query: string,
  ...fields: readonly (string | null | undefined)[]
): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return 1;
  const terms = [
    ...needle.split(/\s+/).filter((word) => word.length >= 2 && !/\p{Script=Han}/u.test(word)),
    ...cjkBigrams(needle),
    ...needle.split(/\s+/).filter((word) => /^\p{Script=Han}$/u.test(word)),
  ];
  return Math.max(
    0,
    ...fields.map((raw, index) => {
      if (!raw) return 0;
      const field = raw.toLowerCase();
      const weight = index === 0 ? 1 : index === 1 ? 0.9 : 0.6;
      const offset = field.indexOf(needle);
      if (field === needle) return 100 * weight;
      if (offset === 0) return 80 * weight;
      if (offset > 0) return (60 - Math.min(30, offset)) * weight;
      let consumed = 0;
      for (const char of field) {
        if (char === needle[consumed]) consumed++;
        if (consumed === needle.length) return 20 * weight;
      }
      const hits = terms.filter((term) => field.includes(term)).length;
      const ratio = hits / terms.length;
      return terms.length >= 2 && (hits >= 2 || ratio >= 0.5) ? (10 + 30 * ratio) * weight : 0;
    }),
  );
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
