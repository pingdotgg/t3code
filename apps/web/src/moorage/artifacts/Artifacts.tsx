/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  BugIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LayoutGridIcon,
  ListIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  NotebookPenIcon,
  PanelRightIcon,
  PencilIcon,
  PlayIcon,
  RotateCwIcon,
  SquareIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { WorkItemWhere } from "../panel/WorkItemWhere";
import { moorageSurface } from "../panel/surface";
import { KIND_ICON } from "../shared/look";
import { PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";
import {
  ALL_ICON,
  ARTIFACTS,
  inThread,
  KINDS,
  showing,
  type Artifact,
  type Kind,
  type Show,
} from "./sample";
import { Picture } from "./Scenes";

const KIND_TONE: Partial<Record<Kind, string>> = {};
const LINE = "flex w-full min-w-0 items-center gap-3 px-4 text-left";
const COLUMN = {
  number: "w-9 shrink-0",
  kind: "w-26 shrink-0",
  from: "hidden w-52 shrink-0 truncate @3xl/row:block",
  by: "hidden w-16 shrink-0 truncate @4xl/row:block",
  size: "hidden w-16 shrink-0 @4xl/row:block",
  updated: "hidden w-12 shrink-0 @2xl/row:block",
} as const;

export function ArtifactsSidebar({
  show,
  query,
  onShow,
  onQuery,
}: {
  show: Show;
  query: string;
  onShow: (show: Show) => void;
  onQuery: (query: string) => void;
}) {
  const option = (kind: Show) => {
    const Icon = kind === "all" ? ALL_ICON : KINDS[kind].icon;
    return {
      value: kind,
      label: kind === "all" ? "All" : KINDS[kind].many,
      icon: <Icon aria-hidden className="size-4" />,
      count: showing(kind).length,
    };
  };
  return (
    <>
      <PageSidebarSection>
        <Input
          aria-label="Find an artifact"
          placeholder="Find by name or thread"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </PageSidebarSection>
      <PageSidebarChoices
        title="Show"
        value={show}
        options={(["all", "page", "website", "picture", "video", "document", "data"] as const).map(
          option,
        )}
        onChange={onShow}
      />
      <PageSidebarChoices
        title="Made by people"
        value={show}
        options={(["snap", "note"] as const).map(option)}
        onChange={onShow}
      />
    </>
  );
}

function Head() {
  return (
    <div className="@container/row sticky top-0 z-[1] bg-background">
      <div className={cn(LINE, "h-9 border-b text-xs text-muted-foreground @max-lg/row:hidden")}>
        <span className={COLUMN.number}>ID</span>
        <span className="min-w-0 flex-1">Title</span>
        <span className={COLUMN.kind}>Kind</span>
        <span className={COLUMN.from}>Made in</span>
        <span className={COLUMN.by}>By</span>
        <span className={COLUMN.size}>Size</span>
        <span className={COLUMN.updated}>Made</span>
      </div>
    </div>
  );
}

export function ArtifactRow({
  artifact,
  selected = false,
  onOpen,
}: {
  artifact: Artifact;
  selected?: boolean;
  onOpen: (artifact: Artifact) => void;
}) {
  const { icon: Icon, label } = KINDS[artifact.kind];
  return (
    <div className="@container/row">
      <button
        type="button"
        data-artifact={artifact.number}
        onClick={() => onOpen(artifact)}
        className={cn(
          LINE,
          "h-10 border-b text-sm text-muted-foreground outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @max-lg/row:h-auto @max-lg/row:flex-wrap @max-lg/row:gap-y-1 @max-lg/row:py-2.5",
          selected && "bg-accent text-accent-foreground hover:bg-accent",
        )}
      >
        <span className={cn(COLUMN.number, "tabular-nums @max-lg/row:w-auto @max-lg/row:text-xs")}>
          {artifact.number}
          <span className="@lg/row:hidden"> · {label}</span>
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2.5 text-foreground @max-lg/row:order-last @max-lg/row:basis-full">
          <Picture artifact={artifact} className="h-6 w-9.5 shrink-0 rounded-sm border" />
          <span className="min-w-0 truncate">{artifact.title}</span>
          {artifact.running ? <Badge variant="success">Running</Badge> : null}
        </span>
        <span className={cn(COLUMN.kind, "flex items-center gap-1.5 @max-lg/row:hidden")}>
          <Icon aria-hidden className={cn("size-4 shrink-0", KIND_TONE[artifact.kind])} />
          {label}
        </span>
        <span className={COLUMN.from}>{artifact.thread ?? "Added by hand"}</span>
        <span className={COLUMN.by}>{artifact.by}</span>
        <span className={COLUMN.size}>{artifact.size}</span>
        <span className={cn(COLUMN.updated, "tabular-nums")}>{artifact.age}</span>
      </button>
    </div>
  );
}

function Card({ artifact, onOpen }: { artifact: Artifact; onOpen: (artifact: Artifact) => void }) {
  const { icon: Icon, label } = KINDS[artifact.kind];
  return (
    <button
      type="button"
      onClick={() => onOpen(artifact)}
      className="group min-w-0 overflow-hidden rounded-lg border bg-card text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <Picture artifact={artifact} className="aspect-[16/10] w-full border-b" />
      <span className="block px-3 py-2.5">
        <span className="flex items-center gap-2 text-sm">
          <Icon aria-label={label} className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
        </span>
        <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">{artifact.number}</span>
          <span className="min-w-0 flex-1 truncate">{artifact.thread ?? artifact.by}</span>
          {artifact.running ? (
            <Badge variant="success">Running</Badge>
          ) : (
            <span>{artifact.age}</span>
          )}
        </span>
      </span>
    </button>
  );
}

export function ArtifactsMain({
  show,
  query,
  selected,
  onOpen,
}: {
  show: Show;
  query: string;
  selected: number | undefined;
  onOpen: (artifact: Artifact) => void;
}) {
  const [layout, setLayout] = useState<string>(
    () => localStorage.getItem("drawing:layout") ?? "list",
  );
  const shown = showing(show, query);
  return (
    <>
      <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
        <ToggleGroup
          aria-label="Layout"
          value={[layout]}
          onValueChange={([next]) =>
            next && (setLayout(next), localStorage.setItem("drawing:layout", next))
          }
        >
          <ToggleGroupItem value="list" aria-label="List">
            <ListIcon />
          </ToggleGroupItem>
          <ToggleGroupItem value="grid" aria-label="Pictures">
            <LayoutGridIcon />
          </ToggleGroupItem>
        </ToggleGroup>
        <span className="flex-1" />
        <Button size="sm" variant="outline">
          <UploadIcon />
          Upload
        </Button>
        <Button size="sm" variant="outline">
          <NotebookPenIcon />
          New note
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {layout === "list" ? (
          <div>
            <Head />
            {shown.map((entry) => (
              <ArtifactRow
                key={entry.number}
                artifact={entry}
                selected={entry.number === selected}
                onOpen={onOpen}
              />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-4 p-4">
            {shown.map((entry) => (
              <Card key={entry.number} artifact={entry} onOpen={onOpen} />
            ))}
          </div>
        )}
      </ScrollArea>
    </>
  );
}

function strip(artifact: Artifact): { title: string; note: string; actions: ReactNode } {
  const send = (
    <Button size="sm" variant="outline">
      <MessageSquarePlusIcon />
      Send to a thread
    </Button>
  );
  if (artifact.kind === "website")
    return {
      title: artifact.running ? "You can open it on any of your devices" : "It is stopped",
      note: artifact.running
        ? "It runs on the Linux server until you stop it."
        : "Start it to open it.",
      actions: (
        <>
          <Button size="sm" variant="outline">
            <ExternalLinkIcon />
            Open in browser
          </Button>
          {artifact.running ? (
            <Button size="sm" variant="outline">
              <SquareIcon />
              Stop
            </Button>
          ) : (
            <Button size="sm" variant="outline">
              <PlayIcon />
              Start
            </Button>
          )}
        </>
      ),
    };
  if (artifact.kind === "snap")
    return {
      title: "Nobody works on it yet",
      note: "Send it to a thread, or file a Bug from it.",
      actions: (
        <>
          {send}
          <Button size="sm" variant="outline">
            <BugIcon />
            File a Bug
          </Button>
        </>
      ),
    };
  if (artifact.kind === "note")
    return {
      title: "Agents can read this note",
      note: "Every agent that works in Wayfarer App finds it.",
      actions: (
        <>
          {send}
          <Button size="sm" variant="outline">
            <KIND_ICON.story />
            Make a Story
          </Button>
        </>
      ),
    };
  if (artifact.item?.line)
    return {
      title: `Proves line ${artifact.item.line} of ${artifact.item.number}`,
      note: "“An ended link shows that it doesn't work.”",
      actions: send,
    };
  return { title: "Not tied to a Work Item", note: "Nothing for you to do", actions: send };
}

const Note = () => (
  <div className="text-sm leading-relaxed">
    <p>
      Most friends open the link on a phone, on the way. Keep the map small and the days on top.
    </p>
    <h3 className="mt-4 mb-1 font-semibold">Ask again</h3>
    <ul className="flex flex-col gap-1.5">
      {[
        ["A link that ends by itself", true],
        ["A name before opening?", false],
        ["Save a trip as their own", false],
      ].map(([text, done]) => (
        <li key={String(text)} className="flex items-center gap-2">
          <input type="checkbox" defaultChecked={done as boolean} className="size-4" />
          <span className={done ? "text-muted-foreground line-through" : ""}>{text}</span>
        </li>
      ))}
    </ul>
    <div className="mt-4 flex items-center gap-3 rounded-lg border p-2">
      <Picture artifact={ARTIFACTS[2]!} className="h-11 w-17.5 shrink-0 rounded-md border" />
      <span className="min-w-0">
        <span className="block truncate">An ended link on a phone</span>
        <span className="text-xs text-muted-foreground">Picture 310</span>
      </span>
    </div>
  </div>
);

export function ArtifactView({
  artifact,
  list,
  onMove,
  onClose,
}: {
  artifact: Artifact;
  list: ReadonlyArray<Artifact>;
  onMove: (artifact: Artifact) => void;
  onClose: () => void;
}) {
  const { label } = KINDS[artifact.kind];
  const index = list.findIndex((entry) => entry.number === artifact.number);
  const now = strip(artifact);
  const nothing = () => undefined;
  const places = [
    ...(artifact.thread
      ? [
          {
            key: "thread",
            icon: MessageSquareIcon,
            label: "Thread",
            title: artifact.thread,
            onOpen: nothing,
          },
        ]
      : []),
    ...(artifact.item
      ? [
          {
            key: "item",
            icon: KIND_ICON.story,
            label: "Story",
            title: `${artifact.item.number} ${artifact.item.title}`,
            onOpen: nothing,
          },
        ]
      : []),
  ];
  return (
    <article aria-label={artifact.title} className="@container/item h-full min-h-0 bg-background">
      <div className="mx-auto flex h-full max-w-5xl flex-col">
        <div className="flex min-h-11 shrink-0 items-center gap-1 pr-2 pl-4 @lg/item:pl-5">
          {window.innerWidth < 1024 ? (
            <Button
              size="icon-sm"
              variant="ghost"
              className="-ml-2"
              aria-label="Back to the list"
              onClick={onClose}
            >
              <ArrowLeftIcon />
            </Button>
          ) : null}
          <p className="flex min-w-0 flex-1 gap-1 text-xs text-muted-foreground">
            <span className="truncate">Wayfarer App</span>
            <span>›</span>
            <span>
              {label} {artifact.number}
            </span>
          </p>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Previous"
            disabled={index <= 0}
            onClick={() => list[index - 1] && onMove(list[index - 1]!)}
          >
            <ArrowUpIcon />
          </Button>
          <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
            {index + 1} of {list.length}
          </span>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Next"
            disabled={index === list.length - 1}
            onClick={() => list[index + 1] && onMove(list[index + 1]!)}
          >
            <ArrowDownIcon />
          </Button>
          {window.innerWidth < 1024 ? null : (
            <Button size="icon-sm" variant="ghost" aria-label="Open as">
              <PanelRightIcon />
            </Button>
          )}
          {window.innerWidth < 1024 ? null : (
            <Button size="icon-sm" variant="ghost" aria-label="Close" onClick={onClose}>
              <XIcon />
            </Button>
          )}
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <header className="px-4 pt-1 pb-4 @lg/item:px-5">
            <h2 className="text-xl leading-snug font-semibold">{artifact.title}</h2>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {artifact.running ? <Badge variant="success">Running</Badge> : null}
              <span>{label}</span>
              <span>By {artifact.by}</span>
              <span>{artifact.age} ago</span>
              <span>{artifact.size}</span>
            </div>
          </header>
          <section className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-y bg-muted px-4 py-3 @lg/item:px-5">
            <div className="min-w-0 flex-[1_1_14rem]">
              <p className="text-sm font-semibold">{now.title}</p>
              <p className="text-sm text-muted-foreground">{now.note}</p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">{now.actions}</div>
          </section>
          <section className="border-b px-4 py-4 @lg/item:px-5">
            {artifact.kind === "note" ? (
              <Note />
            ) : (
              <div className="overflow-hidden rounded-lg border">
                {artifact.kind === "website" ? (
                  <div className="flex items-center gap-2 border-b bg-muted px-2 py-1.5 text-xs text-muted-foreground">
                    <RotateCwIcon className="size-3.5" />
                    <span className="min-w-0 flex-1 truncate rounded-md border bg-background px-2 py-1">
                      trip-map.sites.moorage
                    </span>
                  </div>
                ) : null}
                <Picture artifact={artifact} className="block aspect-[16/10] w-full" />
              </div>
            )}
            {artifact.kind === "snap" ? (
              <dl className="mt-4 grid grid-cols-[5.75rem_1fr] gap-y-2 text-sm">
                <dt className="text-muted-foreground">Robin</dt>
                <dd>The Share button is cut off on my phone.</dd>
                <dt className="text-muted-foreground">Page</dt>
                <dd>Trip, 390 pixels wide</dd>
                <dt className="text-muted-foreground">Errors</dt>
                <dd>1 request failed</dd>
              </dl>
            ) : null}
          </section>
          {places.length > 0 ? (
            <div className="border-b px-4 py-4 @lg/item:px-5">
              <WorkItemWhere places={places} />
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2 px-4 py-4 @lg/item:px-5">
            {artifact.kind === "picture" || artifact.kind === "snap" ? (
              <Button size="sm" variant="ghost-muted">
                <PencilIcon />
                Draw on it
              </Button>
            ) : null}
            <Button size="sm" variant="ghost-muted">
              <DownloadIcon />
              Download
            </Button>
            <Button size="sm" variant="ghost-muted">
              <Trash2Icon />
              Remove
            </Button>
          </div>
        </div>
      </div>
    </article>
  );
}

export function openArtifactBeside(threadRef: ScopedThreadRef, artifact: Artifact) {
  useRightPanelStore
    .getState()
    .openMoorage(threadRef, moorageSurface("artifact", String(artifact.number), artifact.title));
}

/** A thread's side panel: what was made in this thread. */
export function ThreadArtifacts({ threadRef }: { threadRef: ScopedThreadRef }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2 text-sm">
        <span className="font-semibold">Made in this thread</span>
        <span className="text-xs text-muted-foreground">{inThread.length}</span>
        <span className="flex-1" />
        <Button size="sm" variant="ghost-muted">
          See all
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {inThread.map((entry) => (
          <ArtifactRow
            key={entry.number}
            artifact={entry}
            onOpen={(next) => openArtifactBeside(threadRef, next)}
          />
        ))}
      </ScrollArea>
    </div>
  );
}

/** Under an agent's reply: what that turn made. */
export function MadeHere({ threadRef }: { threadRef: ScopedThreadRef | undefined }) {
  return (
    <div className="mt-3 grid grid-cols-3 gap-2">
      {inThread.map((entry) => {
        const { icon: Icon } = KINDS[entry.kind];
        return (
          <button
            key={entry.number}
            type="button"
            onClick={() => threadRef && openArtifactBeside(threadRef, entry)}
            className="min-w-0 overflow-hidden rounded-lg border bg-card text-left hover:bg-accent/40"
          >
            <Picture artifact={entry} className="aspect-[16/9] w-full border-b" />
            <span className="flex items-center gap-2 px-2.5 py-2 text-xs">
              <Icon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{entry.title}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
