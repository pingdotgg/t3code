import { hashText } from "./hash.ts";
import { formatHeadingLine } from "./parse.ts";
import type {
  Chapter,
  CompiledContext,
  ContextDiffChange,
  ContextPart,
  ContextRole,
  RunScope,
  Section,
} from "./types.ts";
import {
  getChildren,
  getDescendants,
  getLineage,
  getSection,
  getSiblings,
  resolveLink,
  resolveStoredRef,
  type SpecWorkspace,
} from "./workspace.ts";

export interface CompileOptions {
  specDir?: string;
}

const BLOCK_TAGS = [
  "sakuban_run",
  "brief",
  "pinned",
  "lineage",
  "references",
  "outline",
  "target",
  "section",
  "chapter",
  "preamble",
];

function buildBrief(specDir = "spec", tag: (name: string) => string = (name) => name): string {
  return [
    "You are implementing one part of a living specification.",
    "",
    `- The specification is the single source of truth. The <${tag("target")}> block is what to build. <${tag("pinned")}>, <${tag("lineage")}> and <${tag("references")}> are context for understanding it, not additional work. <${tag("outline")}> shows where the target sits; the other entries in it are separate pieces of work.`,
    "- Text inside those blocks is quoted from the specification verbatim.",
    `- The whole specification is in \`${specDir}/\` in your working directory. A ref such as \`03-execution#runs\` means the section with id \`runs\` in \`${specDir}/03-execution.md\`. Read further only when the target requires it.`,
    "- You are in a git worktree created for this run. Work only inside it. Commit your work there with clear messages, and do not push.",
    "- Do not widen the task beyond the target.",
    `- If the specification is ambiguous or wrong, take the most reasonable reading and say so. You may propose changes to it by editing files under \`${specDir}/\`; those edits are shown to the author as proposals, separately from your code.`,
    "- Finish with a short summary: what you built, how you checked it, and any open questions.",
  ].join("\n");
}

function attr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export interface ParsedCompiledContextBlock {
  readonly role: ContextRole;
  readonly ref: string;
  readonly title: string;
  readonly text: string;
}

export interface ParsedCompiledContextPrompt {
  readonly targetRef: string;
  readonly scope: RunScope;
  readonly revision: string;
  readonly blocks: ReadonlyArray<ParsedCompiledContextBlock>;
}

