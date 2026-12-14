/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { Proof, SamplePicture, WorkTask } from "@t3tools/client-runtime/moorage-sample-work";
import { ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import type { WorkRowView } from "../products/model";
import { useProducts } from "../products/store";
import { STATUS_LOOK, type StatusKey } from "../shared/look";
import { WorkItemRow } from "../shared/WorkItemRow";
import { pretend } from "./pretend";
import {
  KIND_LABEL,
  findItem,
  isFinished,
  itemKey,
  itemsUnder,
  linesToAgree,
  notStarted,
  numbered,
  progressUnder,
  provedLines,
  timeAgo,
} from "./workItem";
import { WorkItemHistory } from "./WorkItemHistory";

/** Another item in a list that says something about each, such as what it changed. */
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
    <div className="-mx-3">
      <WorkItemRow row={row} selected={current} onOpen={onOpen} />
      {note ? <p className="pr-3 pb-1 pl-9.5 text-xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}

interface ItemProps {
  readonly row: WorkRowView;
  readonly onOpen: (row: WorkRowView) => void;
}

function Section({
  title,
  count,
  children,
}: {
  readonly title: string;
  readonly count?: string | null;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="border-t px-4 py-4 text-sm leading-relaxed first:border-t-0 @lg/item:px-5"
    >
      <h3 className="mb-1.5 flex items-baseline gap-2 font-semibold">
        {title}
        {count ? (
          <span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
        ) : null}
      </h3>
      {children}
    </section>
  );
}

function Fold({
  title,
  count,
  children,
}: {
  readonly title: string;
  readonly count?: number | string;
  readonly children: ReactNode;
}) {
  return (
    <Collapsible render={<section aria-label={title} />} className="border-t">
      <CollapsibleTrigger className="group flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @lg/item:px-5">
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90"
        />
        <span className="font-medium">{title}</span>
        {count === undefined ? null : (
          <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
        )}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="pr-4 pb-4 pl-10.5 text-sm leading-relaxed @lg/item:pr-5 @lg/item:pl-11.5">
          {children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function Bullets({ lines }: { readonly lines: ReadonlyArray<string> }) {
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-4 marker:text-muted-foreground">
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

/** A state by its icon, with the word for those who can't see it. */
function StateIcon({ status, word }: { readonly status: StatusKey; readonly word: string }) {
  const { icon: Icon, text } = STATUS_LOOK[status];
  return (
    <span className="flex shrink-0">
      <Icon aria-hidden className={cn("size-4", text)} />
      <span className="sr-only">{word}</span>
    </span>
  );
}

const PROOF_LABEL = {
  picture: "picture",
  test: "test",
  commit: "commit",
  "pull-request": "pull request",
} as const satisfies Record<Proof["kind"], string>;

/** A promise and its proof. The whole line opens the proof, so it is easy to hit on a phone. */
function PromiseLine({
  text,
  proof,
  mark,
}: {
  readonly text: string;
  readonly proof: Proof | undefined;
  /** Whether the line says that it is proved, not proved yet, or nothing at all. */
  readonly mark: "proved" | "not-yet" | "none" | null;
}) {
  const [shown, setShown] = useState(false);
  const inPlace = proof?.kind === "picture" || proof?.kind === "test";
  const body = (
    <>
      {mark === null ? null : (
        <span className="mt-0.75">
          <StateIcon
            status={mark === "proved" ? "done" : "not-started"}
            word={mark === "proved" ? "Proved: " : "Not proved: "}
          />
        </span>
      )}
      <span className="block min-w-0 flex-1 gap-x-4 @[30rem]/item:flex">
        <span className="block min-w-0 flex-1 [overflow-wrap:anywhere]">{text}</span>
        {proof ? (
          <span className="block shrink-0 text-info-foreground underline-offset-2 group-hover:underline">
            {inPlace && shown ? "Hide" : "See"} {PROOF_LABEL[proof.kind]}
          </span>
        ) : mark === "not-yet" ? (
          <span aria-hidden className="block shrink-0 text-muted-foreground">
            Not yet
          </span>
        ) : null}
      </span>
    </>
  );
  if (!proof) return <li className="flex gap-2.5 py-1.5">{body}</li>;
  const see = () => {
    if (inPlace) return setShown(!shown);
    pretend(proof.kind === "commit" ? `Commit ${proof.id}` : `Pull request ${proof.number}`);
  };
  return (
    <li>
      <button
        type="button"
        aria-expanded={inPlace ? shown : undefined}
        onClick={see}
        className="group -mx-2 flex w-[calc(100%+1rem)] cursor-pointer gap-2.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
      >
        {body}
      </button>
      {shown ? (
        <div className={cn("pb-2", mark !== null && "pl-6.5")}>
          {proof.kind === "picture" ? <Picture picture={proof.picture} /> : null}
          {proof.kind === "test" ? (
            <p className="text-muted-foreground">The test “{proof.name}” passes.</p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function FinishedWhen({ row }: { readonly row: WorkRowView }) {
  const lines = row.detail?.acceptance ?? [];
  if (lines.length === 0) return null;
  const { proved, of } = provedLines(row);
  const started = !notStarted(row);
  return (
    <Section
      title={row.kind === "bug" ? "Fixed when" : "Finished when"}
      count={started ? `${proved} of ${of} proved` : null}
    >
      <ul>
        {numbered(lines.map((text) => ({ text }))).map(({ number, text }) => {
          const proof = row.record.proof?.[number];
          return (
            <PromiseLine
              key={number}
              text={text}
              proof={proof}
              mark={proof ? "proved" : started ? "not-yet" : "none"}
            />
          );
        })}
      </ul>
    </Section>
  );
}

const TASK_STATE = {
  "to-do": { status: "not-started", word: "To do" },
  "in-progress": { status: "in-progress", word: "In progress" },
  done: { status: "done", word: "Done" },
} as const satisfies Record<WorkTask["state"], { status: StatusKey; word: string }>;

/** One line that opens. A Task nobody wrote more about has nothing to open. */
function Task({ task, row }: { readonly task: WorkTask; readonly row: WorkRowView }) {
  const [open, setOpen] = useState(task.state === "in-progress");
  const { status, word } = TASK_STATE[task.state];
  const proves = task.proves === undefined ? undefined : row.detail?.acceptance[task.proves - 1];
  const facts = [
    [
      "Who",
      task.who &&
        `${task.who}${task.finishedHoursAgo === undefined ? "" : `, finished ${timeAgo(task.finishedHoursAgo)}`}`,
    ],
    [task.state === "done" ? "Proves" : "Will prove", proves],
    ["Note", task.note],
  ].filter((fact): fact is [string, string] => Boolean(fact[1]));
  const more = Boolean(task.what) || facts.length > 0;
  const line = (
    <>
      <StateIcon status={status} word={`${word}: `} />
      {open ? (
        <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{task.title}</span>
      ) : (
        <SharedTooltipTrigger
          label={task.title}
          render={<span className="min-w-0 flex-1 truncate font-medium" />}
        >
          {task.title}
        </SharedTooltipTrigger>
      )}
      {task.state === "in-progress" ? <Badge variant="warning">{word}</Badge> : null}
    </>
  );
  if (!more)
    return (
      <li className="flex min-h-10 items-center gap-2.5 rounded-lg border px-3 py-2">{line}</li>
    );
  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<li />} className="rounded-lg border">
      <CollapsibleTrigger className="flex min-h-10 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
        {line}
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-2.5 px-3 pt-0.5 pb-3 @[30rem]/item:pl-9.5">
          {task.what ? <p>{task.what}</p> : null}
          {facts.length > 0 ? (
            <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 gap-y-1">
              {facts.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

const tasksDone = (tasks: ReadonlyArray<WorkTask>) =>
  `${tasks.filter((task) => task.state === "done").length} of ${tasks.length} done`;

function Tasks({ row }: { readonly row: WorkRowView }) {
  return (
    <ul className="flex flex-col gap-2">
      {row.record.tasks?.map((task) => (
        <Task key={task.title} task={task} row={row} />
      ))}
    </ul>
  );
}

function ItemRows({
  rows,
  from,
  onOpen,
}: {
  readonly rows: ReadonlyArray<WorkRowView>;
  /** The item they are listed in: only another Project's items name theirs. */
  readonly from: WorkRowView;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  return (
    <div className="-mx-3 flex flex-col gap-0.5">
      {rows.map((row) => (
        <WorkItemRow
          key={itemKey(row)}
          row={row}
          showProject={row.project.slug !== from.project.slug}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

function StoriesAndBugs({ row, onOpen }: ItemProps) {
  const under = itemsUnder(row);
  const without = (row.detail?.requirements ?? []).filter(
    (_, index) => row.record.requirementLinks?.[index + 1]?.coveredBy === undefined,
  );
  if (under.length === 0) return null;
  return (
    <Section title="Stories and Bugs" count={progressUnder(under)}>
      <ItemRows rows={under} from={row} onOpen={onOpen} />
      {without.length > 0 ? (
        <div className="mt-2 text-muted-foreground">
          <p>Still without a Story:</p>
          <Bullets lines={without} />
        </div>
      ) : null}
    </Section>
  );
}

const hasTasks = ({ record }: WorkRowView) => (record.tasks?.length ?? 0) > 0;

/** What the item is and how far it is, in the order a person asks. */
export function WorkItemMain({ row, onOpen }: ItemProps) {
  const { detail, record } = row;
  return (
    <>
      {row.kind === "bug" && (detail?.problem || record.picture || record.affects) ? (
        <Section title="What happens">
          {detail?.problem ? <p>{detail.problem}</p> : null}
          {record.picture ? <Picture picture={record.picture} /> : null}
          {record.affects ? (
            <p className="mt-2 text-muted-foreground">Who notices: {record.affects}</p>
          ) : null}
        </Section>
      ) : null}
      {detail?.purpose || record.included ? (
        <Section title={row.kind === "bug" ? "What should happen" : "What you get"}>
          {detail?.purpose ? <p>{detail.purpose}</p> : null}
          {record.included ? (
            <div className="mt-2">
              <Bullets lines={record.included} />
            </div>
          ) : null}
        </Section>
      ) : null}
      {row.kind === "feature" ? (
        <StoriesAndBugs row={row} onOpen={onOpen} />
      ) : (
        <>
          <FinishedWhen row={row} />
          {hasTasks(row) && !isFinished(row) ? (
            <Section title="Tasks" count={tasksDone(record.tasks ?? [])}>
              <Tasks row={row} />
            </Section>
          ) : null}
        </>
      )}
    </>
  );
}

/** What is there when somebody wants to know more, each behind its own line. */
export function WorkItemFolds({ row, onOpen }: ItemProps) {
  const products = useProducts();
  const { detail, record } = row;
  const spec = record.spec ?? [];
  // The strip shows what is still to agree to, beside Accept.
  const agreed = linesToAgree(row).length > 0 ? [] : spec.filter((line) => line.agreed);
  const builders = spec.filter((line) => !line.agreed);
  const why = row.kind === "bug" ? "" : (detail?.problem ?? "");
  const later = (detail?.requirements ?? []).filter(
    (_, index) => record.requirementLinks?.[index + 1]?.later,
  );
  const notIncluded = [
    ...(record.notIncluded ?? []),
    ...later.map((line) => `Left for later: ${line}`),
  ];
  const related = (record.related ?? []).flatMap((key) => findItem(products, key) ?? []);
  const findings = record.findings ?? [];
  return (
    <>
      {hasTasks(row) && isFinished(row) ? (
        <Fold title="Tasks" count={tasksDone(record.tasks ?? [])}>
          <Tasks row={row} />
        </Fold>
      ) : null}
      {record.ask || why ? (
        <Fold title={record.ask ? "Why, in your words" : "Why"}>
          {record.ask ? (
            <blockquote>
              “{record.ask.words}”<footer className="text-muted-foreground">{record.ask.by}</footer>
            </blockquote>
          ) : null}
          {why ? <p className={record.ask ? "mt-2" : undefined}>{why}</p> : null}
        </Fold>
      ) : null}
      {agreed.length > 0 ? (
        <Fold title="Rules you agreed to" count={agreed.length}>
          <ul>
            {agreed.map((line) => (
              <PromiseLine key={line.text} text={line.text} proof={line.proof} mark={null} />
            ))}
          </ul>
        </Fold>
      ) : null}
      {builders.length > 0 ? (
        <Fold title="Rules for the builder" count={builders.length}>
          <ul>
            {builders.map((line) => (
              <PromiseLine key={line.text} text={line.text} proof={line.proof} mark={null} />
            ))}
          </ul>
        </Fold>
      ) : null}
      {record.approach ? (
        <Fold title={row.kind === "bug" ? "How it is fixed" : "How it is built"}>
          <p>{record.approach}</p>
        </Fold>
      ) : null}
      {notIncluded.length > 0 ? (
        <Fold title="Not included" count={notIncluded.length}>
          <Bullets lines={notIncluded} />
        </Fold>
      ) : null}
      {related.length > 0 ? (
        <Fold title="Related" count={related.length}>
          <ItemRows rows={related} from={row} onOpen={onOpen} />
        </Fold>
      ) : null}
      {findings.length > 0 ? (
        <Fold title="Findings" count={findings.length}>
          <Bullets lines={findings} />
        </Fold>
      ) : null}
      {(record.events?.length ?? 0) > 0 ? (
        <Fold title="History">
          <WorkItemHistory row={row} />
        </Fold>
      ) : null}
    </>
  );
}

/** An item that is only a title so far. */
export const isBare = ({ detail, record }: WorkRowView) =>
  detail === null && Object.keys(record).length === 0;

export function NothingWritten({ row }: { readonly row: WorkRowView }) {
  return (
    <p className="px-4 py-4 text-sm text-muted-foreground @lg/item:px-5">
      Nothing is written about this {KIND_LABEL[row.kind]} yet.
    </p>
  );
}
