import {
  WIKILINK_RE,
  fencedLines,
  getSection,
  resolveLink,
  toLinkTarget,
  type LinkTarget,
  type SpecWorkspace,
} from "@t3tools/shared/sakuban";
import type { Components } from "hast-util-to-jsx-runtime";
import { createContext, useContext, type ReactNode } from "react";

import { createMarkdownRenderer } from "~/components/chat/markdownRenderer";

import "./sakubanCanvas.css";

interface SakubanMarkdownContextValue {
  readonly workspace: SpecWorkspace;
  readonly chapterKey: string;
  readonly onSelectSection: (ref: string) => void;
}

const SakubanMarkdownContext = createContext<SakubanMarkdownContextValue | null>(null);

const WIKI_PREFIX = "#sakuban-wiki?";

function replaceWikilinksInProse(prose: string): string {
  return prose.replace(WIKILINK_RE, (full, rawChapter, rawSection, rawLabel) => {
    const target = toLinkTarget(rawChapter, rawSection, rawLabel);
    if (!target) return full;
    const params = new URLSearchParams();
    if (target.chapter) params.set("c", target.chapter);
    if (target.sectionId) params.set("s", target.sectionId);
    const hasCustomLabel = Boolean(target.label);
    if (!hasCustomLabel) params.set("auto", "1");
    const fallback =
      target.label ??
      (target.chapter && target.sectionId
        ? `${target.chapter}#${target.sectionId}`
        : (target.sectionId ?? target.chapter ?? ""));
    const escapedLabel = fallback.replace(/[[\]\\]/g, "\\$&");
    return `[${escapedLabel}](${WIKI_PREFIX}${params.toString()})`;
  });
}

function replaceWikilinksInLine(line: string): string {
  const inlineCodeRe = /(`+)[^`]*?\1/g;
  let result = "";
  let lastIndex = 0;
  for (const match of line.matchAll(inlineCodeRe)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      result += replaceWikilinksInProse(line.slice(lastIndex, index));
    }
    result += match[0];
    lastIndex = index + match[0].length;
  }
  if (lastIndex < line.length) {
    result += replaceWikilinksInProse(line.slice(lastIndex));
  }
  return result;
}

function wikilinksToMarkdown(text: string): string {
  if (!text.includes("[[")) return text;
  const lines = text.split("\n");
  const fenced = fencedLines(lines);
  return lines
    .map((line, index) => (fenced[index] ? line : replaceWikilinksInLine(line)))
    .join("\n");
}

function sakubanUrlTransform(href: string): string {
  const trimmed = href.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith(WIKI_PREFIX)) return trimmed;
  if (trimmed.startsWith("#") || trimmed.startsWith("/") || trimmed.startsWith("./")) {
    return trimmed;
  }
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  return "";
}

function SakubanWikiLink({
  href,
  children,
}: {
  readonly href: string;
  readonly children: ReactNode;
}) {
  const ctx = useContext(SakubanMarkdownContext);
  const params = new URLSearchParams(href.slice(WIKI_PREFIX.length));
  const target: LinkTarget = {
    chapter: params.get("c"),
    sectionId: params.get("s"),
    label: null,
  };
  const auto = params.get("auto") === "1";

  if (!ctx) {
    return (
      <span data-sakuban="wikilink" data-broken="true">
        {children}
      </span>
    );
  }

  const resolved = resolveLink(ctx.workspace, ctx.chapterKey, target);
  if (resolved.kind === "section") {
    const section = getSection(ctx.workspace, resolved.ref);
    const label = auto && section ? section.title : children;
    return (
      <button
        type="button"
        data-sakuban="wikilink"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          ctx.onSelectSection(resolved.ref);
        }}
      >
        {label}
      </button>
    );
  }

  if (resolved.kind === "chapter") {
    const chapter = ctx.workspace.chapterByKey.get(resolved.chapterKey);
    const firstSection = chapter?.sections[0];
    if (chapter && firstSection) {
      const label = auto ? chapter.title : children;
      return (
        <button
          type="button"
          data-sakuban="wikilink"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            ctx.onSelectSection(firstSection.ref);
          }}
        >
          {label}
        </button>
      );
    }
  }

  return (
    <span data-sakuban="wikilink" data-broken="true">
      {children}
    </span>
  );
}

const BLOCK_COMPONENTS: Partial<Components> = {
  a: ({ href, children }) => {
    if (typeof href === "string" && href.startsWith(WIKI_PREFIX)) {
      return <SakubanWikiLink href={href}>{children}</SakubanWikiLink>;
    }
    if (!href) {
      return <span>{children}</span>;
    }
    return (
      <a href={href} target="_blank" rel="noreferrer noopener" data-sakuban="link">
        {children}
      </a>
    );
  },
  table: ({ children }) => (
    <div data-sakuban="prose-table">
      <table>{children}</table>
    </div>
  ),
};

const INLINE_COMPONENTS: Partial<Components> = {
  ...BLOCK_COMPONENTS,
  p: ({ children }) => <>{children}</>,
};

const blockRenderer = createMarkdownRenderer({
  markdown: {
    math: false,
    breaks: false,
    escapeHtml: true,
    insights: false,
    extensions: {},
  },
  components: BLOCK_COMPONENTS,
  urlTransform: sakubanUrlTransform,
});

const inlineRenderer = createMarkdownRenderer({
  markdown: {
    math: false,
    breaks: false,
    escapeHtml: true,
    insights: false,
    extensions: {},
  },
  components: INLINE_COMPONENTS,
  urlTransform: sakubanUrlTransform,
});

export interface SakubanMarkdownProps {
  readonly text: string;
  readonly workspace: SpecWorkspace;
  readonly chapterKey: string;
  readonly onSelectSection: (ref: string) => void;
  readonly className?: string;
}

export function SakubanMarkdown({
  text,
  workspace,
  chapterKey,
  onSelectSection,
  className,
}: SakubanMarkdownProps) {
  if (!text.trim()) return null;
  const transformed = wikilinksToMarkdown(text);
  const entry = blockRenderer.parse(transformed);
  blockRenderer.remember(entry);

  return (
    <SakubanMarkdownContext.Provider value={{ workspace, chapterKey, onSelectSection }}>
      <div data-sakuban="prose" className={className}>
        {blockRenderer.element(entry)}
      </div>
    </SakubanMarkdownContext.Provider>
  );
}

export function SakubanInlineMarkdown({
  text,
  workspace,
  chapterKey,
  onSelectSection,
}: Omit<SakubanMarkdownProps, "className">) {
  const transformed = wikilinksToMarkdown(text);
  const entry = inlineRenderer.parse(transformed);
  inlineRenderer.remember(entry);

  return (
    <SakubanMarkdownContext.Provider value={{ workspace, chapterKey, onSelectSection }}>
      {inlineRenderer.element(entry)}
    </SakubanMarkdownContext.Provider>
  );
}
