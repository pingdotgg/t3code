import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BunnyDeliverableKind, BunnySnapshot, BunnySpaceId } from "@t3tools/contracts/bunny";
import { T, useGT } from "gt-react";
import {
  FileCode2Icon,
  FileTextIcon,
  FolderArchiveIcon,
  GitCompareIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";

export function BunnyLibraryDialog(props: {
  readonly open: boolean;
  readonly snapshot: BunnySnapshot;
  readonly onClose: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const [spaceFilter, setSpaceFilter] = useState<BunnySpaceId | "all">("all");
  const [kindFilter, setKindFilter] = useState<BunnyDeliverableKind | "all">("all");

  if (!props.open) return null;

  const spaceById = new Map(props.snapshot.spaces.map((space) => [space.id, space]));
  const filtered = props.snapshot.deliverables.filter((item) => {
    if (spaceFilter !== "all" && item.spaceId !== spaceFilter) return false;
    if (kindFilter !== "all" && item.kind !== kindFilter) return false;
    return true;
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={gt`Bunny Deliverables Library`}
    >
      <div className="flex max-h-[82vh] w-full max-w-3xl flex-col rounded-xl border border-border bg-background shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <FolderArchiveIcon className="size-4 text-primary" />
            <h2 className="text-sm font-semibold">
              <T>Bunny /library Deliverables</T>
            </h2>
            <span className="rounded-full bg-muted px-2 py-0.5 text-2xs text-muted-foreground">
              {filtered.length}
            </span>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={props.onClose}
            aria-label={gt`Close library`}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
          <select
            className="rounded-md border border-border bg-background px-2 py-1 text-xs"
            value={spaceFilter}
            onChange={(event) => setSpaceFilter(event.target.value as BunnySpaceId | "all")}
          >
            <option value="all">{gt`All /spaces`}</option>
            {props.snapshot.spaces.map((space) => (
              <option key={space.id} value={space.id}>
                {space.name}
              </option>
            ))}
          </select>

          <select
            className="rounded-md border border-border bg-background px-2 py-1 text-xs"
            value={kindFilter}
            onChange={(event) => setKindFilter(event.target.value as BunnyDeliverableKind | "all")}
          >
            <option value="all">{gt`All kinds`}</option>
            <option value="code_diff">{gt`Code diff`}</option>
            <option value="file">{gt`File`}</option>
            <option value="report">{gt`Report`}</option>
          </select>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {filtered.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
              <T>
                No verified deliverables yet. Claim completed Bunny task cards to archive them into
                /library.
              </T>
            </div>
          ) : (
            <div className="space-y-2">
              {filtered.map((item) => {
                const spaceName = item.spaceId ? spaceById.get(item.spaceId)?.name : undefined;
                return (
                  <div
                    key={item.id}
                    className="flex items-start justify-between gap-3 rounded-lg border border-border bg-muted/20 p-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {item.kind === "code_diff" ? (
                          <GitCompareIcon className="size-3.5 text-success" />
                        ) : item.kind === "file" ? (
                          <FileCode2Icon className="size-3.5 text-info" />
                        ) : (
                          <FileTextIcon className="size-3.5 text-warning" />
                        )}
                        <span className="truncate text-xs font-medium">{item.title}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-3xs uppercase text-muted-foreground">
                          {item.kind}
                        </span>
                        {spaceName ? (
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-3xs text-primary">
                            {spaceName}
                          </span>
                        ) : null}
                      </div>
                      {item.path ? (
                        <div className="truncate font-mono text-2xs text-muted-foreground">
                          {item.path}
                        </div>
                      ) : null}
                      <p className="text-xs text-muted-foreground">{item.summary}</p>
                    </div>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        props.onOpenThread(item.workerThreadId);
                        props.onClose();
                      }}
                    >
                      <T>Open Worker</T>
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
