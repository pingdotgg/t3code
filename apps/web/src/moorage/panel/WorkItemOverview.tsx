/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type {
  Proof,
  RequirementLinks,
  SamplePicture,
  SpecLine,
} from "@t3tools/client-runtime/moorage-sample-work";
import { ChevronRightIcon, CircleCheckIcon, CircleDashedIcon, HandshakeIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { PullRequestSection } from "~/components/pullRequest/PullRequestSummaryTab";
import { InlineButton } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { cn } from "~/lib/utils";
import { STATE_DOT, type WorkRowView } from "../products/model";
import {
  KIND_LABEL,
  itemKey,
  itemName,
  itemsUnder,
  linesToAgree,
  listed,
  numbered,
  progressUnder,
  projectItem,
} from "./workItem";

export interface ItemActions {
  readonly open: (row: WorkRowView) => void;
  /** Stands in for anything the prototype can't do yet. */
  readonly pretend: (title: string) => void;
}

interface ItemProps extends ItemActions {
  readonly row: WorkRowView;
}

/** Another item, named in full: its state, its number and its whole title. */
export function ItemLink({
  row,
  onOpen,
  note,
  current = false,
}: {
  readonly row: WorkRowView;
  readonly onOpen: (row: WorkRowView) => void;
  readonly note?: string;
  /** Open beside the list this is in. */
  readonly current?: boolean;
}) {
  return (
    <button
      type="button"
      aria-current={current ? "true" : undefined}
      onClick={() => onOpen(row)}
      className={cn(
        "-mx-2 flex items-baseline gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        current && "bg-accent/70 hover:bg-accent/70",
      )}
    >
      <span
        aria-hidden
        className={cn("size-2 shrink-0 -translate-y-px rounded-full", STATE_DOT[row.state])}
      />
      <span className="min-w-0 flex-1">
        {row.title}
        <span className="block text-xs text-muted-foreground">
          {itemName(row)} · {row.stateLabel}
        </span>
        {note ? <span className="block text-xs text-muted-foreground">{note}</span> : null}
      </span>
    </button>
  );
}

interface Line {
  readonly number: number;
  readonly text: string;
}

export function Numbered<Entry extends Line>({
  lines,
  under,
}: {
  readonly lines: ReadonlyArray<Entry>;
  readonly under?: (line: Entry) => ReactNode;
}) {
  return (
    <ol className="flex flex-col gap-3">
      {lines.map((line) => (
        <li
          key={line.number}
          value={line.number}
          className="flex items-baseline gap-3 text-sm leading-relaxed"
        >
          <span className="w-3 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
            {line.number}
          </span>
          <div className="min-w-0 flex-1">
            {line.text}
            {under?.(line)}
          </div>
        </li>
      ))}
    </ol>
  );
}

const texts = (lines: ReadonlyArray<string> = []) => numbered(lines.map((text) => ({ text })));

function Bullets({ lines }: { readonly lines: ReadonlyArray<string> }) {
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm leading-relaxed marker:text-muted-foreground">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function Picture({ picture }: { readonly picture: SamplePicture }) {
  return (
    <img
      src={picture.src}
      alt={picture.alt}
      className="mt-2 aspect-video w-full max-w-md rounded-md border"
    />
  );
}

function ProofLine({
  proof,
  agreed = false,
  pretend,
}: {
  readonly proof: Proof | undefined;
  /** Marks a spec line the person agreed to by accepting the item. */
  readonly agreed?: boolean | undefined;
  readonly pretend: (title: string) => void;
}) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <span className="mt-0.5 flex flex-wrap items-center gap-x-4 text-xs text-muted-foreground">
        {agreed ? (
          <span className="flex items-center gap-1.5">
            <HandshakeIcon aria-hidden className="size-3.5" />
            <span>
              Agreed<span className="sr-only"> when this was accepted</span>
            </span>
          </span>
        ) : null}
        {proof ? (
          <span className="flex items-center gap-1.5">
            <CircleCheckIcon aria-hidden className="size-3.5 text-success-foreground" />
            <span>
              Proved by{" "}
              {proof.kind === "picture" ? (
                <InlineButton aria-expanded={shown} onClick={() => setShown(!shown)}>
                  a picture
                </InlineButton>
              ) : proof.kind === "commit" ? (
                <InlineButton onClick={() => pretend(`Commit ${proof.id}`)}>
                  commit <span className="font-mono">{proof.id}</span>
                </InlineButton>
              ) : (
                <InlineButton onClick={() => pretend(`Pull request ${proof.number}`)}>
                  pull request {proof.number}
                </InlineButton>
              )}
            </span>
          </span>
        ) : (
          <span className="flex items-center gap-1.5">
            <CircleDashedIcon aria-hidden className="size-3.5" />
            Not proved yet
          </span>
        )}
      </span>
      {proof?.kind === "picture" && shown ? <Picture picture={proof.picture} /> : null}
    </>
  );
}

