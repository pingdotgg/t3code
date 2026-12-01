import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { GlobeIcon } from "lucide-react";
import {
  Children,
  cloneElement,
  Fragment,
  isValidElement,
  memo,
  useState,
  type ReactNode,
} from "react";

import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

import { cn } from "../../lib/utils";
import { sourceControlIcon } from "../../sourceControlPresentation";

// Inline-level and selectable: triple-click selection stops at block-level and select-none boxes.
const MARKDOWN_LINK_FAVICON_CLASS_NAME = "inline-block size-[14px] [vertical-align:-0.125em]";

const failedFaviconHosts = new Set<string>();

function sourceControlHostIcon(host: string): ReactNode {
  const definition = sourceControlClients.findByPublicDomain(host);
  if (definition === undefined) return null;
  const Icon = sourceControlIcon(definition);
  return <Icon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />;
}

const MarkdownLinkFavicon = memo(function MarkdownLinkFavicon({ host }: { host: string }) {
  const [failedHost, setFailedHost] = useState<string | null>(null);
  const brandIcon = sourceControlHostIcon(host);
  const faviconUrl = brandIcon ? null : faviconUrlForOrigin(`https://${host}`);
  return (
    <span className="ms-[0.25em] me-[0.2em]" aria-hidden>
      {brandIcon ? (
        brandIcon
      ) : faviconUrl === null || failedHost === host || failedFaviconHosts.has(host) ? (
        <GlobeIcon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />
      ) : (
        <img
          src={faviconUrl}
          alt=""
          loading="lazy"
          draggable={false}
          className={cn(MARKDOWN_LINK_FAVICON_CLASS_NAME, "rounded-sm")}
          onError={() => {
            failedFaviconHosts.add(host);
            setFailedHost(host);
          }}
        />
      )}
    </span>
  );
});

function leadingExternalLinkTextLength(text: string): number {
  const protocol = /^(?:https?:\/\/|\/\/)/i.exec(text)?.[0];
  if (protocol) return protocol.length;
  // A whole code point, so a surrogate pair is not split across elements.
  return Array.from(text.slice(0, 2))[0]?.length ?? 0;
}

const BREAKABLE_WORD_MIN_LENGTH = 17;
const MAX_SLASH_BREAK_OPPORTUNITIES = 64;

interface BreakableLinkLayout {
  readonly longWords: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  readonly slashBreaks: ReadonlyArray<number>;
}

// Keep short labels such as PR numbers intact in narrow table columns.
function computeBreakableLinkLayout(text: string): BreakableLinkLayout {
  const longWords: Array<{ start: number; end: number }> = [];
  const slashBreaks: number[] = [];
  for (const { 0: word, index: wordStart } of text.matchAll(/\S+/g)) {
    if (word.length < BREAKABLE_WORD_MIN_LENGTH) continue;
    longWords.push({ start: wordStart, end: wordStart + word.length });
    if (!word.includes("/") || slashBreaks.length >= MAX_SLASH_BREAK_OPPORTUNITIES) continue;
    for (const match of word.matchAll(/\/+/g)) {
      if (slashBreaks.length >= MAX_SLASH_BREAK_OPPORTUNITIES) break;
      const end = match.index + match[0].length;
      if (end === word.length) continue;
      // Keep leading and protocol slashes attached to the segment that follows.
      if (match.index === 0 || word[match.index - 1] === ":") continue;
      slashBreaks.push(wordStart + end);
    }
  }
  return { longWords, slashBreaks };
}

