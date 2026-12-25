import { useMessages, msg, T, useGT } from "gt-react";
import { SPACE_FORM_LINK_CREDENTIAL_PREFIX } from "@t2code/contracts/spaceFormLink";
import {
  SPACE_PAGE_SHARE_ASSET_PARAM,
  SPACE_PAGE_SHARE_ASSET_ROUTE,
  SPACE_PAGE_SHARE_CURSOR_PARAM,
  SPACE_PAGE_SHARE_HEADER,
  SPACE_PAGE_SHARE_PAGE_PARAM,
  SPACE_PAGE_SHARE_PAGE_ROUTE,
  SPACE_PAGE_SHARE_PARAM,
  SpaceSharedPage,
  SpaceSharedPageFailure,
} from "@t2code/contracts/spacePageShare";
import {
  SPACE_PAGE_SHARE_BLOCK_PARAM,
  SPACE_PAGE_SHARE_ROW_PARAM,
  SPACE_PAGE_SHARE_VIEW_PARAM,
} from "@t2code/contracts/spacePageShareDatabase";
import { SPACE_PAGE_SHARE_FORM_PARAM } from "@t2code/contracts/spacePageShareForm";

import type { SpaceBlock } from "@t2code/contracts/spaces";
import { isKnownSpaceBlock, isSpaceDatabaseBlock } from "@t2code/client-runtime/spaces";
import { useLocation, useRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChevronRightIcon, FileTextIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type MouseEvent } from "react";

import { SpaceEditor } from "~/spaces/SpaceEditor";
import { SpacePageGlyph } from "~/spaces/SpacePageGlyph";
import { Button } from "../ui/button";
import { SyncedStaticContext } from "~/spaces/synced/SyncedContext";
import { SharedFormLink } from "./SharedFormLink";
import { staticAdapter } from "./staticAdapter";

// The public viewer loads the database code only for a page that has a database.
const SharedDatabase = lazy(() => import("./database/SharedDatabase"));
const SharedFormPage = lazy(() =>
  import("./database/SharedForm").then((module) => ({ default: module.SharedFormPage })),
);
const SharedRowPage = lazy(() =>
  import("./database/SharedRowPage").then((module) => ({ default: module.SharedRowPage })),
);

const decodePage = Schema.decodeUnknownSync(Schema.toCodecJson(SpaceSharedPage));
const decodeFailure = Schema.decodeUnknownOption(Schema.toCodecJson(SpaceSharedPageFailure));

type Problem = "ended" | "invalid" | "unavailable" | "offline";
type Loaded =
  | { readonly key: string; readonly page: SpaceSharedPage; readonly problem?: undefined }
  | { readonly key: string; readonly problem: Problem; readonly page?: undefined };

const PROBLEM_COPY: Record<Problem, { title: string; body: string }> = {
  ended: {
    title: msg("This link no longer works"),
    body: "It was stopped, replaced or has expired. Ask the owner for a new link.",
  },
  invalid: {
    title: msg("This link isn't valid"),
    body: "Check that you copied the whole link, or ask the owner to share it again.",
  },
  unavailable: {
    title: msg("This page isn't available"),
    body: "It may have been moved or deleted by its owner.",
  },
  offline: {
    title: msg("Can't reach the owner right now"),
    body: "Their computer may be offline or asleep. Try again in a moment.",
  },
};

function credentialFromHash(hash: string): string {
  const raw = hash.replace(/^#/, "");
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return "";
  }
}

function loadKey(credential: string, pageId: string | null) {
  return `${credential}\n${pageId ?? ""}`;
}

const MAX_WINDOW_RESTARTS = 3;

