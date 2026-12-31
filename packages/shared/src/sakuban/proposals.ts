import { sectionSource } from "./edit.ts";
import { parseChapter } from "./parse.ts";
import type { Chapter, Section } from "./types.ts";

export type ProposalKind = "change" | "add" | "remove" | "new-chapter" | "remove-chapter";

export interface ProposalFile {
  path: string;
  base: string | null;
  proposed: string | null;
}

export interface Proposal {
  key: string;
  kind: ProposalKind;
  path: string;
  sectionId: string | null;
  title: string;
  base: string;
  current: string;
  proposed: string;
  insert: string | null;
  beforeId: string | null;
  edited: boolean;
}

export interface ProposalSet {
  proposals: Proposal[];
  beyond: string[];
}

const proposalOf = (
  path: string,
  kind: ProposalKind,
  id: string | null,
  title: string,
  rest: Pick<
    Proposal,
    "sectionId" | "base" | "current" | "proposed" | "insert" | "beforeId" | "edited"
  >,
): Proposal => ({ key: id === null ? path : `${path}#${id}`, kind, path, title, ...rest });

const ownText = (chapter: Chapter, section: Section, end = section.ownEndLine): string => {
  let last = end - 1;
  while (last > section.headingLine && (chapter.lines[last] ?? "").trim() === "") last--;
  return chapter.lines.slice(section.headingLine, last + 1).join("\n");
};

function subtreeSource(chapter: Chapter, section: Section): string {
  return chapter.sections
    .filter((s) => s.headingLine >= section.headingLine && s.headingLine < section.subtreeEndLine)
    .map((s) => sectionSource(chapter, s))
    .join("\n\n");
}

function opening(chapter: Chapter): string {
  return chapter.lines
    .slice(0, chapter.sections[0]?.headingLine ?? chapter.lines.length)
    .join("\n")
    .trim();
}

function chapterProposals(file: ProposalFile, now: string, out: Proposal[]): boolean {
  const { path } = file;
  const base = file.base === null ? null : parseChapter({ path, content: file.base });
  const mine = parseChapter({ path, content: now });
  const theirs = parseChapter({ path, content: file.proposed ?? "" });
  const baseById = new Map((base?.sections ?? []).map((s) => [s.id, s]));
  const mineById = new Map(mine.sections.map((s) => [s.id, s]));
  const theirIds = new Set(theirs.sections.map((s) => s.id));
  let beyond = false;

  theirs.sections.forEach((section, index) => {
    const proposed = sectionSource(theirs, section);
    const before = baseById.get(section.id);
    if (before && sectionSource(base!, before) === proposed) return;
    const current = mineById.get(section.id);
    if (current) {
      const text = sectionSource(mine, current);
      if (text === proposed) return;
      const baseText = before ? sectionSource(base!, before) : "";
      out.push(
        proposalOf(path, "change", section.id, section.title, {
          sectionId: section.id,
          base: baseText,
          current: text,
          proposed,
          insert: null,
          beforeId: null,
          edited: !before || text !== baseText,
        }),
      );
    } else if (before) {
      beyond = true;
    } else {
      const next = theirs.sections.slice(index + 1).find((s) => mineById.has(s.id));
      out.push(
        proposalOf(path, "add", section.id, section.title, {
          sectionId: null,
          base: "",
          current: "",
          proposed,
          insert: ownText(theirs, section),
          beforeId: next?.id ?? null,
          edited: false,
        }),
      );
    }
  });

  for (const section of base?.sections ?? []) {
    if (theirIds.has(section.id)) continue;
    const current = mineById.get(section.id);
    if (!current) continue;
    const parent = section.parentId;
    if (parent !== null && !theirIds.has(parent) && mineById.has(parent)) continue;
    const beneath = base!.sections.filter(
      (s) => s.headingLine > section.headingLine && s.headingLine < section.subtreeEndLine,
    );
    if (beneath.some((s) => theirIds.has(s.id))) {
      beyond = true;
      continue;
    }
    const text = subtreeSource(mine, current);
    const baseText = subtreeSource(base!, section);
    out.push(
      proposalOf(path, "remove", section.id, section.title, {
        sectionId: section.id,
        base: baseText,
        current: text,
        proposed: "",
        insert: null,
        beforeId: null,
        edited: text !== baseText,
      }),
    );
  }

  if (opening(theirs) !== opening(mine) && (!base || opening(theirs) !== opening(base)))
    beyond = true;
  const shared = (chapter: Chapter) =>
    chapter.sections
      .map((s) => s.id)
      .filter((id) => theirIds.has(id) && mineById.has(id) && baseById.has(id));
  if (
    base &&
    shared(theirs).join("\n") !== shared(base).join("\n") &&
    shared(theirs).join("\n") !== shared(mine).join("\n")
  ) {
    beyond = true;
  }
  return beyond;
}

export function listProposals(
  files: ProposalFile[],
  current: (path: string) => string | null,
): ProposalSet {
  const proposals: Proposal[] = [];
  const beyond: string[] = [];
  for (const file of files) {
    const { path } = file;
    const now = current(path);
    if (file.proposed === null) {
      if (now !== null) {
        proposals.push(
          proposalOf(path, "remove-chapter", null, path, {
            sectionId: null,
            base: file.base ?? "",
            current: now,
            proposed: "",
            insert: null,
            beforeId: null,
            edited: now !== file.base,
          }),
        );
      }
    } else if (now === null) {
      if (file.base === null) {
        const title = parseChapter({ path, content: file.proposed }).title;
        proposals.push(
          proposalOf(path, "new-chapter", null, title, {
            sectionId: null,
            base: "",
            current: "",
            proposed: file.proposed,
            insert: file.proposed,
            beforeId: null,
            edited: false,
          }),
        );
      } else {
        beyond.push(path);
      }
    } else if (now !== file.proposed && chapterProposals(file, now, proposals)) {
      beyond.push(path);
    }
  }
  return { proposals, beyond };
}
