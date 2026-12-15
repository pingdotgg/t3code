import { useAtomValue } from "@effect/atom-react";
import type { MoorageWorkSummary, ScopedThreadRef } from "@t3tools/contracts";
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
import { KIND_LABEL, findItem, itemName, keyOfNumber } from "../panel/workItem";
import { findWorkScope, type ProductEntry } from "../products/data";
import { readProjectSearch } from "../products/projectSearch";
import { productsAtom, workItemsAtom } from "../products/store";
import { KIND_ICON, STATUS_LOOK, itemStatus, taskStatus, type ItemStatus } from "../shared/look";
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

/** A Task has no row: it shows in its Story or Bug, which its chip opens. */
function taskOf(
  items: ReadonlyArray<MoorageWorkSummary>,
  products: ReadonlyArray<ProductEntry>,
  mention: Mention | null,
) {
  if (mention?.type !== "work" || (mention.work.kind ?? "task") !== "task") return null;
  const { number } = mention.work;
  const task = items.find((item) => item.number === number);
  if (task?.kind !== "task" || task.archived || task.parent === null) return null;
  const parent = findItem(products, keyOfNumber(products, task.parent));
  return parent === undefined ? null : { task, parent };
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
const NO_ITEMS = Atom.make((): ReadonlyArray<MoorageWorkSummary> => []);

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
  const items = useAtomValue(
    mention?.type === "work" && (mention.work.kind ?? "task") === "task" ? workItemsAtom : NO_ITEMS,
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
  if (row)
    return (
      <WorkItemChip
        item={{ ...row, name: itemName(row), status: itemStatus(row) }}
        onOpen={() => openWorkItemBeside(threadRef, row)}
        copy={copy}
      />
    );
  const found = taskOf(items, products, mention);
  if (found === null) return asText;
  const { task, parent } = found;
  return (
    <WorkItemChip
      item={{
        kind: "task",
        number: task.number,
        title: task.title,
        name: `${KIND_LABEL.task} ${task.number}`,
        status: taskStatus(task.state),
      }}
      onOpen={() => openWorkItemBeside(threadRef, parent)}
      copy={copy}
    />
  );
}

/** As the thread's Linked items show it: its kind's icon in its status's colour, number and title. */
function WorkItemChip({
  item,
  onOpen,
  copy,
}: {
  readonly item: {
    readonly kind: keyof typeof KIND_ICON;
    readonly number: number;
    readonly title: string;
    readonly name: string;
    readonly status: ItemStatus;
  };
  readonly onOpen: () => void;
  readonly copy: string;
}) {
  const Icon = KIND_ICON[item.kind];
  const { status } = item;
  return (
    <SharedTooltipTrigger
      label={`${item.name} · ${status.label}`}
      render={
        <ContextChip
          render={<button type="button" onClick={onOpen} />}
          aria-label={`${item.name}, ${status.label}: ${item.title}`}
          data-markdown-copy={copy}
        >
          <Icon aria-hidden className={STATUS_LOOK[status.key].text} />
          <span className="tabular-nums opacity-70">{item.number}</span>
          <ContextChipLabel>{item.title}</ContextChipLabel>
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