async function loadSharedPage(
  credential: string,
  pageId: string | null,
  signal: AbortSignal,
): Promise<Pick<Loaded, "page" | "problem">> {
  if (credential === "") return { problem: "invalid" };
  try {
    let page: SpaceSharedPage | undefined;
    let cursor: string | undefined;
    let restarts = 0;
    for (;;) {
      const query = new URLSearchParams();
      if (pageId !== null) query.set(SPACE_PAGE_SHARE_PAGE_PARAM, pageId);
      if (cursor !== undefined) query.set(SPACE_PAGE_SHARE_CURSOR_PARAM, cursor);
      const response = await fetch(`${SPACE_PAGE_SHARE_PAGE_ROUTE}?${query}`, {
        signal,
        cache: "no-store",
        headers: { [SPACE_PAGE_SHARE_HEADER]: credential },
      });
      if (!response.ok) {
        const failure = Option.getOrNull(decodeFailure(await response.json().catch(() => null)));
        if (response.status >= 500 || response.status === 429) return { problem: "offline" };
        if (failure?.reason === "inactive") return { problem: "ended" };
        if (failure?.reason === "unavailable") {
          // The server refuses a cursor once the page was edited mid-walk; start over.
          if (cursor !== undefined && restarts++ < MAX_WINDOW_RESTARTS) {
            page = undefined;
            cursor = undefined;
            continue;
          }
          return { problem: "unavailable" };
        }
        return { problem: "invalid" };
      }
      const next = decodePage(await response.json());
      if (page) {
        const synced = [...(page.synced ?? []), ...(next.synced ?? [])];
        const { synced: _first, ...rest } = page;
        page = {
          ...rest,
          window: { ...page.window, blocks: [...page.window.blocks, ...next.window.blocks] },
          ...(synced.length > 0 ? { synced } : {}),
        };
      } else page = next;
      cursor = next.nextCursor;
      if (cursor === undefined) break;
    }
    return { page };
  } catch {
    return { problem: "offline" };
  }
}

export function SharedPage() {
  const router = useRouter();
  const location = useLocation();
  const credential = credentialFromHash(location.hash);
  const requestedPage = new URLSearchParams(location.searchStr).get(SPACE_PAGE_SHARE_PAGE_PARAM);
  const search = new URLSearchParams(location.searchStr);
  const blockParam = search.get(SPACE_PAGE_SHARE_BLOCK_PARAM);
  const viewParam = search.get(SPACE_PAGE_SHARE_VIEW_PARAM);
  const rowParam = search.get(SPACE_PAGE_SHARE_ROW_PARAM);
  const rowTarget =
    requestedPage !== null && blockParam !== null && viewParam !== null && rowParam !== null
      ? {
          credential,
          pageId: requestedPage,
          blockId: blockParam,
          viewId: viewParam,
          rowId: rowParam,
        }
      : null;
  const inRow = rowTarget !== null;
  const formLink = credential.startsWith(SPACE_FORM_LINK_CREDENTIAL_PREFIX);
  const formPage =
    !formLink &&
    !inRow &&
    requestedPage !== null &&
    blockParam !== null &&
    viewParam !== null &&
    search.get(SPACE_PAGE_SHARE_FORM_PARAM) === "1";
  const key = loadKey(credential, requestedPage);
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Fetches the shared page from the network whenever the link or page changes.
  useEffect(() => {
    if (formLink || inRow || formPage) return;
    const controller = new AbortController();
    void loadSharedPage(credential, requestedPage, controller.signal).then((result) => {
      if (!controller.signal.aborted)
        setLoaded({ key: loadKey(credential, requestedPage), ...result } as Loaded);
    });
    return () => controller.abort();
  }, [credential, requestedPage, formLink, inRow, formPage]);

  const current = loaded?.key === key ? loaded : null;
  const openHref = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    void router.navigate({ href });
  };
  const open = (event: MouseEvent<HTMLAnchorElement>, pageId: string) =>
    openHref(event, pageHref(location.pathname, credential, pageId));

  return (
    <main className="min-h-dvh scrollbar-gutter-both overflow-y-auto bg-background text-foreground">
      {formLink ? (
        <SharedFormLink credential={credential} />
      ) : formPage ? (
        <div className="mx-auto w-full max-w-xl px-6 pt-10 pb-24">
          <Suspense
            fallback={
              <p role="status" className="py-24 text-center text-muted-foreground text-sm">
                <T>Loading form…</T>
              </p>
            }
          >
            <SharedFormPage
              credential={credential}
              pageId={requestedPage}
              blockId={blockParam}
              viewId={viewParam}
            />
          </Suspense>
        </div>
      ) : rowTarget !== null ? (
        <Suspense
          fallback={
            <p role="status" className="px-6 py-24 text-center text-muted-foreground text-sm">
              <T>Loading page…</T>
            </p>
          }
        >
          <SharedRowPage
            target={rowTarget}
            hrefFor={(pageId) => pageHref(location.pathname, credential, pageId)}
            onOpen={open}
          />
        </Suspense>
      ) : current?.page ? (
        <SharedDocument
          key={`${current.page.page.id}:${current.page.window.revision}`}
          shared={current.page}
          credential={credential}
          hrefFor={(pageId) => pageHref(location.pathname, credential, pageId)}
          rowHref={(pageId, blockId, viewId, rowId) =>
            rowHref(location.pathname, credential, pageId, blockId, viewId, rowId)
          }
          onOpen={open}
          onOpenHref={openHref}
        />
      ) : current?.problem ? (
        <Notice
          problem={current.problem}
          onRetry={current.problem === "offline" ? () => window.location.reload() : undefined}
        />
      ) : (
        <p role="status" className="px-6 py-24 text-center text-muted-foreground text-sm">
          <T>Loading page…</T>
        </p>
      )}
    </main>
  );
}

