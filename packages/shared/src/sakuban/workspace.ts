import { chapterKeyOf, parseChapter, slugify } from "./parse.ts";
import type { Chapter, LinkTarget, ResolvedLink, Section, SpecFileData } from "./types.ts";

export interface SpecWorkspace {
  chapters: Chapter[];
  chapterByKey: Map<string, Chapter>;
  sectionByRef: Map<string, Section>;
  sections: Section[];
}

export function comparePaths(a: string, b: string): number {
  const as = a.toLowerCase().split("/");
  const bs = b.toLowerCase().split("/");
  for (let i = 0; i < Math.min(as.length, bs.length); i++) {
    const diff = compareNatural(as[i] ?? "", bs[i] ?? "");
    if (diff !== 0) return diff;
  }
  if (as.length !== bs.length) return as.length - bs.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNatural(a: string, b: string): number {
  const ax = a.match(/\d+|\D+/g) ?? [];
  const bx = b.match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(ax.length, bx.length); i++) {
    const aPart = ax[i] ?? "";
    const bPart = bx[i] ?? "";
    const an = /^\d/.test(aPart);
    const bn = /^\d/.test(bPart);
    if (an && bn) {
      const diff = Number(aPart) - Number(bPart);
      if (diff !== 0) return diff;
    } else if (aPart !== bPart) {
      return aPart < bPart ? -1 : 1;
    }
  }
  return ax.length - bx.length;
}

function unchangedChapter(previous: SpecWorkspace | undefined, file: SpecFileData): Chapter | null {
  const known = previous?.chapterByKey.get(chapterKeyOf(file.path));
  return known &&
    known.path === file.path &&
    known.hash === file.hash &&
    known.content === file.content
    ? known
    : null;
}

export function buildWorkspace(files: SpecFileData[], previous?: SpecWorkspace): SpecWorkspace {
  const reused = new Set<Chapter>();
  const chapters = [...files]
    .sort((a, b) => comparePaths(a.path, b.path))
    .map((file) => {
      const known = unchangedChapter(previous, file);
      if (!known || reused.has(known)) return parseChapter(file);
      reused.add(known);
      return known;
    });
  const chapterByKey = new Map<string, Chapter>();
  const sectionByRef = new Map<string, Section>();
  const sections: Section[] = [];
  for (const chapter of chapters) {
    chapterByKey.set(chapter.key, chapter);
    for (const section of chapter.sections) {
      sectionByRef.set(section.ref, section);
      sections.push(section);
    }
  }
  const ws = { chapters, chapterByKey, sectionByRef, sections };
  if (previous) indexWorkspace(ws, previous);
  return ws;
}

export function splitRef(ref: string): { chapterKey: string; sectionId: string | null } {
  const hash = ref.indexOf("#");
  if (hash === -1) return { chapterKey: ref, sectionId: null };
  return { chapterKey: ref.slice(0, hash), sectionId: ref.slice(hash + 1) || null };
}

export function getSection(ws: SpecWorkspace, ref: string | null | undefined): Section | null {
  return ref ? (ws.sectionByRef.get(ref) ?? null) : null;
}

export function sectionInChapter(chapter: Chapter, id: string): Section | null {
  return chapter.sections.find((s) => s.id === id) ?? null;
}

interface Named {
  ref: string;
  chapterKey: string;
  id: string;
}

interface ChapterNames {
  signature: string;
  all: Named[];
  byId: Map<string, Named>;
  bySlug: Map<string, Named[]>;
}

interface LinkIndex {
  signatures: readonly string[];
  keyByAlias: Map<string, string>[];
  chapters: Map<string, ChapterNames>;
  sectionsById: Map<string, Named[]>;
}

const namesByChapter = new WeakMap<Chapter, ChapterNames>();
const linkIndexes = new WeakMap<SpecWorkspace, LinkIndex>();

function appendTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function namesOf(chapter: Chapter): ChapterNames {
  const known = namesByChapter.get(chapter);
  if (known) return known;
  const all: Named[] = [];
  const byId = new Map<string, Named>();
  const bySlug = new Map<string, Named[]>();
  const pairs: string[] = [chapter.key];
  for (const section of chapter.sections) {
    const named = { ref: section.ref, chapterKey: section.chapterKey, id: section.id };
    all.push(named);
    const slug = slugify(section.title);
    if (!byId.has(section.id)) byId.set(section.id, named);
    appendTo(bySlug, slug, named);
    pairs.push(section.id, slug);
  }
  const names = { signature: JSON.stringify(pairs), all, byId, bySlug };
  namesByChapter.set(chapter, names);
  return names;
}

function sameNames(index: LinkIndex, names: ChapterNames[]): boolean {
  return (
    index.signatures.length === names.length &&
    names.every((n, i) => n.signature === index.signatures[i])
  );
}

function buildLinkIndex(chapters: Chapter[], names: ChapterNames[]): LinkIndex {
  const keyByAlias = [
    new Map<string, string>(),
    new Map<string, string>(),
    new Map<string, string>(),
  ];
  const byKey = new Map<string, ChapterNames>();
  const sectionsById = new Map<string, Named[]>();
  chapters.forEach((chapter, i) => {
    chapterAliases(chapter.key).forEach((alias, rank) => {
      const map = keyByAlias[rank];
      if (map && !map.has(alias)) map.set(alias, chapter.key);
    });
    const chapterName = names[i];
    if (chapterName) {
      byKey.set(chapter.key, chapterName);
      for (const named of chapterName.all) appendTo(sectionsById, named.id, named);
    }
  });
  return {
    signatures: names.map((n) => n.signature),
    keyByAlias,
    chapters: byKey,
    sectionsById,
  };
}

function indexWorkspace(ws: SpecWorkspace, previous?: SpecWorkspace): LinkIndex {
  const names = ws.chapters.map(namesOf);
  const prior = previous && linkIndexes.get(previous);
  const index = prior && sameNames(prior, names) ? prior : buildLinkIndex(ws.chapters, names);
  linkIndexes.set(ws, index);
  return index;
}

function linkIndexOf(ws: SpecWorkspace): LinkIndex {
  return linkIndexes.get(ws) ?? indexWorkspace(ws);
}

export function getAncestors(ws: SpecWorkspace, section: Section): Section[] {
  const chain: Section[] = [];
  let parentId = section.parentId;
  while (parentId) {
    const parent = ws.sectionByRef.get(`${section.chapterKey}#${parentId}`);
    if (!parent) break;
    chain.unshift(parent);
    parentId = parent.parentId;
  }
  return chain;
}

export function getDescendants(ws: SpecWorkspace, section: Section): Section[] {
  const chapter = ws.chapterByKey.get(section.chapterKey);
  if (!chapter) return [];
  return chapter.sections.filter(
    (s) => s.headingLine > section.headingLine && s.headingLine < section.subtreeEndLine,
  );
}

export function getChildren(ws: SpecWorkspace, section: Section): Section[] {
  return section.childIds
    .map((id) => ws.sectionByRef.get(`${section.chapterKey}#${id}`))
    .filter((s): s is Section => Boolean(s));
}

export function getSiblings(ws: SpecWorkspace, section: Section): Section[] {
  const chapter = ws.chapterByKey.get(section.chapterKey);
  if (!chapter) return [];
  return chapter.sections.filter((s) => s.parentId === section.parentId);
}

function chapterNames(key: string): string[] {
  const base = key.split("/").pop() ?? key;
  return [key, base, base.replace(/^\d+[-_. ]*/, "")];
}

function chapterAliases(key: string): string[] {
  return chapterNames(key).map((s) => s.toLowerCase());
}

function resolveChapterKey(keys: readonly string[], name: string): string | null {
  const wanted = name.trim().replace(/\.md$/i, "").toLowerCase();
  if (!wanted) return null;
  for (let rank = 0; rank < 3; rank++) {
    for (const key of keys) {
      if (chapterAliases(key)[rank] === wanted) return key;
    }
  }
  return null;
}

function resolveChapter(ws: SpecWorkspace, name: string): Chapter | null {
  const wanted = name.trim().replace(/\.md$/i, "").toLowerCase();
  if (!wanted) return null;
  for (const aliases of linkIndexOf(ws).keyByAlias) {
    const key = aliases.get(wanted);
    if (key !== undefined) return ws.chapterByKey.get(key) ?? null;
  }
  return null;
}

