/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { MoorageWorkItem } from "@t3tools/contracts";
import { useId, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import type { ProjectEntry } from "../products/data";
import type { WorkRowView } from "../products/model";
import { useProducts } from "../products/store";
import { isFinished, isPlanning, itemName, KIND_LABEL, parentKindOf } from "./workItem";
import {
  addNote,
  createItem,
  decide,
  markDone,
  setMilestone,
  updateItem,
  type Kept,
} from "./workActions";

/** A labelled field; a function child gets the id its input takes, so the label names it. */
function Field({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode | ((id: string) => ReactNode);
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={typeof children === "function" ? id : undefined}>{label}</Label>
      {typeof children === "function" ? children(id) : children}
    </div>
  );
}

function Problem({ text }: { readonly text: string | null }) {
  return text ? <p className="text-sm text-destructive-foreground">{text}</p> : null;
}

function Choice<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: Value;
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly onChange: (value: Value) => void;
}) {
  return (
    <Field label={label}>
      <Select value={value} onValueChange={(next) => (next === null ? undefined : onChange(next))}>
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue>{options.find((option) => option.value === value)?.label}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
}

const PRIORITIES = [
  { value: "p0", label: "Urgent" },
  { value: "p1", label: "High" },
  { value: "p2", label: "Medium" },
  { value: "p3", label: "Low" },
] as const;
const SIZES = [
  { value: "none", label: "Not sized" },
  { value: "s", label: "S" },
  { value: "m", label: "M" },
  { value: "l", label: "L" },
  { value: "xl", label: "XL" },
] as const;

const areaOptions = (areas: ReadonlyArray<string>) => [
  { value: "", label: "No area" },
  ...areas.map((area) => ({ value: area, label: area })),
];

/** The open items of the kind this one may go under, and the one it is under now. */
function ParentChoice({
  kind,
  rows,
  value,
  onChange,
}: {
  readonly kind: WorkRowView["kind"];
  readonly rows: ProjectEntry["items"];
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const parentKind = parentKindOf(kind);
  const parents = rows.filter(
    (row) => row.kind === parentKind && (String(row.number) === value || !isFinished(row)),
  );
  if (parentKind === null || (parents.length === 0 && value === "")) return null;
  return (
    <Choice
      label={KIND_LABEL[parentKind]}
      value={value}
      options={[
        { value: "", label: "None" },
        ...parents.map((row) => ({ value: String(row.number), label: row.title })),
      ]}
      onChange={onChange}
    />
  );
}

/** Accept or Reject, with the person's words. Accepting needs them. */
export function DecideDialog({
  row,
  decision,
  onClose,
  onDecided,
}: {
  readonly row: WorkRowView;
  readonly decision: "accept" | "reject" | null;
  readonly onClose: () => void;
  readonly onDecided?: (() => void) | undefined;
}) {
  const [words, setWords] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const accept = decision === "accept";
  const close = () => {
    setWords("");
    setProblem(null);
    onClose();
  };
  const send = async () => {
    if (decision === null) return;
    if (accept && words.trim() === "") return setProblem("Write in your words why you accept it.");
    setSending(true);
    const result = await decide(row, decision, words);
    setSending(false);
    if (result) return setProblem(result.problem);
    close();
    onDecided?.();
  };
  return (
    <Dialog open={decision !== null} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {accept ? "Accept" : "Reject"} {itemName(row)}
          </DialogTitle>
          <DialogDescription>{row.title}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Field label={accept ? "In your words, why yes" : "Why not (optional)"}>
            {(id) => (
              <Textarea
                id={id}
                autoFocus
                value={words}
                onChange={(event) => setWords(event.target.value)}
                placeholder={accept ? "Yes, build this first." : "Not needed any more."}
              />
            )}
          </Field>
          <Problem text={problem} />
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant={accept ? "default" : "destructive"}
            disabled={sending}
            onClick={() => void send()}
          >
            {accept ? "Accept" : "Reject"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Only a person marks an item Done. */
export async function confirmDone(row: WorkRowView) {
  const result = await markDone(row);
  toastManager.add(
    result
      ? {
          type: "error",
          title: `${itemName(row)} was not marked done`,
          description: result.problem,
        }
      : { type: "success", title: `${itemName(row)} is done` },
  );
}

interface Draft {
  /** The parent's number, or "" for none. */
  readonly parent: string;
  readonly title: string;
  readonly area: string;
  readonly priority: MoorageWorkItem["priority"];
  readonly size: MoorageWorkItem["size"] | "none";
  readonly statement: string;
  readonly outcome: string;
  readonly requirements: string;
  readonly acceptance: string;
  readonly approach: string;
}

const draftOf = (item: MoorageWorkItem): Draft => ({
  parent: item.parent === null ? "" : String(item.parent),
  title: item.title,
  area: item.area ?? "",
  priority: item.priority,
  size: item.size ?? "none",
  statement: item.problem.statement,
  outcome: item.problem.expectedOutcome,
  requirements: item.requirements.map((entry) => entry.text).join("\n"),
  acceptance: item.acceptance.map((entry) => entry.text).join("\n"),
  approach: item.approach,
});

const textLines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/**
 * Which old line each new one is: the same text keeps its id, so removing or adding a line changes
 * nothing else; a changed line takes the id of an unmatched one in its place, as a rewording.
 */
function matchLines<Line extends { readonly id: number; readonly text: string }>(
  before: ReadonlyArray<Line>,
  texts: ReadonlyArray<string>,
): ReadonlyArray<Line | undefined> {
  const free = new Set(before);
  const same = texts.map((text) => {
    const line = before.find((entry) => free.has(entry) && entry.text === text);
    if (line) free.delete(line);
    return line;
  });
  return same.map((line, index) => {
    if (line) return line;
    const placed = before[index];
    if (placed === undefined || !free.has(placed)) return undefined;
    free.delete(placed);
    return placed;
  });
}

/** One line each. */
function changeOf(item: MoorageWorkItem, draft: Draft) {
  const requirementTexts = textLines(draft.requirements);
  const requirementLines = matchLines(item.requirements, requirementTexts);
  const requirements = requirementTexts.map((text, index) => {
    const before = requirementLines[index];
    return before ? { id: before.id, text, deferred: before.deferred } : { text, deferred: false };
  });
  const kept = new Set(requirements.flatMap((entry) => ("id" in entry ? [entry.id] : [])));
  const acceptanceTexts = textLines(draft.acceptance);
  const acceptanceLines = matchLines(item.acceptance, acceptanceTexts);
  const acceptance = acceptanceTexts.map((text, index) => {
    const before = acceptanceLines[index];
    return before
      ? { id: before.id, text, covers: before.covers.filter((id) => kept.has(id)) }
      : { text, covers: [] };
  });
  const parent = draft.parent === "" ? null : Number(draft.parent);
  return {
    ...(parent === item.parent ? {} : { parent }),
    title: draft.title.trim(),
    area: draft.area === "" ? null : draft.area,
    priority: draft.priority,
    size: draft.size === "none" ? null : draft.size,
    problem: { statement: draft.statement.trim(), expectedOutcome: draft.outcome.trim() },
    requirements,
    acceptance,
    approach: draft.approach.trim(),
  };
}

/**
 * Changes the item's text. When somebody changed it meanwhile, the person chooses: save theirs over
 * it, or take the other and start again from it.
 */
export function EditDialog({
  row,
  areas,
  open,
  onClose,
}: {
  readonly row: WorkRowView;
  readonly areas: ReadonlyArray<string>;
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const item = row.item;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [from, setFrom] = useState(0);
  const [kept, setKept] = useState<Kept>(null);
  const [sending, setSending] = useState(false);
  if (!item) return null;
  const shown = draft ?? draftOf(item);
  const base = draft === null ? item.revision : from;
  const set = (patch: Partial<Draft>) => {
    if (draft === null) setFrom(item.revision);
    setDraft({ ...shown, ...patch });
  };
  const close = () => {
    setDraft(null);
    setKept(null);
    onClose();
  };
  const save = async (revision: number) => {
    setSending(true);
    const result = await updateItem(row.number, revision, changeOf(item, shown));
    setSending(false);
    if (result) return setKept(result);
    close();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Edit {itemName(row)}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <Field label="Title">
              {(id) => (
                <Input
                  id={id}
                  value={shown.title}
                  onChange={(event) => set({ title: event.target.value })}
                />
              )}
            </Field>
            <ParentChoice
              kind={row.kind}
              rows={row.project.items}
              value={shown.parent}
              onChange={(parent) => set({ parent })}
            />
            <div className="grid gap-3 sm:grid-cols-3">
              <Choice
                label="Area"
                value={shown.area}
                options={areaOptions(areas)}
                onChange={(area) => set({ area })}
              />
              <Choice
                label="Priority"
                value={shown.priority}
                options={PRIORITIES}
                onChange={(priority) => set({ priority })}
              />
              <Choice
                label="Size"
                value={shown.size ?? "none"}
                options={SIZES}
                onChange={(size) => set({ size })}
              />
            </div>
            <Field label={row.kind === "bug" ? "What happens" : "Why"}>
              {(id) => (
                <Textarea
                  id={id}
                  value={shown.statement}
                  onChange={(event) => set({ statement: event.target.value })}
                />
              )}
            </Field>
            <Field label={row.kind === "bug" ? "What should happen" : "What you get"}>
              {(id) => (
                <Textarea
                  id={id}
                  value={shown.outcome}
                  onChange={(event) => set({ outcome: event.target.value })}
                />
              )}
            </Field>
            <Field label="Requirements, one a line">
              {(id) => (
                <Textarea
                  id={id}
                  value={shown.requirements}
                  onChange={(event) => set({ requirements: event.target.value })}
                />
              )}
            </Field>
            {isPlanning(row) ? null : (
              <Field
                label={row.kind === "bug" ? "Fixed when, one a line" : "Finished when, one a line"}
              >
                {(id) => (
                  <Textarea
                    id={id}
                    value={shown.acceptance}
                    onChange={(event) => set({ acceptance: event.target.value })}
                  />
                )}
              </Field>
            )}
            <Field label={row.kind === "bug" ? "How it is fixed" : "How it is built"}>
              {(id) => (
                <Textarea
                  id={id}
                  value={shown.approach}
                  onChange={(event) => set({ approach: event.target.value })}
                />
              )}
            </Field>
            {kept?.stale ? (
              <div
                role="alert"
                className="flex flex-col gap-2 rounded-md border border-warning/30 bg-warning/8 p-3 text-sm"
              >
                <p>Somebody changed this item meanwhile, so yours is not saved yet.</p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" disabled={sending} onClick={() => void save(item.revision)}>
                    Save mine over it
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setDraft(null);
                      setKept(null);
                    }}
                  >
                    Take theirs
                  </Button>
                </div>
              </div>
            ) : (
              <Problem text={kept?.problem ?? null} />
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={sending || shown.title.trim() === "" || kept?.stale === true}
            onClick={() => void save(base)}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const KINDS = [
  { value: "story", label: KIND_LABEL.story },
  { value: "bug", label: KIND_LABEL.bug },
  { value: "feature", label: KIND_LABEL.feature },
  { value: "epic", label: KIND_LABEL.epic },
] as const;

/** A new item in one of the Projects shown. It starts as Proposed and takes the next number. */
export function NewItemDialog({
  projects,
  open,
  onClose,
  onMade,
}: {
  readonly projects: ReadonlyArray<ProjectEntry>;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onMade: (project: ProjectEntry, number: number) => void;
}) {
  const products = useProducts();
  const [kind, setKind] = useState<(typeof KINDS)[number]["value"]>("story");
  const [projectSlug, setProjectSlug] = useState("");
  const [parent, setParent] = useState("");
  const [title, setTitle] = useState("");
  const [statement, setStatement] = useState("");
  const [area, setArea] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const project = projects.find((entry) => entry.slug === projectSlug) ?? projects[0];
  const areas = products.find((product) => product.name === project?.product)?.areas ?? [];
  const close = () => {
    setTitle("");
    setStatement("");
    setParent("");
    setProblem(null);
    onClose();
  };
  const make = async () => {
    if (!project) return;
    setSending(true);
    const made = await createItem({
      project: project.slug,
      kind,
      title: title.trim(),
      ...(parent === "" ? {} : { parent: Number(parent) }),
      ...(area === "" ? {} : { area }),
      ...(statement.trim() === ""
        ? {}
        : { problem: { statement: statement.trim(), expectedOutcome: "" } }),
    });
    setSending(false);
    if ("problem" in made) return setProblem(made.problem);
    close();
    onMade(project, made.number);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New item</DialogTitle>
          <DialogDescription>It starts as Proposed, and takes the next number.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <Choice
                label="Kind"
                value={kind}
                options={KINDS}
                onChange={(next) => {
                  setKind(next);
                  setParent("");
                }}
              />
              {projects.length > 1 ? (
                <Choice
                  label="Project"
                  value={project?.slug ?? ""}
                  options={projects.map((entry) => ({ value: entry.slug, label: entry.name }))}
                  onChange={(slug) => {
                    setProjectSlug(slug);
                    setParent("");
                    setArea("");
                  }}
                />
              ) : (
                <Choice label="Area" value={area} options={areaOptions(areas)} onChange={setArea} />
              )}
            </div>
            <Field label="Title">
              {(id) => (
                <Input
                  id={id}
                  autoFocus
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="What it does, in a sentence"
                />
              )}
            </Field>
            {projects.length > 1 ? (
              <Choice label="Area" value={area} options={areaOptions(areas)} onChange={setArea} />
            ) : null}
            <ParentChoice
              kind={kind}
              rows={project?.items ?? []}
              value={parent}
              onChange={setParent}
            />
            <Field label={kind === "bug" ? "What happens" : "Why"}>
              {(id) => (
                <Textarea
                  id={id}
                  value={statement}
                  onChange={(event) => setStatement(event.target.value)}
                />
              )}
            </Field>
            <Problem text={problem} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={sending || title.trim() === "" || !project}
            onClick={() => void make()}
          >
            Add
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Puts the item into one of its Project's Milestones, or a new one. */
export function MilestoneDialog({
  row,
  open,
  onClose,
}: {
  readonly row: WorkRowView;
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const milestones = row.project.milestones.filter((entry) => entry.status !== "closed");
  const current = row.project.milestones.find((entry) => entry.numbers.includes(row.number));
  const [chosen, setChosen] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const value = chosen ?? current?.key ?? "none";
  const close = () => {
    setChosen(null);
    setTitle("");
    setProblem(null);
    onClose();
  };
  const save = async () => {
    setSending(true);
    const result = await setMilestone(
      row,
      value === "new"
        ? { title: title.trim() }
        : value === "none"
          ? null
          : { number: Number(value) },
    );
    setSending(false);
    if (result) return setProblem(result.problem);
    close();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>Milestone of {itemName(row)}</DialogTitle>
          <DialogDescription>An item is in one Milestone at most.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <Choice
              label="Milestone"
              value={value}
              options={[
                { value: "none", label: "None" },
                ...milestones.map((entry) => ({ value: entry.key, label: entry.title })),
                { value: "new", label: "New Milestone…" },
              ]}
              onChange={setChosen}
            />
            {value === "new" ? (
              <Field label="Its title">
                {(id) => (
                  <Input
                    id={id}
                    autoFocus
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                )}
              </Field>
            ) : null}
            <Problem text={problem} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={sending || (value === "new" && title.trim() === "")}
            onClick={() => void save()}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** A note on the item's history, which any state takes. */
export function NoteBox({ row }: { readonly row: WorkRowView }) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const save = async () => {
    setSending(true);
    const result = await addNote(row, text.trim());
    setSending(false);
    if (result) return setProblem(result.problem);
    setText("");
    setProblem(null);
  };
  return (
    <div className="mb-3 flex flex-col gap-2">
      <Textarea
        aria-label="A note"
        placeholder="Add a note"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <Problem text={problem} />
      {text.trim() === "" ? null : (
        <div>
          <Button size="sm" variant="outline" disabled={sending} onClick={() => void save()}>
            Add note
          </Button>
        </div>
      )}
    </div>
  );
}