function pageHref(pathname: string, credential: string, pageId: string) {
  return `${pathname}?${SPACE_PAGE_SHARE_PAGE_PARAM}=${encodeURIComponent(pageId)}#${encodeURIComponent(credential)}`;
}

function rowHref(
  pathname: string,
  credential: string,
  pageId: string,
  blockId: string,
  viewId: string,
  rowId: string,
) {
  const query = new URLSearchParams({
    [SPACE_PAGE_SHARE_PAGE_PARAM]: pageId,
    [SPACE_PAGE_SHARE_BLOCK_PARAM]: blockId,
    [SPACE_PAGE_SHARE_VIEW_PARAM]: viewId,
    [SPACE_PAGE_SHARE_ROW_PARAM]: rowId,
  });
  return `${pathname}?${query}#${encodeURIComponent(credential)}`;
}

function Notice({ problem, onRetry }: { problem: Problem; onRetry: (() => void) | undefined }) {
  const resolve = useMessages();
  const copy = PROBLEM_COPY[problem];
  return (
    <div role="alert" className="mx-auto flex max-w-md flex-col items-center gap-2 px-6 py-24">
      <h1 className="font-semibold text-xl">{resolve(copy.title)}</h1>
      <p className="text-center text-muted-foreground text-sm">{resolve(copy.body)}</p>
      {onRetry ? (
        <Button variant="outline" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      ) : null}
    </div>
  );
}

