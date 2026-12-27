import type { OrchestrationV2WebSearchResult as Source } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { canOpenLinksInApp, resolveLinkTarget } from "../../browser/browserLinkTarget";
import { useOpenLink } from "../../browser/useOpenLink";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { resolveExternalWebLinkHref } from "./externalLinkContextMenu";
import { GlobeIcon, ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useGT, plural, part } from "gt-react";
import { markdownTree } from "~/markdown/wordsHast";
import { textDirection } from "~/textDirection";
import { Trace, TraceSection, TraceIcon, TraceTitle, TraceLine } from "../ui/trace";

function SourceLink(props: {
  readonly href: string;
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const openLink = useOpenLink(props.threadRef);
  // Subscribe so the synchronous _blank decision sees hydrated settings, as ChatMarkdown does.
  const linkTargetPreference = useClientSettings((settings) => settings.browserLinkTarget);
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex max-w-full items-center hover:underline focus-visible:outline-ring"
      onClick={(event) => {
        if (
          resolveLinkTarget({
            url: props.href,
            event,
            preference: linkTargetPreference,
            canOpenInApp: canOpenLinksInApp(props.threadRef),
          }) !== "app" &&
          // Chromium downloads Alt-clicked links, so desktop sends them to the system browser itself.
          !(isElectron && event.altKey)
        ) {
          return;
        }
        event.preventDefault();
        void openLink(props.href, { event }).catch(console.error);
      }}
    >
      <TraceLine>
        <TraceTitle wrap>
          <bdi>{props.children}</bdi>
          <span className="sr-only">{gt`(opens in a new tab)`}</span>
        </TraceTitle>
        <TraceIcon>
          <ArrowUpRightIcon />
        </TraceIcon>
      </TraceLine>
    </a>
  );
}

export function Sources({
  results,
  threadRef,
}: {
  results: ReadonlyArray<Source>;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const seen = new Set<string>();
  const sources = results.flatMap((result) => {
    const href = resolveExternalWebLinkHref(result.url);
    const key = href ?? JSON.stringify(result);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ result, href, key }];
  });
  const count = sources.length;
  if (!count) return null;
  return (
    <Trace>
      <TraceSection
        label={gt`${plural({ count }, { one: part`Used ${{ count }} source`, other: part`Used ${{ count }} sources` })}`}
        icon={<GlobeIcon aria-hidden />}
      >
        <ul className="max-h-72 space-y-2 overflow-y-auto py-1 text-xs leading-relaxed">
          {sources.map(({ result, href, key }) => {
            return (
              <li key={key} className="min-w-0 wrap-anywhere">
                {href ? (
                  <SourceLink href={href} threadRef={threadRef}>
                    {result.title || new URL(href).hostname}
                  </SourceLink>
                ) : (
                  <p dir="auto" className="font-medium text-foreground">
                    {result.title ?? result.url ?? gt`Search result`}
                  </p>
                )}
                {result.snippet ? (
                  <p dir={textDirection(result.snippet)} className="text-muted-foreground">
                    {result.snippet}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      </TraceSection>
    </Trace>
  );
}

function replySources(text: string) {
  const links = new Map<string, Source>();
  const nodes = [...markdownTree(text, { skipHtml: true }).children].reverse();
  while (nodes.length > 0) {
    const node = nodes.pop();
    if (node?.type !== "element") continue;
    if (node.tagName !== "a") {
      for (let i = node.children.length - 1; i >= 0; i--) nodes.push(node.children[i]!);
      continue;
    }
    const href = node.properties.href;
    const url = typeof href === "string" ? resolveExternalWebLinkHref(href) : null;
    if (!url || links.has(url)) continue;
    const title = node.children
      .map((child) => (child.type === "text" ? child.value : ""))
      .join("")
      .trim();
    links.set(url, {
      url,
      title: title && title !== url ? title : new URL(url).host,
    });
  }
  return [...links.values()];
}

export function ReplySources({ text, threadRef }: { text: string; threadRef: ScopedThreadRef }) {
  if (!/https?:\/\//i.test(text)) return null;
  const results = replySources(text);
  return results.length ? <Sources results={results} threadRef={threadRef} /> : null;
}
