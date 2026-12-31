export const SECTION_STATUSES = ["draft", "ready", "in-progress", "done", "blocked"] as const;
export type SectionStatus = (typeof SECTION_STATUSES)[number];

export interface SpecFileData {
  path: string;
  content: string;
  hash: string;
  mtimeMs: number;
}

export interface SectionMarker {
  prefix: string;
  id: string;
  status: SectionStatus | null;
  extra: Array<[name: string, value: string]>;
}

export interface Section {
  id: string;
  ref: string;
  chapterKey: string;
  level: number;
  title: string;
  status: SectionStatus | null;
  hasMarker: boolean;
  marker: SectionMarker | null;
  parentId: string | null;
  childIds: string[];
  depth: number;
  headingLine: number;
  ownEndLine: number;
  subtreeEndLine: number;
  body: string;
  links: LinkTarget[];
  pinned: boolean;
}

export interface Chapter {
  key: string;
  path: string;
  title: string;
  hash: string;
  content: string;
  lines: string[];
  eol: "\n" | "\r\n";
  frontmatter: Record<string, string>;
  frontmatterEndLine: number;
  preamble: string;
  sections: Section[];
  preambleLinks: LinkTarget[];
  pinned: boolean;
  parent: LinkTarget | null;
  bomLength: number;
}

export interface LinkTarget {
  chapter: string | null;
  sectionId: string | null;
  label: string | null;
}

export type ResolvedLink =
  | { kind: "section"; ref: string; chapterKey: string; sectionId: string }
  | { kind: "chapter"; chapterKey: string }
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "broken" };

export type RunScope = "slice" | "chain";

export type ContextRole = "pinned" | "preamble" | "lineage" | "reference" | "target";

export type ContextDiffKind = "modified" | "added" | "removed";

export interface ContextDiffChange {
  readonly ref: string;
  readonly title: string;
  readonly role: ContextRole;
  readonly kind: ContextDiffKind;
  readonly beforeText: string | null;
  readonly afterText: string | null;
}

export interface ContextPart {
  role: ContextRole;
  ref: string;
  title: string;
  chars: number;
  hash: string;
}

export interface CompiledContext {
  targetRef: string;
  scope: RunScope;
  revision: string;
  text: string;
  chars: number;
  parts: ContextPart[];
  includedRefs: string[];
  coveredRefs: string[];
}

export interface GitState {
  branch: string | null;
  head: string | null;
  dirtySpecFiles: string[];
}

export interface Commit {
  sha: string;
  shortSha: string;
  author: string;
  date: string;
  subject: string;
}

export interface SectionVersion {
  commit: Commit | null;
  title: string;
  source: string;
}

export interface WriteFileRequest {
  path: string;
  content: string;
  baseHash: string | null;
}

export interface WriteFileConflict {
  error: "conflict";
  file: SpecFileData | null;
}

export type ProposalDecision = "accepted" | "declined";

export type CardLight = "selected" | "within" | "lineage" | "near" | "far";

export interface ColumnGroup {
  key: string;
  chapterKey: string;
  parentRef: string | null;
  label: string | null;
  preamble: string | null;
  sections: Section[];
  slot?: string;
}

export interface SpecColumn {
  depth: number;
  groups: ColumnGroup[];
}
