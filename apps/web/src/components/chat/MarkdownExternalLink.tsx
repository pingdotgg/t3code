import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { GlobeIcon } from "lucide-react";
import { Children, cloneElement, isValidElement, memo, useState, type ReactNode } from "react";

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

function slashBreakableWord(word: string, budget: { remaining: number }): ReactNode {
  if (!word.includes("/") || budget.remaining <= 0) return word;
  const parts: ReactNode[] = [];
  let start = 0;
  for (const match of word.matchAll(/\/+/g)) {
    if (budget.remaining <= 0) break;
    const end = match.index + match[0].length;
    if (end === word.length) continue;
    // Keep leading and protocol slashes attached to the segment that follows.
    if (match.index === 0 || word[match.index - 1] === ":") continue;
    parts.push(word.slice(start, end), <wbr key={end} />);
    start = end;
    budget.remaining -= 1;
  }
  if (parts.length === 0) return word;
  parts.push(word.slice(start));
  return parts;
}

// Keep short labels such as PR numbers intact in narrow table columns.
function breakableExternalLinkText(
  text: string,
  leadingLength: number,
  budget: { remaining: number },
): ReactNode[] {
  return Array.from(text.matchAll(/\s+|\S+/g), ({ 0: word, index: start }) =>
    word.length + (start === 0 ? leadingLength : 0) < BREAKABLE_WORD_MIN_LENGTH ? (
      word
    ) : (
      <span key={start} className="[overflow-wrap:anywhere]">
        {slashBreakableWord(word, budget)}
      </span>
    ),
  );
}

function breakableExternalLinkChild(node: ReactNode, budget: { remaining: number }): ReactNode {
  if (typeof node === "string") {
    return breakableExternalLinkText(node, 0, budget);
  }
  if (
    isValidElement<{ children?: ReactNode }>(node) &&
    typeof node.type === "string" &&
    node.props.children !== undefined
  ) {
    return cloneElement(
      node,
      undefined,
      Children.map(node.props.children, (child) => breakableExternalLinkChild(child, budget)),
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
  const budget = { remaining: MAX_SLASH_BREAK_OPPORTUNITIES };

  if (plainText) {
    const leadingLength = leadingExternalLinkTextLength(plainText);
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} />
          {plainText.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(plainText.slice(leadingLength), leadingLength, budget)}
      </>
    );
  }

  const childNodes = Children.toArray(children);
  const firstChild = childNodes[0];

  if (typeof firstChild === "string" && firstChild.length > 0) {
    const leadingLength = leadingExternalLinkTextLength(firstChild);
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} />
          {firstChild.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(firstChild.slice(leadingLength), leadingLength, budget)}
        {childNodes.slice(1).map((child) => breakableExternalLinkChild(child, budget))}
      </>
    );
  }

  return (
    <>
      <span className="[overflow-wrap:anywhere]">
        <MarkdownLinkFavicon host={host} />
        {breakableExternalLinkChild(firstChild, budget)}
      </span>
      {childNodes.slice(1).map((child) => breakableExternalLinkChild(child, budget))}
    </>
  );
}