const Text = ({ children }: { readonly children: string }) => (
  <p className="text-sm leading-relaxed">{children}</p>
);

const Quiet = ({ children }: { readonly children: ReactNode }) => (
  <span className="mt-0.5 block text-xs text-muted-foreground">{children}</span>
);

function RequirementNote({
  links,
  row,
  open,
}: {
  readonly links: RequirementLinks | undefined;
  readonly row: WorkRowView;
  readonly open: (row: WorkRowView) => void;
}) {
  if (row.kind === "feature") {
    const story = projectItem(row.project, links?.coveredBy);
    return (
      <Quiet>
        {story ? (
          <>
            Covered by <InlineButton onClick={() => open(story)}>{itemName(story)}</InlineButton>
          </>
        ) : (
          "No Story yet"
        )}
      </Quiet>
    );
  }
  if (links?.later) return <Quiet>Left for later</Quiet>;
  if (!links?.checkedBy) return null;
  return (
    <Quiet>
      Checked by {links.checkedBy.length === 1 ? "line" : "lines"} {listed(links.checkedBy)}
    </Quiet>
  );
}

interface Section {
  readonly title: string;
  /** Null leaves the whole section out. */
  readonly draw: (item: ItemProps) => ReactNode;
  readonly count?: (row: WorkRowView) => string;
  readonly folded?: boolean;
}

const text = (title: string, read: (row: WorkRowView) => string | undefined): Section => ({
  title,
  draw: ({ row }) => {
    const words = read(row);
    return words ? <Text>{words}</Text> : null;
  },
});

const bullets = (title: string, key: "included" | "notIncluded"): Section => ({
  title,
  draw: ({ row }) => {
    const lines = row.record[key] ?? [];
    return lines.length > 0 ? <Bullets lines={lines} /> : null;
  },
});

const ASK: Section = {
  title: "The ask",
  draw: ({ row }) =>
    row.record.ask ? (
      <blockquote className="border-l-2 pl-3 text-sm leading-relaxed">
        “{row.record.ask.words}”
        <footer className="mt-0.5 text-xs text-muted-foreground">{row.record.ask.by}</footer>
      </blockquote>
    ) : null,
};

const acceptance = (title: string): Section => ({
  title,
  draw: ({ row, pretend }) => {
    const lines = texts(row.detail?.acceptance);
    return lines.length === 0 ? null : (
      <Numbered
        lines={lines}
        under={({ number }) => <ProofLine proof={row.record.proof?.[number]} pretend={pretend} />}
      />
    );
  },
});

