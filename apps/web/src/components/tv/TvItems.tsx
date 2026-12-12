import { T, Var, msg, useGT } from "gt-react";
import { m } from "../../i18n/messages";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  isWorkspaceImagePreviewPath,
  isWorkspaceVideoPreviewPath,
} from "@t3tools/shared/filePreview";
import { lazy, Suspense } from "react";

import { resolveMarkdownFileLinkMeta } from "../../markdown-links";
import { isTvPdfHref, labelTvItems, type TvItemKind } from "./tvItems.logic";
import { TvWindow } from "./TvWindow";

const TvFileItem = lazy(() => import("./TvFileItem"));

const MIN_IMAGE_PX = 96;

export interface TvItem {
  readonly key: string;
  readonly kind: TvItemKind;
  readonly label: string;
  readonly detail: string;
  readonly element: HTMLElement;
}

/**
 * The tables, images, videos and file links rendered in the open thread, in reading order. The timeline
 * only mounts rows near the viewport, so this is what is on screen, not the whole history.
 */
export function collectTvItems(root: ParentNode): TvItem[] {
  const found: Array<{
    kind: TvItemKind;
    name: string | null;
    detail: string;
    element: HTMLElement;
  }> = [];
  for (const element of root.querySelectorAll<HTMLElement>(
    ".chat-markdown table, img, video, .chat-markdown a[href]",
  )) {
    if (element.closest('[contenteditable="true"]')) continue;
    if (element instanceof HTMLTableElement) {
      const columns = element.rows[0]?.cells.length ?? 0;
      found.push({
        kind: "table",
        name: null,
        detail: m(
          msg`${{ rows: Math.max(0, element.rows.length - 1) }} rows, ${{ columns }} columns`,
        ),
        element,
      });
    } else if (element instanceof HTMLImageElement) {
      if (element.naturalWidth < MIN_IMAGE_PX || element.naturalHeight < MIN_IMAGE_PX) continue;
      found.push({
        kind: "image",
        name: element.alt,
        detail: `${element.naturalWidth} × ${element.naturalHeight}`,
        element,
      });
    } else if (element instanceof HTMLVideoElement) {
      found.push({ kind: "video", name: element.title, detail: "▶", element });
    } else {
      const href = element.getAttribute("href");
      if (!href || element.querySelector("img,video")) continue;
      const path = href.split(/[?#]/)[0] ?? "";
      const kind = isTvPdfHref(href)
        ? "pdf"
        : isWorkspaceVideoPreviewPath(path)
          ? "video"
          : isWorkspaceImagePreviewPath(path)
            ? "image"
            : null;
      if (kind)
        found.push({ kind, name: element.textContent, detail: kind.toUpperCase(), element });
    }
  }
  const labels = labelTvItems(found);
  return found.map((item, index) => ({
    key: `${item.kind}:${index}`,
    kind: item.kind,
    label: labels[index] ?? item.kind,
    detail: item.detail,
    element: item.element,
  }));
}

export function TvItemRail({
  items,
  index,
  onPick,
}: {
  readonly items: ReadonlyArray<TvItem>;
  readonly index: number;
  readonly onPick: (index: number) => void;
}) {
  const gt = useGT();
  return (
    <div data-tv="rail">
      <TvWindow title={gt`On screen`}>
        <ul>
          {items.map((item, position) => (
            <li key={item.key}>
              <button
                type="button"
                data-tv="rail-item"
                ref={
                  position === index
                    ? (node) => node?.scrollIntoView({ block: "nearest" })
                    : undefined
                }
                data-focused={position === index ? "" : undefined}
                onClick={() => onPick(position)}
              >
                <span>{item.label}</span>
                <small>{item.detail}</small>
              </button>
            </li>
          ))}
        </ul>
      </TvWindow>
    </div>
  );
}

export interface TvItemThread {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly workspaceRoot: string;
}

/** One item at reading size. Tables are copied from the timeline so they keep its rendering. */
export function TvItemBody({
  item,
  thread,
}: {
  readonly item: TvItem;
  readonly thread: TvItemThread | null;
}) {
  if (item.element instanceof HTMLVideoElement) {
    return (
      <video
        className="min-h-0 flex-1"
        controls
        playsInline
        src={item.element.currentSrc || item.element.src}
      />
    );
  }
  if (item.kind === "image" && item.element instanceof HTMLImageElement) {
    return (
      <div data-tv="item-scroll">
        <img data-tv="item-image" src={item.element.currentSrc} alt={item.element.alt} />
      </div>
    );
  }
  if (item.kind === "table") {
    return (
      <div
        data-tv="item-scroll"
        className="chat-markdown"
        ref={(node) => {
          node?.replaceChildren(item.element.cloneNode(true));
        }}
      />
    );
  }
  if (
    item.element instanceof HTMLAnchorElement &&
    /^https?:\/\//i.test(item.element.getAttribute("href") ?? "")
  ) {
    if (item.kind === "image")
      return (
        <div data-tv="item-scroll">
          <img
            data-tv="item-image"
            referrerPolicy="no-referrer"
            src={item.element.href}
            alt={item.label}
          />
        </div>
      );
    if (item.kind === "video")
      return <video className="min-h-0 flex-1" playsInline controls src={item.element.href} />;
    return (
      <p data-tv="item-note">
        <a data-tv-external="" href={item.element.href} target="_blank" rel="noreferrer">
          {item.label} ↗
        </a>
      </p>
    );
  }
  const meta =
    thread === null
      ? null
      : resolveMarkdownFileLinkMeta(item.element.getAttribute("href") ?? undefined, thread.cwd);
  if (thread === null || meta === null) {
    return (
      <p data-tv="item-note">
        <T>No preview for this file</T>
      </p>
    );
  }
  return (
    <Suspense
      fallback={
        <p data-tv="item-note">
          <T>
            Opening <Var>{item.label}</Var>…
          </T>
        </p>
      }
    >
      <TvFileItem
        environmentId={thread.environmentId}
        threadRef={thread.threadRef}
        absolutePath={meta.targetPath}
        workspaceRoot={thread.workspaceRoot}
        title={item.label}
      />
    </Suspense>
  );
}
