import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import type { ReactElement, ReactNode } from "react";

import { hastPlainTextDeep } from "~/components/chat/markdownHast.logic";
import { ContextChip, ContextChipLabel } from "~/components/ContextChip";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useNamedArtifact } from "../artifacts/data";
import { lookOf, type Artifact } from "../artifacts/kinds";
import { serverInAddress } from "../artifacts/server";
import { openThreadArtifact } from "../artifacts/thread/openArtifact";
import { openWorkItemBeside } from "../panel/MoorageSurfaceContent";
import { findItem, itemName, keyOfNumber } from "../panel/workItem";
import { findWorkScope, type ProductEntry } from "../products/data";
import type { WorkRowView } from "../products/model";
import { readProjectSearch } from "../products/projectSearch";
import { productsAtom } from "../products/store";
import { KIND_ICON, STATUS_LOOK, itemStatus } from "../shared/look";
import { readWorkMarker, workMentionInLabel, type WorkMention } from "./workMention";

type Mention =
  /** Prose, or a link that leads nowhere: unknown, it stays its text. */
  | { readonly type: "work"; readonly work: WorkMention }
  | {
      readonly type: "address";
      readonly slug: string;
      readonly href: string;
      readonly item: number;
    }
  | {
      readonly type: "artifact";
      readonly slug: string;
      readonly href: string;
      readonly number: number;
      readonly env: string | undefined;
    }
  /** A link that leads nowhere, named after one of the thread's own artifacts. */
  | { readonly type: "titled"; readonly title: string };

// What agents write when they have no address: `()`, `(#233)`, `(moorage#233)`, or a scheme
// the chat drops.
const leadsNowhere = (href: string | undefined) => !href || /^[\w-]*#\d+$/.test(href);

const searchValue = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

/** The app's own address of an item or an artifact, on any of its origins. */
function readAddress(href: string): Mention | null {
  if (!href.includes("/products/")) return null;
  let url: URL;
  try {
    url = new URL(href, window.location.origin);
  } catch {
    return null;
  }
  const [, slug] = /^\/products\/([^/]+)\/?$/.exec(url.pathname) ?? [];
  if ((url.protocol !== "http:" && url.protocol !== "https:") || slug === undefined) return null;
  const search = readProjectSearch(
    Object.fromEntries([...url.searchParams].map(([key, value]) => [key, searchValue(value)])),
  );
  const at = { slug: decodeURIComponent(slug), href };
  if (search.view === "artifacts")
    return search.artifact === undefined
      ? null
      : { type: "artifact", ...at, number: search.artifact, env: search.env };
  return search.item === undefined ? null : { type: "address", ...at, item: search.item };
}

function readMention(href: string | undefined, marker: unknown, node: unknown): Mention | null {
  if (marker !== undefined) {
    const work = readWorkMarker(marker);
    return work && { type: "work", work };
  }
  if (leadsNowhere(href)) {
    const label = hastPlainTextDeep(node).trim();
    const work = workMentionInLabel(label);
    if (work) return { type: "work", work };
    return label === "" ? null : { type: "titled", title: label };
  }
  return href === undefined ? null : readAddress(href);
}

function workRow(products: ReadonlyArray<ProductEntry>, mention: Mention) {
  if (mention.type === "artifact" || mention.type === "titled") return null;
  if (mention.type === "address" && findWorkScope(products, mention.slug) === undefined)
    return null;
  const number = mention.type === "work" ? mention.work.number : mention.item;
  const row = findItem(products, keyOfNumber(products, number));
  if (row === undefined) return null;
  return mention.type === "work" && mention.work.kind !== null && mention.work.kind !== row.kind
    ? null
    : row;
}

/** An artifact address names the server that keeps it; the thread opens only its own server's. */
const artifactHere = (
  products: ReadonlyArray<ProductEntry>,
  mention: Mention | null,
  threadRef: ScopedThreadRef | undefined,
) =>
  mention?.type === "artifact" &&
  threadRef !== undefined &&
  findWorkScope(products, mention.slug) !== undefined &&
  (mention.env === undefined
    ? serverInAddress(threadRef.environmentId) === undefined
    : mention.env === threadRef.environmentId)
    ? mention.number
    : null;

const NO_PRODUCTS = Atom.make((): ReadonlyArray<ProductEntry> => []);

/**
 * A Work Item or artifact a message names, as its chip, which opens it beside the thread. Null
 * for any other link, and for an address that names nothing known, which stays a link.
 */
export function useMoorageMention(
  href: string | undefined,
  props: object,
  node: unknown,
  threadRef: ScopedThreadRef | undefined,
  children: ReactNode,
): ReactElement | null {
  const marker = (props as Record<string, unknown>)["data-moorage-work"];
  const mention = readMention(href, marker, node);
  const products = useAtomValue(
    mention === null || mention.type === "titled" ? NO_PRODUCTS : productsAtom,
  );
  const wanted =
    mention?.type === "titled" ? mention.title : artifactHere(products, mention, threadRef);
  const artifact = useNamedArtifact(threadRef, wanted);
  if (mention === null) return null;
  const asText = mention.type === "work" ? <>{children}</> : null;
  if (threadRef === undefined) return asText;
  const copy =
    mention.type === "work" || mention.type === "titled"
      ? hastPlainTextDeep(node)
      : `[${hastPlainTextDeep(node) || mention.href}](${mention.href})`;
  if (wanted !== null)
    return artifact ? <ArtifactChip artifact={artifact} threadRef={threadRef} copy={copy} /> : null;
  const row = workRow(products, mention);
  return row ? <WorkItemChip row={row} threadRef={threadRef} copy={copy} /> : asText;
}

/** As the thread's Linked items show it: its kind's icon in its status's colour, number and title. */
function WorkItemChip({
  row,
  threadRef,
  copy,
}: {
  readonly row: WorkRowView;
  readonly threadRef: ScopedThreadRef;
  readonly copy: string;
}) {
  const Icon = KIND_ICON[row.kind];
  const status = itemStatus(row);
  return (
    <SharedTooltipTrigger
      label={`${itemName(row)} · ${status.label}`}
      render={
        <ContextChip
          render={<button type="button" onClick={() => openWorkItemBeside(threadRef, row)} />}
          aria-label={`${itemName(row)}, ${status.label}: ${row.title}`}
          data-markdown-copy={copy}
        >
          <Icon aria-hidden className={STATUS_LOOK[status.key].text} />
          <span className="tabular-nums opacity-70">{row.number}</span>
          <ContextChipLabel>{row.title}</ContextChipLabel>
        </ContextChip>
      }
    />
  );
}

function ArtifactChip({
  artifact,
  threadRef,
  copy,
}: {
  readonly artifact: Pick<Artifact, "number" | "title" | "kind" | "file">;
  readonly threadRef: ScopedThreadRef;
  readonly copy: string;
}) {
  const { icon: Icon, label } = lookOf(artifact);
  return (
    <SharedTooltipTrigger
      label={`${label} · ${artifact.title}`}
      render={
        <ContextChip
          render={<button type="button" onClick={() => openThreadArtifact(threadRef, artifact)} />}
          aria-label={`${label}, ${artifact.title}`}
          data-markdown-copy={copy}
        >
          <Icon aria-hidden className="text-muted-foreground" />
          <ContextChipLabel>{artifact.title}</ContextChipLabel>
        </ContextChip>
      }
    />
  );
}