function Spec({ row, pretend }: ItemProps) {
  const [open, setOpen] = useState(false);
  const lines = numbered(row.record.spec ?? []);
  const agreed = lines.filter((line) => line.agreed);
  const builder = lines.filter((line) => !line.agreed);
  const proof = (line: SpecLine) => (
    <ProofLine proof={line.proof} agreed={line.agreed} pretend={pretend} />
  );
  // Lines still to agree to are beside Accept.
  const shown = linesToAgree(row).length > 0 ? [] : agreed;
  return (
    <div className="flex flex-col gap-3">
      {shown.length > 0 ? <Numbered lines={shown} under={proof} /> : null}
      {builder.length > 0 ? (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
            {builder.length} {agreed.length > 0 ? "more " : ""}for the builder
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", open && "rotate-90")}
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="pt-3">
              <Numbered lines={builder} under={proof} />
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </div>
  );
}

const SPEC: Section = {
  title: "Spec",
  draw: (item) => {
    const { state, record } = item.row;
    if (record.spec)
      return linesToAgree(item.row).length === record.spec.length ? null : <Spec {...item} />;
    return state === "proposed" && record.needsSpec ? (
      <p className="text-sm text-muted-foreground">Needs a spec: {record.needsSpec}</p>
    ) : null;
  },
};

const TASKS: Section = {
  title: "Tasks",
  count: ({ record }) =>
    `${record.tasks?.filter((task) => task.done).length} of ${record.tasks?.length} done`,
  draw: ({ row, pretend }) =>
    row.record.tasks ? (
      <ul className="flex flex-col gap-2">
        {row.record.tasks.map((task) => (
          <li key={task.title}>
            <label className="flex items-baseline gap-3 text-sm leading-relaxed">
              <Checkbox
                checked={task.done}
                className="translate-y-0.5"
                onCheckedChange={() => pretend(task.title)}
              />
              <span className={cn("min-w-0 flex-1", task.done && "text-muted-foreground")}>
                {task.title}
              </span>
            </label>
          </li>
        ))}
      </ul>
    ) : null,
};

const REQUIREMENTS: Section = {
  title: "Requirements",
  draw: ({ row, open }) => {
    const lines = texts(row.detail?.requirements);
    return lines.length === 0 ? null : (
      <Numbered
        lines={lines}
        under={({ number }) => (
          <RequirementNote links={row.record.requirementLinks?.[number]} row={row} open={open} />
        )}
      />
    );
  },
};

const UNDER_IT: Section = {
  title: "Stories and Bugs",
  count: (row) => progressUnder(itemsUnder(row)),
  draw: ({ row, open }) => {
    const under = itemsUnder(row);
    return under.length === 0 ? null : (
      <div className="flex flex-col">
        {under.map((entry) => (
          <ItemLink key={entry.number} row={entry} onOpen={open} />
        ))}
      </div>
    );
  },
};

const approach = (title: string): Section => ({
  ...text(title, (row) => row.record.approach),
  folded: true,
});

/** What Overview shows for each type, in this order. A new type is one more entry. */
const SECTIONS: Record<WorkRowView["kind"], ReadonlyArray<Section>> = {
  story: [
    ASK,
    text("Why", (row) => row.detail?.problem),
    text("Outcome", (row) => row.detail?.purpose),
    acceptance("Acceptance"),
    SPEC,
    TASKS,
    REQUIREMENTS,
    bullets("Not included", "notIncluded"),
    approach("How it is built"),
  ],
  bug: [
    ASK,
    {
      title: "What happens",
      draw: ({ row }) =>
        row.detail?.problem || row.record.picture ? (
          <>
            {row.detail?.problem ? <Text>{row.detail.problem}</Text> : null}
            {row.record.picture ? <Picture picture={row.record.picture} /> : null}
          </>
        ) : null,
    },
    text("What should happen", (row) => row.detail?.purpose),
    text("Who it affects", (row) => row.record.affects),
    acceptance("Fixed when"),
    SPEC,
    TASKS,
    REQUIREMENTS,
    approach("How it is fixed"),
  ],
  feature: [
    ASK,
    text("Why", (row) => row.detail?.problem),
    text("Outcome", (row) => row.detail?.purpose),
    UNDER_IT,
    REQUIREMENTS,
    bullets("Included", "included"),
    bullets("Not included", "notIncluded"),
  ],
};

export function WorkItemOverview(item: ItemProps) {
  const { row } = item;
  const drawn = SECTIONS[row.kind].flatMap((section) => {
    const body = section.draw(item);
    return body === null ? [] : [{ ...section, body }];
  });
  if (drawn.length === 0)
    return (
      <p className="px-4 py-3 text-sm text-muted-foreground">
        Nothing is written about this {KIND_LABEL[row.kind]} yet.
      </p>
    );
  return drawn.map(({ title, body, count, folded }) => (
    <PullRequestSection
      key={title}
      title={title}
      openKey={`moorage:${itemKey(row)}:${title}`}
      defaultOpen={!folded}
      actions={
        count ? (
          <span className="text-xs text-muted-foreground tabular-nums">{count(row)}</span>
        ) : null
      }
    >
      {body}
    </PullRequestSection>
  ));
}