function renderBreakableTextSlice(
  text: string,
  sliceStart: number,
  layout: BreakableLinkLayout,
): ReactNode {
  if (layout.longWords.length === 0) return text;
  const parts: ReactNode[] = [];
  let changed = false;
  for (const { 0: token, index: tokenOffset } of text.matchAll(/\s+|\S+/g)) {
    const tokenStart = sliceStart + tokenOffset;
    const tokenEnd = tokenStart + token.length;
    const isLongWord = layout.longWords.some(
      (span) => tokenStart >= span.start && tokenEnd <= span.end,
    );
    if (!isLongWord) {
      parts.push(token);
      continue;
    }
    changed = true;
    const segments: ReactNode[] = [];
    let cursor = tokenStart;
    for (const breakAt of layout.slashBreaks) {
      if (breakAt <= tokenStart) continue;
      if (breakAt > tokenEnd) break;
      segments.push(token.slice(cursor - tokenStart, breakAt - tokenStart), <wbr key={breakAt} />);
      cursor = breakAt;
    }
    if (cursor < tokenEnd) {
      segments.push(token.slice(cursor - tokenStart));
    }
    parts.push(
      <span key={tokenStart} className="[overflow-wrap:anywhere]">
        {segments}
      </span>,
    );
  }
  return changed ? parts : text;
}

function collectExternalLinkText(nodes: ReadonlyArray<ReactNode>): string {
  let text = "";
  for (const node of nodes) {
    if (typeof node === "string") {
      text += node;
    } else if (
      isValidElement<{ children?: ReactNode }>(node) &&
      typeof node.type === "string" &&
      node.props.children !== undefined
    ) {
      text += collectExternalLinkText(Children.toArray(node.props.children));
    } else {
      // Atomic elements (such as custom inline code or images) break word continuity.
      text += " ";
    }
  }
  return text;
}

function renderBreakableExternalLinkChild(
  node: ReactNode,
  cursor: { offset: number },
  layout: BreakableLinkLayout,
): ReactNode {
  if (typeof node === "string") {
    const start = cursor.offset;
    cursor.offset += node.length;
    const rendered = renderBreakableTextSlice(node, start, layout);
    return Array.isArray(rendered) ? <Fragment key={start}>{rendered}</Fragment> : rendered;
  }
  if (
    isValidElement<{ children?: ReactNode }>(node) &&
    typeof node.type === "string" &&
    node.props.children !== undefined
  ) {
    const transformed = Children.toArray(node.props.children).map((child) =>
      renderBreakableExternalLinkChild(child, cursor, layout),
    );
    return cloneElement(node, undefined, transformed);
  }
  const start = cursor.offset;
  cursor.offset += 1;
  if (isValidElement(node) && typeof node.type !== "string") {
    return (
      <span key={node.key ?? start} className="[overflow-wrap:anywhere]">
        {node}
      </span>
    );
  }
  return node;
}

export function MarkdownExternalLinkContent({
  host,
  plainText,
  children,
}: {
  host: string;
  plainText: string | null;
  children: ReactNode;
}) {
  if (plainText) {
    const leadingLength = leadingExternalLinkTextLength(plainText);
    const layout = computeBreakableLinkLayout(plainText);
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} />
          {plainText.slice(0, leadingLength)}
        </span>
        {renderBreakableTextSlice(plainText.slice(leadingLength), leadingLength, layout)}
      </>
    );
  }

  const childNodes = Children.toArray(children);
  const firstChild = childNodes[0];
  const layout = computeBreakableLinkLayout(collectExternalLinkText(childNodes));

  if (typeof firstChild === "string" && firstChild.length > 0) {
    const leadingLength = leadingExternalLinkTextLength(firstChild);
    const cursor = { offset: firstChild.length };
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} />
          {firstChild.slice(0, leadingLength)}
        </span>
        {renderBreakableTextSlice(firstChild.slice(leadingLength), leadingLength, layout)}
        {childNodes
          .slice(1)
          .map((child) => renderBreakableExternalLinkChild(child, cursor, layout))}
      </>
    );
  }

  const cursor = { offset: 0 };
  return (
    <>
      <span className="[overflow-wrap:anywhere]">
        <MarkdownLinkFavicon host={host} />
        {firstChild !== undefined
          ? renderBreakableExternalLinkChild(firstChild, cursor, layout)
          : null}
      </span>
      {childNodes.slice(1).map((child) => renderBreakableExternalLinkChild(child, cursor, layout))}
    </>
  );
}
