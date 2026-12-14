/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  Maximize2Icon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { usePrimaryEnvironmentId } from "~/state/environments";
import type { ProjectEntry } from "../products/data";
import { setFirstStart } from "../products/firstStart";
import { defaultCheckout, useCheckouts } from "../products/scope";
import { stateVariant, type WorkRowView } from "../products/model";
import type { OpenMode } from "./openMode";

const PRIORITY: Record<string, string> = { p0: "Urgent", p1: "High", p2: "Medium", p3: "Low" };
const MODES: ReadonlyArray<{ mode: OpenMode; label: string; icon: ReactNode }> = [
  { mode: "panel", label: "Panel", icon: <PanelRightIcon /> },
  { mode: "modal", label: "Modal", icon: <SquareIcon /> },
  { mode: "full", label: "Full", icon: <Maximize2Icon /> },
];

function Section({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
      <div className="text-sm leading-relaxed whitespace-pre-line">{children}</div>
    </section>
  );
}

function Lines({
  label,
  lines,
}: {
  readonly label: string;
  readonly lines: ReadonlyArray<string>;
}) {
  if (lines.length === 0) return null;
  return (
    <Section label={label}>
      <ol className="flex flex-col gap-1.5">
        {lines.map((line, index) => (
          <li key={line} className="flex gap-2">
            <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
              {index + 1}
            </span>
            <span>{line}</span>
          </li>
        ))}
      </ol>
    </Section>
  );
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate">{children}</span>
    </div>
  );
}

/**
 * One Work item, the same wherever it is docked: beside the Project's list, in a thread's right
 * panel, as a modal or using the whole area. The host decides what each mode means there.
 */
export function WorkItemView({
  project,
  number,
  rows,
  mode,
  onMode,
  onNavigate,
  onClose,
}: {
  readonly project: ProjectEntry;
  readonly number: number;
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly mode: OpenMode;
  readonly onMode: (mode: OpenMode) => void;
  readonly onNavigate: (number: number) => void;
  readonly onClose: () => void;
}) {
  const { handleNewThread } = useHandleNewThread();
  const checkout = defaultCheckout(useCheckouts(project), usePrimaryEnvironmentId());
  const newThread = () =>
    checkout
      ? void handleNewThread(scopeProjectRef(checkout.environmentId, checkout.id))
      : setFirstStart([project]);
  const pretend = (title: string) =>
    toastManager.add({ type: "success", title, description: "Prototype: nothing is saved yet." });
  const index = rows.findIndex((row) => row.number === number);
  const row = rows[index];
  const detail = row?.detail ?? null;
  const previous = rows[index - 1];
  const next = index < 0 ? undefined : rows[index + 1];

  return (
    <div className="@container/item flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <span className="shrink-0 text-xs capitalize text-muted-foreground">
          {row?.kind ?? "Item"} {number}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium @max-md/item:invisible">
          {row?.title ?? "…"}
        </span>
        {row ? <Badge variant={stateVariant(row.state)}>{row.stateLabel}</Badge> : null}
        {row?.state === "proposed" ? (
          <Button size="xs" variant="outline" onClick={() => pretend(`Accepted #${number}`)}>
            <CheckIcon />
            Accept
          </Button>
        ) : null}
        <div className="flex items-center">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Previous item"
            disabled={!previous}
            onClick={() => previous && onNavigate(previous.number)}
          >
            <ArrowUpIcon />
          </Button>
          <span className="hidden px-1 text-xs tabular-nums text-muted-foreground @md/item:inline">
            {index + 1} of {rows.length}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Next item"
            disabled={!next}
            onClick={() => next && onNavigate(next.number)}
          >
            <ArrowDownIcon />
          </Button>
        </div>
        <div className="hidden items-center gap-0.5 rounded-md bg-muted p-0.5 @md/item:flex">
          {MODES.map((entry) => (
            <Button
              key={entry.mode}
              size="xs"
              variant={mode === entry.mode ? "outline" : "ghost"}
              aria-label={entry.label}
              title={entry.label}
              onClick={() => onMode(entry.mode)}
            >
              {entry.icon}
              <span className="hidden @2xl/item:inline">{entry.label}</span>
            </Button>
          ))}
        </div>
        <Button size="icon-xs" variant="ghost" aria-label="Close" onClick={onClose}>
          <XIcon />
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="grid gap-6 p-4 @3xl/item:grid-cols-[minmax(0,1fr)_16rem] @3xl/item:gap-8 @3xl/item:p-6">
          <h2 className="text-lg leading-snug font-semibold @md/item:hidden">{row?.title}</h2>
          <aside className="flex flex-col gap-3 @3xl/item:order-2">
            <div className="flex flex-wrap gap-1.5">
              {row?.state === "accepted" ? (
                <Button size="xs" onClick={() => pretend(`Started #${number}`)}>
                  <PlayIcon />
                  Start
                </Button>
              ) : row?.state === "proposed" ? (
                <Button size="xs" onClick={newThread}>
                  Work on it
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onClick={newThread}>
                <PlusIcon />
                New thread
              </Button>
            </div>
            <div className="rounded-lg border px-3 py-1.5">
              <Field label="Project">{project.name}</Field>
              <Field label="Area">{row?.area}</Field>
              <Field label="Priority">{row ? PRIORITY[row.priority] : null}</Field>
              <Field label="Size">{row?.size.toUpperCase()}</Field>
            </div>
          </aside>

          <div className="flex min-w-0 flex-col gap-5">
            {detail === null ? (
              <p className="text-sm text-muted-foreground">This sample item has no text.</p>
            ) : (
              <>
                <Section label="Purpose">{detail.purpose}</Section>
                <Section label="Problem">{detail.problem}</Section>
                <Lines label="Requirements" lines={detail.requirements} />
                <Lines label="Acceptance" lines={detail.acceptance} />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