export function renamedChapterName(
  keys: readonly string[],
  name: string,
  fromKey: string,
  toKey: string,
): string | null {
  if (resolveChapterKey(keys, name) !== fromKey) return null;
  const core = name.trim();
  const lead = name.slice(0, name.length - name.trimStart().length);
  const trail = name.slice(name.trimEnd().length);
  const extension = /\.md$/i.exec(core)?.[0] ?? "";
  const rank = chapterAliases(fromKey).indexOf(
    core.slice(0, core.length - extension.length).toLowerCase(),
  );
  const after = keys.map((key) => (key === fromKey ? toKey : key));
  const sameForm = chapterNames(toKey)[Math.max(rank, 0)];
  const next = sameForm && resolveChapterKey(after, sameForm) === toKey ? sameForm : toKey;
  return `${lead}${next}${extension}${trail}`;
}

function toSection(section: Named): ResolvedLink {
  return {
    kind: "section",
    ref: section.ref,
    chapterKey: section.chapterKey,
    sectionId: section.id,
  };
}

function pick(matches: Named[]): ResolvedLink | undefined {
  if (matches.length === 1) return toSection(matches[0]!);
  if (matches.length > 1) return { kind: "ambiguous", candidates: matches.map((s) => s.ref) };
  return undefined;
}

function resolveFragment(
  ws: SpecWorkspace,
  chapter: Chapter,
  fragment: string,
): ResolvedLink | undefined {
  const index = linkIndexOf(ws).chapters.get(chapter.key);
  if (!index) return undefined;
  const byId = index.byId.get(fragment);
  if (byId) return toSection(byId);
  return pick(index.bySlug.get(slugify(fragment)) ?? []);
}

export function resolveLink(
  ws: SpecWorkspace,
  fromChapterKey: string,
  link: LinkTarget,
): ResolvedLink {
  if (link.chapter) {
    const chapter = resolveChapter(ws, link.chapter);
    if (!chapter) return { kind: "broken" };
    if (!link.sectionId) return { kind: "chapter", chapterKey: chapter.key };
    return resolveFragment(ws, chapter, link.sectionId) ?? { kind: "broken" };
  }
  if (!link.sectionId) return { kind: "broken" };
  const here = ws.chapterByKey.get(fromChapterKey);
  const local = here && resolveFragment(ws, here, link.sectionId);
  if (local) return local;
  return pick(linkIndexOf(ws).sectionsById.get(link.sectionId) ?? []) ?? { kind: "broken" };
}

export function resolveStoredRef(ws: SpecWorkspace, ref: string): Section | null {
  const exact = ws.sectionByRef.get(ref);
  if (exact) return exact;
  const { sectionId } = splitRef(ref);
  if (!sectionId) return null;
  const moved = ws.sections.filter((s) => s.id === sectionId && s.hasMarker);
  return moved.length === 1 ? (moved[0] ?? null) : null;
}

export type LineageStep =
  | { kind: "preamble"; chapter: Chapter }
  | { kind: "section"; section: Section };

function chapterParent(ws: SpecWorkspace, chapter: Chapter): Section | null {
  if (!chapter.parent) return null;
  const resolved = resolveLink(ws, chapter.key, chapter.parent);
  if (resolved.kind !== "section" || resolved.chapterKey === chapter.key) return null;
  return ws.sectionByRef.get(resolved.ref) ?? null;
}

export function getLineage(ws: SpecWorkspace, section: Section): LineageStep[] {
  const seen = new Set<string>();
  const walk = (s: Section): LineageStep[] => {
    const chapter = ws.chapterByKey.get(s.chapterKey);
    if (!chapter || seen.has(chapter.key)) return [];
    seen.add(chapter.key);
    const steps: LineageStep[] = [];
    const parent = chapterParent(ws, chapter);
    if (parent && !seen.has(parent.chapterKey)) {
      steps.push(...walk(parent), { kind: "section", section: parent });
    }
    if (chapter.preamble) steps.push({ kind: "preamble", chapter });
    for (const ancestor of getAncestors(ws, s)) steps.push({ kind: "section", section: ancestor });
    return steps;
  };
  return walk(section);
}