function SharedDocument({
  shared,
  credential,
  hrefFor,
  rowHref,
  onOpen,
  onOpenHref,
}: {
  shared: SpaceSharedPage;
  credential: string;
  hrefFor: (pageId: string) => string;
  rowHref: (pageId: string, blockId: string, viewId: string, rowId: string) => string;
  onOpen: (event: MouseEvent<HTMLAnchorElement>, pageId: string) => void;
  onOpenHref: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  const gt = useGT();

  const { page, window: blocks, breadcrumb, children } = shared;
  const [adapter] = useState(() => staticAdapter(shared.page.id, shared.window));
  const [synced] = useState(
    () => new Map((shared.synced ?? []).map((entry) => [entry.sourceBlockId, entry])),
  );
  const childById = new Map(children.map((child) => [child.id, child]));
  const assetUrl = (assetId: string) =>
    `${SPACE_PAGE_SHARE_ASSET_ROUTE}?${new URLSearchParams({
      [SPACE_PAGE_SHARE_PARAM]: credential,
      [SPACE_PAGE_SHARE_PAGE_PARAM]: page.id,
      [SPACE_PAGE_SHARE_ASSET_PARAM]: assetId,
    })}`;
  const only = blocks.blocks.length === 1 ? blocks.blocks[0] : undefined;
  const fullPageDatabase = only !== undefined && isSpaceDatabaseBlock(only);
  const renderBlock = (block: SpaceBlock) => {
    if (isSpaceDatabaseBlock(block))
      return (
        <Suspense
          fallback={
            <p role="status" className="py-4 text-muted-foreground text-sm">
              <T>Loading database…</T>
            </p>
          }
        >
          <SharedDatabase
            blockId={block.id}
            pageId={page.id}
            credential={credential}
            layout={fullPageDatabase ? "page" : "inline"}
            hideTitle={block.content.hideTitle === true}
            rowHref={(blockId, viewId, rowId) => rowHref(page.id, blockId, viewId, rowId)}
            openRow={onOpenHref}
          />
        </Suspense>
      );
    if (!isKnownSpaceBlock(block)) return null;
    if (block.type === "child_page") {
      const id = block.content.pageId;
      return (
        <PageRow
          title={childById.get(id)?.title ?? ""}
          icon={childById.get(id)?.icon}
          href={hrefFor(id)}
          onOpen={(e) => onOpen(e, id)}
        />
      );
    }
    if (block.type === "image" || block.type === "video" || block.type === "pdf") {
      const src = assetUrl(block.content.assetId);
      if (block.type === "image")
        return <img src={src} alt="" loading="lazy" className="h-auto max-w-full rounded-md" />;
      if (block.type === "video")
        return <video src={src} controls preload="metadata" className="max-w-full rounded-md" />;
      return (
        <a
          href={src}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-accent"
        >
          <FileTextIcon className="size-4" />
          <T>Open PDF</T>
        </a>
      );
    }
    return null;
  };
  const listed = new Set(
    blocks.blocks.flatMap((block) =>
      isKnownSpaceBlock(block) && block.type === "child_page" ? [block.content.pageId] : [],
    ),
  );
  const unlisted = children.filter((child) => !listed.has(child.id));

  return (
    <article
      className={`mx-auto w-full px-6 pt-10 pb-24 sm:px-10 ${fullPageDatabase ? "max-w-6xl" : "max-w-3xl"}`}
    >
      <title>{`${page.icon ? `${page.icon} ` : ""}${page.title || "Untitled page"}`}</title>
      {breadcrumb.length > 1 ? (
        <nav aria-label={gt`Breadcrumb`} className="mb-6 flex flex-wrap items-center gap-1 text-sm">
          {breadcrumb.map((crumb, index) => {
            const last = index === breadcrumb.length - 1;
            return (
              <span key={crumb.id} className="flex items-center gap-1">
                {index > 0 ? <ChevronRightIcon className="size-3.5 text-muted-foreground" /> : null}
                {last ? (
                  <span aria-current="page" className="text-foreground">
                    {crumb.icon ? `${crumb.icon} ` : ""}
                    {crumb.title || gt`Untitled page`}
                  </span>
                ) : (
                  <a
                    href={hrefFor(crumb.id)}
                    onClick={(e) => onOpen(e, crumb.id)}
                    className="text-muted-foreground hover:text-foreground hover:underline"
                  >
                    {crumb.icon ? `${crumb.icon} ` : ""}
                    {crumb.title || gt`Untitled page`}
                  </a>
                )}
              </span>
            );
          })}
        </nav>
      ) : null}
      {page.icon ? (
        <p aria-hidden className="mb-2 text-6xl leading-tight">
          {page.icon}
        </p>
      ) : null}
      <h1 className="mb-6 font-bold text-4xl leading-tight">{page.title || gt`Untitled page`}</h1>
      <SyncedStaticContext.Provider value={synced}>
        <SpaceEditor adapter={adapter} editable={false} renderChild={renderBlock} />
      </SyncedStaticContext.Provider>
      {unlisted.length > 0 ? (
        <section aria-label={gt`Sub-pages`} className="mt-8 flex flex-col">
          {unlisted.map((child) => (
            <PageRow
              key={child.id}
              title={child.title}
              icon={child.icon}
              href={hrefFor(child.id)}
              onOpen={(e) => onOpen(e, child.id)}
            />
          ))}
        </section>
      ) : null}
    </article>
  );
}

function PageRow({
  title,
  icon,
  href,
  onOpen,
}: {
  title: string;
  icon: string | undefined;
  href: string;
  onOpen: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const gt = useGT();

  return (
    <a
      href={href}
      onClick={onOpen}
      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent"
    >
      <SpacePageGlyph icon={icon} className="size-4 text-center text-muted-foreground" />
      <span className="truncate">{title || gt`Untitled page`}</span>
    </a>
  );
}