export function parseCompiledContextPrompt(promptText: string): ParsedCompiledContextPrompt | null {
  const rootMatch =
    /^<sakuban_run(-\d+)?\s+target="([^"]+)"\s+scope="(slice|chain)"\s+revision="([^"]+)">\n/.exec(
      promptText,
    );
  if (!rootMatch) return null;

  const suffix = rootMatch[1] ?? "";
  const targetRef = unescapeAttr(rootMatch[2]!);
  const scope = rootMatch[3] as RunScope;
  const revision = unescapeAttr(rootMatch[4]!);
  const blocks: ParsedCompiledContextBlock[] = [];

  const pinnedMatch = new RegExp(`<pinned${suffix}>\\n([\\s\\S]*?)\\n<\\/pinned${suffix}>`).exec(
    promptText,
  );
  if (pinnedMatch) {
    const itemRe = new RegExp(
      `<(section|chapter)${suffix} (?:ref|key)="([^"]+)" title="([^"]*)">\\n([\\s\\S]*?)\\n<\\/\\1${suffix}>`,
      "g",
    );
    for (const m of pinnedMatch[1]!.matchAll(itemRe)) {
      blocks.push({
        role: "pinned",
        ref: unescapeAttr(m[2]!),
        title: unescapeAttr(m[3]!),
        text: m[4]!,
      });
    }
  }

  const lineageMatch = new RegExp(`<lineage${suffix}>\\n([\\s\\S]*?)\\n<\\/lineage${suffix}>`).exec(
    promptText,
  );
  if (lineageMatch) {
    const itemRe = new RegExp(
      `<(preamble|section)${suffix} (?:chapter|ref)="([^"]+)" title="([^"]*)">\\n([\\s\\S]*?)\\n<\\/\\1${suffix}>`,
      "g",
    );
    for (const m of lineageMatch[1]!.matchAll(itemRe)) {
      blocks.push({
        role: m[1] === "preamble" ? "preamble" : "lineage",
        ref: unescapeAttr(m[2]!),
        title: unescapeAttr(m[3]!),
        text: m[4]!,
      });
    }
  }

  const referencesMatch = new RegExp(
    `<references${suffix}>\\n([\\s\\S]*?)\\n<\\/references${suffix}>`,
  ).exec(promptText);
  if (referencesMatch) {
    const itemRe = new RegExp(
      `<(section|chapter)${suffix} (?:ref|key)="([^"]+)" title="([^"]*)">\\n([\\s\\S]*?)\\n<\\/\\1${suffix}>`,
      "g",
    );
    for (const m of referencesMatch[1]!.matchAll(itemRe)) {
      blocks.push({
        role: "reference",
        ref: unescapeAttr(m[2]!),
        title: unescapeAttr(m[3]!),
        text: m[4]!,
      });
    }
  }

  const outlineClose = `</outline${suffix}>`;
  const outlineEnd = promptText.indexOf(outlineClose);
  const targetSearchRegion =
    outlineEnd === -1 ? promptText : promptText.slice(outlineEnd + outlineClose.length);
  const targetMatch = new RegExp(
    `<target${suffix} ref="([^"]+)" title="([^"]*)"[^>]*>\\n([\\s\\S]*?)\\n<\\/target${suffix}>`,
  ).exec(targetSearchRegion);
  if (targetMatch) {
    blocks.push({
      role: "target",
      ref: unescapeAttr(targetMatch[1]!),
      title: unescapeAttr(targetMatch[2]!),
      text: targetMatch[3]!,
    });
  }

  return { targetRef, scope, revision, blocks };
}

function subtreeMarkdown(sections: Section[]): string {
  const lines: string[] = [];
  for (const section of sections) {
    lines.push(formatHeadingLine(section.level, section.title, null));
    if (section.body) lines.push("", section.body);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

function outlineOf(sections: Section[], baseDepth: number): string {
  return sections
    .map((s) => `${"  ".repeat(Math.max(0, s.depth - baseDepth))}- ${s.title} (${s.ref})`)
    .join("\n");
}

interface Block {
  role: ContextRole;
  ref: string;
  title: string;
  open: [name: string, attrs: string];
  text: string;
}

function sectionBlock(
  role: ContextRole,
  section: Section,
  text: string,
  tag = "section",
  extra = "",
): Block {
  return {
    role,
    ref: section.ref,
    title: section.title,
    open: [tag, `ref="${attr(section.ref)}" title="${attr(section.title)}"${extra}`],
    text,
  };
}

function chapterBlock(role: ContextRole, chapter: Chapter, text: string): Block {
  return {
    role,
    ref: chapter.key,
    title: chapter.title,
    open: ["chapter", `key="${attr(chapter.key)}" title="${attr(chapter.title)}"`],
    text,
  };
}

function preambleBlock(chapter: Chapter): Block {
  return {
    role: "preamble",
    ref: chapter.key,
    title: chapter.title,
    open: ["preamble", `chapter="${attr(chapter.key)}" title="${attr(chapter.title)}"`],
    text: chapter.preamble,
  };
}

interface CompiledBlocksResult {
  readonly target: Section;
  readonly pinned: Block[];
  readonly lineageBlocks: Block[];
  readonly referenceBlocks: Block[];
  readonly targetBlock: Block;
  readonly blocks: ReadonlyArray<Block>;
  readonly pinnedSections: Section[];
  readonly lineageSections: Section[];
  readonly sortedReferences: Section[];
  readonly targetSections: Section[];
}

function compileContextBlocks(
  ws: SpecWorkspace,
  targetRef: string,
  scope: RunScope,
): CompiledBlocksResult | null {
  const target = getSection(ws, targetRef);
  if (!target) return null;
  const chapter = ws.chapterByKey.get(target.chapterKey);
  if (!chapter) return null;

  const lineage = getLineage(ws, target);
  const lineageSections = lineage.flatMap((step) =>
    step.kind === "section" ? [step.section] : [],
  );
  const targetSections = [target, ...(scope === "chain" ? getDescendants(ws, target) : [])];
  const present = new Set<string>([...lineageSections, ...targetSections].map((s) => s.ref));
  const order = new Map(ws.sections.map((s, index) => [s.ref, index]));
  const chapterOrder = new Map(ws.chapters.map((c, index) => [c.key, index]));

  const pinned: Block[] = [];
  const pinnedSections: Section[] = [];
  const pinnedChapters = new Set<string>();
  const lineageChapters = new Set(lineageSections.map((s) => s.chapterKey).concat(chapter.key));
  for (const candidate of ws.chapters) {
    if (candidate.pinned && !lineageChapters.has(candidate.key)) {
      pinnedChapters.add(candidate.key);
      pinnedSections.push(...candidate.sections);
      pinned.push(
        chapterBlock(
          "pinned",
          candidate,
          [candidate.preamble, subtreeMarkdown(candidate.sections)].filter(Boolean).join("\n\n"),
        ),
      );
      continue;
    }
    for (const section of candidate.sections) {
      if (!section.pinned || present.has(section.ref) || pinnedSections.includes(section)) continue;
      const subtree = [section, ...getDescendants(ws, section)];
      if (subtree.some((s) => present.has(s.ref))) continue;
      pinnedSections.push(...subtree);
      pinned.push(sectionBlock("pinned", section, subtreeMarkdown(subtree)));
    }
  }
  for (const section of pinnedSections) present.add(section.ref);

  const lineageBlocks: Block[] = lineage.map((step) =>
    step.kind === "preamble"
      ? preambleBlock(step.chapter)
      : sectionBlock("lineage", step.section, step.section.body),
  );

  const referencedSections = new Map<string, Section>();
  const referencedChapters = new Map<string, Chapter>();
  for (const source of targetSections) {
    for (const link of source.links) {
      const resolved = resolveLink(ws, source.chapterKey, link);
      if (resolved.kind === "section" && !present.has(resolved.ref)) {
        const section = ws.sectionByRef.get(resolved.ref);
        if (section) referencedSections.set(section.ref, section);
      } else if (
        resolved.kind === "chapter" &&
        resolved.chapterKey !== chapter.key &&
        !pinnedChapters.has(resolved.chapterKey)
      ) {
        const linked = ws.chapterByKey.get(resolved.chapterKey);
        if (linked) referencedChapters.set(linked.key, linked);
      }
    }
  }
  const referenceBlocks: Block[] = [];
  for (const linked of [...referencedChapters.values()].sort(
    (a, b) => (chapterOrder.get(a.key) ?? 0) - (chapterOrder.get(b.key) ?? 0),
  )) {
    const outline = outlineOf(
      linked.sections.filter((s) => s.depth <= 1),
      0,
    );
    referenceBlocks.push(
      chapterBlock(
        "reference",
        linked,
        [linked.preamble, outline ? `Sections:\n${outline}` : ""].filter(Boolean).join("\n\n"),
      ),
    );
  }
  const sortedReferences = [...referencedSections.values()].sort(
    (a, b) => (order.get(a.ref) ?? 0) - (order.get(b.ref) ?? 0),
  );
  for (const section of sortedReferences) {
    const children = getChildren(ws, section);
    const outline =
      children.length > 0
        ? `Subsections, not included here:\n${outlineOf(children, children[0]!.depth)}`
        : "";
    referenceBlocks.push(
      sectionBlock("reference", section, [section.body, outline].filter(Boolean).join("\n\n")),
    );
  }

  const targetBlock = sectionBlock(
    "target",
    target,
    subtreeMarkdown(targetSections),
    "target",
    ` scope="${scope}"`,
  );

  const blocks = [...pinned, ...lineageBlocks, ...referenceBlocks, targetBlock];

  return {
    target,
    pinned,
    lineageBlocks,
    referenceBlocks,
    targetBlock,
    blocks,
    pinnedSections,
    lineageSections,
    sortedReferences,
    targetSections,
  };
}

const CONTEXT_ROLE_SORT_ORDER: Record<ContextRole, number> = {
  target: 0,
  lineage: 1,
  preamble: 2,
  reference: 3,
  pinned: 4,
};

function matchKey(
  block: { readonly role: ContextRole; readonly ref: string },
  remapChapterFrom?: string,
  remapChapterTo?: string,
): string {
  if (block.role === "target") return "target";
  let normalizedRef = block.ref;
  if (
    (block.role === "lineage" || block.role === "preamble") &&
    remapChapterFrom &&
    remapChapterTo &&
    remapChapterFrom !== remapChapterTo
  ) {
    if (normalizedRef === remapChapterFrom) {
      normalizedRef = remapChapterTo;
    } else if (normalizedRef.startsWith(`${remapChapterFrom}#`)) {
      normalizedRef = `${remapChapterTo}${normalizedRef.slice(remapChapterFrom.length)}`;
    }
  }
  return `${block.role}:${normalizedRef}`;
}

export function diffCompiledContextBlocks(
  beforeBlocks: ReadonlyArray<ParsedCompiledContextBlock>,
  currentWs: SpecWorkspace,
  targetRef: string,
  scope: RunScope,
): {
  readonly targetMissing: boolean;
  readonly resolvedSectionRef: string | null;
  readonly changes: ReadonlyArray<ContextDiffChange>;
} {
  const resolvedTarget = getSection(currentWs, targetRef) ?? resolveStoredRef(currentWs, targetRef);
  const after = resolvedTarget ? compileContextBlocks(currentWs, resolvedTarget.ref, scope) : null;

  if (after === null) {
    const beforeTarget = beforeBlocks.find((b) => b.role === "target");
    const changes: ContextDiffChange[] = beforeTarget
      ? [
          {
            ref: beforeTarget.ref,
            title: beforeTarget.title,
            role: "target",
            kind: "removed",
            beforeText: beforeTarget.text,
            afterText: null,
          },
        ]
      : [];
    return { targetMissing: true, resolvedSectionRef: null, changes };
  }

  const beforeTarget = beforeBlocks.find((b) => b.role === "target");
  const remapChapterFrom = beforeTarget?.ref.split("#")[0];
  const remapChapterTo = after.target.chapterKey;

  const afterBlocks = after.blocks;
  const beforeByKey = new Map(
    beforeBlocks.map((b) => [matchKey(b, remapChapterFrom, remapChapterTo), b]),
  );
  const afterByKey = new Map(afterBlocks.map((b) => [matchKey(b), b]));

  const changes: ContextDiffChange[] = [];

  for (const afterBlock of afterBlocks) {
    const prevBlock = beforeByKey.get(matchKey(afterBlock));
    if (prevBlock !== undefined) {
      if (prevBlock.text !== afterBlock.text) {
        changes.push({
          ref: afterBlock.ref,
          title: afterBlock.title,
          role: afterBlock.role,
          kind: "modified",
          beforeText: prevBlock.text,
          afterText: afterBlock.text,
        });
      }
    } else {
      changes.push({
        ref: afterBlock.ref,
        title: afterBlock.title,
        role: afterBlock.role,
        kind: "added",
        beforeText: null,
        afterText: afterBlock.text,
      });
    }
  }

  for (const beforeBlock of beforeBlocks) {
    if (!afterByKey.has(matchKey(beforeBlock, remapChapterFrom, remapChapterTo))) {
      changes.push({
        ref: beforeBlock.ref,
        title: beforeBlock.title,
        role: beforeBlock.role,
        kind: "removed",
        beforeText: beforeBlock.text,
        afterText: null,
      });
    }
  }

  changes.sort((a, b) => CONTEXT_ROLE_SORT_ORDER[a.role] - CONTEXT_ROLE_SORT_ORDER[b.role]);

  return { targetMissing: false, resolvedSectionRef: after.target.ref, changes };
}

export function diffCompiledContexts(
  beforeWs: SpecWorkspace,
  currentWs: SpecWorkspace,
  targetRef: string,
  scope: RunScope,
): {
  readonly targetMissing: boolean;
  readonly resolvedSectionRef: string | null;
  readonly changes: ReadonlyArray<ContextDiffChange>;
} {
  const before = compileContextBlocks(beforeWs, targetRef, scope);
  return diffCompiledContextBlocks(before?.blocks ?? [], currentWs, targetRef, scope);
}

export function compileContext(
  ws: SpecWorkspace,
  targetRef: string,
  scope: RunScope,
  options: CompileOptions = {},
): CompiledContext | null {
  const compiled = compileContextBlocks(ws, targetRef, scope);
  if (!compiled) return null;
  const {
    target,
    pinned,
    lineageBlocks,
    referenceBlocks,
    targetBlock,
    blocks,
    pinnedSections,
    lineageSections,
    sortedReferences,
    targetSections,
  } = compiled;

  const parent = lineageSections.filter((s) => s.chapterKey === target.chapterKey).pop() ?? null;
  const outlineLines: string[] = [];
  const indent = parent ? "  " : "";
  if (parent) outlineLines.push(`- ${parent.title} (${parent.ref})`);
  for (const sibling of getSiblings(ws, target)) {
    if (sibling !== target) {
      outlineLines.push(`${indent}- ${sibling.title} (${sibling.ref})`);
      continue;
    }
    const children = getChildren(ws, target);
    const note =
      scope === "chain" && children.length > 0
        ? "the target, with everything beneath it"
        : "the target";
    outlineLines.push(`${indent}- ${target.title} (${target.ref})  <- ${note}`);
    for (const child of children) outlineLines.push(`${indent}  - ${child.title} (${child.ref})`);
  }
  const outlineText = [
    scope === "slice"
      ? "Every entry other than the target is a separate slice and is not part of this run, including the sections beneath the target."
      : "Every entry beside the target is a separate piece of work and is not part of this run.",
    outlineLines.join("\n"),
  ].join("\n");

  const briefProbe = buildBrief(options.specDir, (name) => `${name}\u0000`);
  const quoted = [...blocks.map((b) => b.text), outlineText, briefProbe].join("\n");
  let suffix = "";
  const clashes = () =>
    BLOCK_TAGS.some(
      (name) =>
        quoted.includes(`</${name}${suffix}>`) ||
        quoted.includes(`<${name}${suffix}>`) ||
        quoted.includes(`<${name}${suffix} `),
    );
  for (let n = 2; clashes(); n++) suffix = `-${n}`;
  const tag = (name: string) => `${name}${suffix}`;
  const render = (block: Block) =>
    `<${tag(block.open[0])} ${block.open[1]}>\n${block.text}\n</${tag(block.open[0])}>`;
  const group = (name: string, items: Block[]) =>
    items.length > 0 ? [`<${tag(name)}>\n${items.map(render).join("\n")}\n</${tag(name)}>`] : [];

  const parts: ContextPart[] = blocks.map((b) => ({
    role: b.role,
    ref: b.ref,
    title: b.title,
    chars: b.text.length,
    hash: hashText(b.text),
  }));
  const revision = hashText(
    [scope, ...parts.map((p) => `${p.role}:${p.ref}:${p.hash}`)].join("\n"),
  );

  const text = [
    `<${tag("sakuban_run")} target="${attr(target.ref)}" scope="${scope}" revision="${revision}">`,
    `<${tag("brief")}>\n${buildBrief(options.specDir, tag)}\n</${tag("brief")}>`,
    ...group("pinned", pinned),
    ...group("lineage", lineageBlocks),
    ...group("references", referenceBlocks),
    `<${tag("outline")}>\n${outlineText}\n</${tag("outline")}>`,
    render(targetBlock),
    `</${tag("sakuban_run")}>`,
    "",
  ].join("\n");

  return {
    targetRef: target.ref,
    scope,
    revision,
    text,
    chars: text.length,
    parts,
    includedRefs: [
      ...pinnedSections,
      ...lineageSections,
      ...sortedReferences,
      ...targetSections,
    ].map((s) => s.ref),
    coveredRefs: targetSections.map((s) => s.ref),
  };
}

function shortRevision(revision: string): string {
  return revision.slice(0, 8);
}

export interface ContextDrift {
  target: boolean;
  context: string[];
}

export function contextDrift(before: ContextPart[], now: ContextPart[]): ContextDrift | null {
  const key = (p: ContextPart) => `${p.role}:${p.ref}`;
  const then = new Map(before.map((p) => [key(p), p.hash]));
  const current = new Map(now.map((p) => [key(p), p.hash]));
  let target = false;
  const context: string[] = [];
  for (const part of now) {
    if (then.get(key(part)) === part.hash) continue;
    if (part.role === "target") target = true;
    else context.push(part.ref);
  }
  for (const part of before) {
    if (current.has(key(part))) continue;
    if (part.role === "target") target = true;
    else context.push(part.ref);
  }
  return target || context.length > 0 ? { target, context } : null;
}

export interface SpecContinuationInput {
  sectionTitle: string;
  sectionRef: string;
  scope: RunScope;
  previousRevision: string;
  currentContext: CompiledContext;
  changedParts: ContextDrift;
}

export function buildSpecContinuationMessage(input: SpecContinuationInput): string {
  const { sectionTitle, sectionRef, scope, previousRevision, currentContext, changedParts } = input;
  const changes: string[] = [];
  if (changedParts.target) changes.push(`target section (${sectionRef})`);
  if (changedParts.context.length > 0) {
    changes.push(`supporting context (${changedParts.context.join(", ")})`);
  }
  const changeSummary = changes.length > 0 ? changes.join(" and ") : "specification context";

  return [
    `The specification for "${sectionTitle}" (\`${sectionRef}\`, scope: \`${scope}\`) changed since revision \`${shortRevision(previousRevision)}\` -> \`${shortRevision(currentContext.revision)}\`.`,
    `Changed: ${changeSummary}.`,
    "Review the updated specification below and bring your implementation in line with it.",
    "",
    currentContext.text.trimEnd(),
  ].join("\n");
}
