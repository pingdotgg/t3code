import { faviconUrlsForOrigin } from "@t3tools/shared/favicon";
import { GlobeIcon } from "lucide-react";
import { Children, memo, useState, type ReactNode } from "react";

import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

import { cn } from "../../lib/utils";
import { sourceControlIcon } from "../../sourceControlPresentation";

// Inline-level and selectable: triple-click selection stops at block-level and select-none boxes.
const MARKDOWN_LINK_FAVICON_CLASS_NAME = "inline-block size-[14px] [vertical-align:-0.125em]";

const failedFaviconHosts = new Set<string>();
// The candidate that worked, so a remounted link skips the ones that already failed.
const resolvedFaviconIndexByHost = new Map<string, number>();

function sourceControlHostIcon(host: string): ReactNode {
  const definition = sourceControlClients.findByPublicDomain(host);
  if (definition === undefined) return null;
  const Icon = sourceControlIcon(definition);
  return <Icon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />;
}

const MarkdownLinkFavicon = memo(function MarkdownLinkFavicon({
  host,
  origin,
}: {
  host: string;
  origin?: string | undefined;
}) {
  const [faviconStage, setFaviconStage] = useState<{ host: string; index: number } | null>(null);
  const brandIcon = sourceControlHostIcon(host);
  // The link's own scheme and port: a candidate built from the bare host could
  // reach a different service than the one linked to.
  const faviconOrigin = origin ?? `https://${host}`;
  const faviconUrls = brandIcon ? [] : faviconUrlsForOrigin(faviconOrigin);
  const faviconIndex =
    faviconStage?.host === faviconOrigin
      ? faviconStage.index
      : (resolvedFaviconIndexByHost.get(faviconOrigin) ?? 0);
  const faviconUrl = faviconUrls[faviconIndex] ?? null;
  return (
    <span className="ms-[0.25em] me-[0.2em]" aria-hidden>
      {brandIcon ? (
        brandIcon
      ) : faviconUrl === null || failedFaviconHosts.has(faviconOrigin) ? (
        <GlobeIcon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />
      ) : (
        <img
          src={faviconUrl}
          alt=""
          loading="lazy"
          draggable={false}
          className={cn(MARKDOWN_LINK_FAVICON_CLASS_NAME, "rounded-sm")}
          onError={() => {
            const nextIndex = faviconIndex + 1;
            if (nextIndex < faviconUrls.length) {
              resolvedFaviconIndexByHost.set(faviconOrigin, nextIndex);
            } else {
              failedFaviconHosts.add(faviconOrigin);
            }
            setFaviconStage({ host: faviconOrigin, index: nextIndex });
          }}
        />
      )}
    </span>
  );
});

function leadingExternalLinkTextLength(text: string): number {
  const protocol = /^(?:https?:\/\/)/i.exec(text)?.[0];
  if (protocol) return protocol.length;
  // A whole code point, so a surrogate pair is not split across elements.
  return Array.from(text.slice(0, 2))[0]?.length ?? 0;
}

// Keep short labels such as PR numbers intact in narrow table columns.
function breakableExternalLinkText(text: string): ReactNode[] {
  return Array.from(text.matchAll(/\s+|\S+/g), ({ 0: word, index: start }) =>
    word.length <= 16 ? (
      word
    ) : (
      <span key={start} className="[overflow-wrap:anywhere]">
        {word}
      </span>
    ),
  );
}

export function MarkdownExternalLinkContent({
  host,
  origin,
  plainText,
  children,
}: {
  host: string;
  /** The link's scheme, host and port; the host alone loses the first and last. */
  origin?: string | undefined;
  plainText: string | null;
  children: ReactNode;
}) {
  if (plainText) {
    const leadingLength = leadingExternalLinkTextLength(plainText);
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} origin={origin} />
          {plainText.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(plainText.slice(leadingLength))}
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
          <MarkdownLinkFavicon host={host} origin={origin} />
          {firstChild.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(firstChild.slice(leadingLength))}
        {childNodes.slice(1)}
      </>
    );
  }

  return (
    <>
      <span className="[overflow-wrap:anywhere]">
        <MarkdownLinkFavicon host={host} origin={origin} />
        {firstChild}
      </span>
      {childNodes.slice(1)}
    </>
  );
}
