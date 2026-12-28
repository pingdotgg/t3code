import {
  CRYSTAL_TYPES,
  type CrystalAction,
  type CrystalChecklist,
  type CrystalDetail,
} from "@t3tools/contracts/pipelineKnowledge";
import { Link } from "@tanstack/react-router";
import { shortLabel } from "@t3tools/client-runtime/state/pipelineKnowledge";
import { CHECKLIST_SPECS, FIELD_HINTS, validateChecklist } from "@t3tools/shared/crystalChecklist";
import {
  crystalMaterialSource,
  readableReferenceText,
  formatReferenceUri,
  parseReferenceUri,
} from "@t3tools/shared/pipelineReferences";
import {
  Archive,
  ArrowUp,
  Gem,
  GitFork,
  Plus,
  Wand,
  X,
  MessagesSquare,
  PenLine,
  NotebookPen,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { pipelineKnowledge } from "~/state/pipelineKnowledge";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Input } from "../ui/input";
import { ReferenceKindBadge } from "./ReferenceKindBadge";
import { Textarea } from "../ui/textarea";
import type { KnowledgeViewProps } from "./KnowledgePanel";

const typeLabels = {
  entity: msg("Entity or event"),
  concept: msg("Concept"),
  claim: msg("Claim"),
  process: msg("Process"),
  rule: msg("Rule"),
  project: msg("Project"),
};
const fieldLabels = {
  identity: msg("Identity"),
  time: msg("Time"),
  participants: msg("Participants"),
  source: msg("Source"),
  status: msg("Status"),
  definition: msg("Definition"),
  includes: msg("Includes"),
  excludes: msg("Excludes"),
  examples: msg("Examples"),
  statement: msg("Statement"),
  scope: msg("Scope"),
  supporting: msg("Supporting evidence"),
  opposing: msg("Opposing evidence"),
  trigger: msg("Trigger"),
  inputs: msg("Inputs"),
  steps: msg("Steps"),
  outputs: msg("Outputs"),
  failure_handling: msg("Failure handling"),
  permissions: msg("Permissions"),
  subjects: msg("Applies to"),
  conditions: msg("Conditions"),
  forbidden_allowed: msg("Forbidden and allowed"),
  exceptions: msg("Exceptions"),
  stop_conditions: msg("Stop conditions"),
  goal: msg("Goal"),
  deliverables: msg("Deliverables"),
  version: msg("Version"),
  rights_status: msg("Rights status"),
};

const slotNumbers = [1, 2, 3] as const;

export function CrystalPanel(
  props: KnowledgeViewProps & {
    readonly selectedId: string | null;
    readonly onSelect: (id: string | null) => void;
    readonly onGraph: (uri: string) => void;
  },
) {
  const m = useMessages();
  const overview = useEnvironmentQuery(
    pipelineKnowledge.overview({ environmentId: props.environmentId, input: {} }),
  );
  const detail = useEnvironmentQuery(
    props.selectedId
      ? pipelineKnowledge.crystal({
          environmentId: props.environmentId,
          input: props.selectedId,
        })
      : null,
  );
  const command = useAtomCommand(pipelineKnowledge.crystalAction);
  const [seedName, setSeedName] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const gt = useGT();

  const act = async (input: typeof CrystalAction.Type) => {
    setBusy(true);
    setFailed(false);
    try {
      const result = await command({ environmentId: props.environmentId, input }).finally(() =>
        setBusy(false),
      );
      if (result._tag === "Success") {
        overview.refresh();
        detail.refresh();
        return result.value;
      }
      setFailed(input.action !== "prefill");
      return null;
    } catch {
      setFailed(input.action !== "prefill");
      return null;
    }
  };
  const openSlots = slotNumbers.filter(
    (number) => !overview.data?.slots.some(({ slot }) => slot === number),
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto font-semibold text-sm">
          <T>Seed slots</T>
        </h2>
        {overview.data ? (
          <Badge variant="info">{gt`Contours ${{ count: overview.data.contourCount }}`}</Badge>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            overview.refresh();
            detail.refresh();
          }}
        >
          <T>Refresh</T>
        </Button>
      </div>
      <ol className="grid grid-cols-3 gap-2">
        {slotNumbers.map((number) => {
          const seed = overview.data?.slots.find(({ slot }) => slot === number);
          return (
            <li
              key={number}
              className="min-w-0 space-y-1 rounded-lg border border-border bg-card p-2"
            >
              <div className="flex items-center justify-between text-xs text-secondary-label">
                <span>{gt`Slot ${{ number }}`}</span>
                {seed && props.canWrite ? (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={busy}
                    aria-label={gt`Move ${{ name: seed.name }} to backpack`}
                    onClick={() => void act({ action: "setSlot", id: seed.id, slot: null })}
                  >
                    <Archive aria-hidden className="size-3.5" />
                  </Button>
                ) : null}
              </div>
              {seed ? (
                <button
                  type="button"
                  className="block w-full truncate rounded text-start font-medium text-sm focus-visible:outline-ring"
                  aria-pressed={props.selectedId === seed.id}
                  onClick={() => props.onSelect(seed.id)}
                >
                  {readableReferenceText(seed.name)}
                </button>
              ) : (
                <span className="block py-1 text-xs text-secondary-label">
                  <T>Empty</T>
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {props.canWrite ? (
        <form
          className="flex items-center gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            const id = (await act({ action: "createSeed", name: seedName }))?.id;
            if (id) {
              setSeedName("");
              props.onSelect(id);
            }
          }}
        >
          <div className="min-w-0 flex-1">
            <Input
              aria-label={m(msg("Seed name"))}
              placeholder={m(msg("Seed name"))}
              value={seedName}
              maxLength={120}
              onChange={(event) => setSeedName(event.currentTarget.value)}
            />
          </div>
          <Button
            size="sm"
            type="submit"
            disabled={busy || !seedName.trim() || openSlots.length === 0}
          >
            <Plus aria-hidden className="size-3.5" />
            <T>Plant seed</T>
          </Button>
        </form>
      ) : null}
      {failed || overview.error || detail.error ? (
        <p role="alert" className="text-destructive-foreground text-sm">
          <T>Could not update or read crystals.</T>
        </p>
      ) : null}
      {overview.data?.backpack.length ? (
        <section className="space-y-2">
          <h2 className="font-semibold text-sm">
            <T>Candidates</T>
          </h2>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {overview.data.backpack.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-1 p-2">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-pressed={props.selectedId === item.id}
                  onClick={() => props.onSelect(item.id)}
                >
                  {readableReferenceText(item.name)}
                </Button>
                <div className="flex items-center gap-1">
                  {item.dormant ? (
                    <Badge variant="secondary">
                      <T>Dormant</T>
                    </Badge>
                  ) : null}
                  {item.origin === "seed" && openSlots[0] && props.canWrite ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void act({ action: "setSlot", id: item.id, slot: openSlots[0] ?? null })
                      }
                    >
                      <T>Activate</T>
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="space-y-2">
        <h2 className="font-semibold text-sm">
          <T>Formal crystals</T>
        </h2>
        {overview.data?.formal.length === 0 ? (
          <p className="text-sm text-secondary-label">
            <T>No formal crystals yet.</T>
          </p>
        ) : null}
        {overview.data?.formal.map((item) => {
          const uri = formatReferenceUri("crystal", item.id);
          const summaryField = item.type ? CHECKLIST_SPECS[item.type][0] : undefined;
          const summary = summaryField ? item.checklist[summaryField]?.value : undefined;
          return (
            <div key={item.id} className="space-y-1 rounded-lg border border-border p-1.5">
              <div className="flex items-center gap-1">
                <div className="mr-auto min-w-0">
                  <Button size="sm" variant="ghost" onClick={() => props.onSelect(item.id)}>
                    <Gem aria-hidden className="size-3.5" />
                    <span className="truncate" dir="auto">
                      {readableReferenceText(item.name)}
                    </span>
                  </Button>
                </div>
                {item.type ? <Badge variant="secondary">{m(typeLabels[item.type])}</Badge> : null}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`View links for ${{ name: item.name }}`}
                  onClick={() => props.onGraph(uri)}
                >
                  <GitFork aria-hidden className="size-3.5" />
                </Button>
                <Button size="xs" variant="outline" onClick={() => props.insert(item.name, uri)}>
                  <T>Insert @</T>
                </Button>
              </div>
              {summary ? (
                <p className="line-clamp-2 px-2 pb-1 text-sm text-secondary-label" dir="auto">
                  {readableReferenceText(summary)}
                </p>
              ) : null}
            </div>
          );
        })}
      </section>
      {detail.data ? (
        <CrystalEditor
          key={`${detail.data.crystal.id}:${detail.data.crystal.stage}`}
          {...props}
          detail={detail.data}
          busy={busy}
          act={act}
          refresh={() => {
            overview.refresh();
            detail.refresh();
          }}
        />
      ) : null}
    </div>
  );
}

type Detail = typeof CrystalDetail.Type;
type Material = Detail["materials"][number];
const materialLabels = { turn: msg("Turn"), bundle: msg("Turn bundle"), note: msg("Note") };

function materialText(material: Material) {
  return readableReferenceText(
    material.ref.kind === "note" ? material.ref.text : (material.preview ?? ""),
  );
}

function SourcePill({
  source,
  materials,
  environmentId,
  onGraph,
}: {
  source: string;
  materials: Detail["materials"];
  environmentId: KnowledgeViewProps["environmentId"];
  onGraph: (uri: string) => void;
}) {
  const uri = parseReferenceUri(source);
  const material = materials.find(
    ({ id, ref }) =>
      source === crystalMaterialSource(id, ref) ||
      (ref.kind === "turn" &&
        (source === `turn:${ref.anchorId}` ||
          (uri?.kind === "message" &&
            ref.threadId === uri.segments[0] &&
            ref.anchorId === uri.segments[1]))),
  );
  const pill =
    "inline-flex max-w-full items-center gap-1 rounded-full bg-muted/65 px-2 py-0.5 text-xs text-secondary-label";
  const thread =
    material?.ref.kind === "turn"
      ? material.ref.threadId
      : uri?.kind === "message" || uri?.kind === "thread"
        ? uri.segments[0]
        : null;
  if (thread) {
    const preview = material && materialText(material);
    return (
      <Link
        to="/$environmentId/$threadId"
        params={{ environmentId, threadId: thread }}
        className={pill + " hover:bg-accent hover:text-foreground"}
      >
        <MessagesSquare aria-hidden className="size-3 shrink-0" />
        <span className="truncate" dir="auto">
          {preview ? shortLabel(preview, 24) : <T>Turn</T>}
        </span>
      </Link>
    );
  }
  if (uri)
    return (
      <button
        type="button"
        onClick={() => onGraph(uri.uri)}
        className="rounded-sm hover:ring-1 hover:ring-border"
      >
        <ReferenceKindBadge kind={uri.kind} />
      </button>
    );
  return (
    <span className={pill}>
      {source === "user:manual" ? (
        <>
          <PenLine aria-hidden className="size-3" />
          <T>Manually edited</T>
        </>
      ) : source.startsWith("note:") ? (
        <>
          <NotebookPen aria-hidden className="size-3" />
          <T>Note</T>
        </>
      ) : (
        <>
          <MessagesSquare aria-hidden className="size-3" />
          <T>Turn</T>
        </>
      )}
    </span>
  );
}

function CrystalEditor(
  props: KnowledgeViewProps & {
    readonly detail: Detail;
    readonly busy: boolean;
    readonly act: (
      input: typeof CrystalAction.Type,
    ) => Promise<{ id: string; filled?: readonly string[] } | null>;
    readonly refresh: () => void;
    readonly onSelect: (id: string | null) => void;
    readonly onGraph: (uri: string) => void;
  },
) {
  const { crystal, materials, related } = props.detail;
  const { id, type } = crystal;
  const m = useMessages();
  const gt = useGT();
  const confirm = useAtomCommand(pipelineKnowledge.confirm);
  const [edits, setEdits] = useState<CrystalChecklist>({});
  const checklist = { ...crystal.checklist, ...edits };
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [failed, setFailed] = useState(false);
  const [prefilling, setPrefilling] = useState(false);
  const [notice, setNotice] = useState<"empty" | "error" | null>(null);
  const validation = validateChecklist(type, checklist);
  const candidate = crystal.stage === "candidate";
  const editable = props.canWrite && (candidate || editing);
  const busy = props.busy || confirming || prefilling;
  const changeField = (field: string, next: CrystalChecklist[string]) => {
    setNotice(null);
    setEdits({ ...edits, [field]: next });
  };
  async function save() {
    const result = await props.act({ action: "saveChecklist", id, checklist });
    if (result) {
      setEdits({});
      setEditing(false);
    }
    return result;
  }
  async function prefill() {
    setNotice(null);
    setPrefilling(true);
    const saved = !Object.keys(edits).length || (await save());
    const result = saved && (await props.act({ action: "prefill", id }));
    setPrefilling(false);
    if (!result) setNotice("error");
    else if (result.filled?.length === 0) setNotice("empty");
  }
  async function formalize() {
    setConfirming(true);
    setFailed(false);
    const result = await confirm({
      environmentId: props.environmentId,
      input: { id, payload: { checklist } },
    }).catch(() => null);
    setConfirming(false);
    if (result?._tag === "Success") props.refresh();
    else setFailed(true);
  }

  return (
    <section className="min-w-0 space-y-4 rounded-xl border border-border bg-card p-3 shadow-xs">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <Gem aria-hidden className="size-4 shrink-0 text-primary" />
          <h2 className="mr-auto min-w-0 break-words text-sm font-semibold">
            {readableReferenceText(crystal.name)}
          </h2>
          <Badge variant={candidate ? "secondary" : "success"}>
            {candidate ? (
              crystal.origin === "seed" ? (
                <T>Seed · Candidate</T>
              ) : (
                <T>Nucleus · Candidate</T>
              )
            ) : (
              <T>Formal</T>
            )}
          </Badge>
          {!candidate && props.canWrite ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setEdits({});
                setEditing(!editing);
              }}
            >
              {editing ? <T>Cancel</T> : <T>Edit</T>}
            </Button>
          ) : null}
        </div>
        <p className="mt-1 text-xs text-secondary-label">
          {materials.length === 1 ? (
            <T>1 material</T>
          ) : (
            gt`${{ count: materials.length }} materials`
          )}
        </p>
      </header>

      <div className="space-y-2">
        <h3 className="text-xs font-medium text-secondary-label">{gt`Materials (${{ count: materials.length }})`}</h3>
        <ul className="max-h-36 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70 bg-background/60">
          {!materials.length ? (
            <li className="p-2.5 text-xs text-secondary-label">
              <T>No materials yet.</T>
            </li>
          ) : null}
          {materials.map((material) => {
            const { ref } = material;
            const body = (
              <>
                <Badge variant="secondary">{m(materialLabels[ref.kind])}</Badge>
                <span
                  className="line-clamp-2 min-w-0 text-xs leading-relaxed wrap-anywhere"
                  dir="auto"
                >
                  {materialText(material) || <T>Preview unavailable</T>}
                </span>
              </>
            );
            const row = "flex min-w-0 flex-1 items-start gap-2 rounded-md p-1";
            return (
              <li key={material.id} className="flex items-start gap-1 p-1">
                {ref.kind === "turn" ? (
                  <Link
                    className={row + " hover:bg-accent"}
                    to="/$environmentId/$threadId"
                    params={{ environmentId: props.environmentId, threadId: ref.threadId }}
                  >
                    {body}
                  </Link>
                ) : (
                  <div className={row}>{body}</div>
                )}
                {candidate && editable ? (
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    disabled={busy}
                    aria-label={gt`Remove material`}
                    onClick={() =>
                      void props.act({ action: "removeMaterial", id, materialId: material.id })
                    }
                  >
                    <X aria-hidden className="size-3.5" />
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
        {candidate && editable ? (
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant="ghost"
              disabled={busy || !props.threadId}
              onClick={() => {
                if (props.threadId)
                  void props.act({ action: "attachLatestTurn", id, threadId: props.threadId });
              }}
            >
              <Plus aria-hidden className="size-3" />
              <T>Attach current thread</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              aria-expanded={note !== null}
              onClick={() => setNote(note === null ? "" : null)}
            >
              <Plus aria-hidden className="size-3" />
              <T>Add note</T>
            </Button>
          </div>
        ) : null}
        {candidate && editable && note !== null ? (
          <div className="space-y-1.5">
            <Textarea
              rows={2}
              aria-label={gt`Note`}
              value={note}
              disabled={busy}
              maxLength={50000}
              onChange={(e) => setNote(e.currentTarget.value)}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !note.trim()}
              onClick={async () => {
                if (
                  await props.act({
                    action: "attachMaterial",
                    id,
                    ref: { kind: "note", text: note.trim() },
                  })
                )
                  setNote(null);
              }}
            >
              <T>Save note</T>
            </Button>
          </div>
        ) : null}
      </div>
      {candidate && editable ? (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt`Checklist type`}>
          {CRYSTAL_TYPES.map((item) => (
            <button
              type="button"
              key={item}
              className="rounded-full border border-border px-2.5 py-1 text-xs text-secondary-label hover:bg-accent aria-pressed:border-primary/45 aria-pressed:bg-primary/10 aria-pressed:text-foreground disabled:opacity-60"
              aria-pressed={item === type}
              disabled={busy}
              onClick={async () => {
                if (item !== type && (await props.act({ action: "setType", id, type: item }))) {
                  setNotice(null);
                  setEdits({});
                }
              }}
            >
              {m(typeLabels[item])}
            </button>
          ))}
        </div>
      ) : type ? (
        <Badge variant="outline">{m(typeLabels[type])}</Badge>
      ) : null}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">
            {candidate ? <T>Checklist</T> : <T>Knowledge card</T>}
          </h3>
          {candidate && editable ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !type || !materials.length}
              onClick={() => void prefill()}
            >
              {prefilling ? <Spinner size="xs" /> : <Wand aria-hidden className="size-3.5" />}
              <T>AI prefill</T>
            </Button>
          ) : null}
        </div>
        {notice === "error" ? (
          <p
            role="alert"
            className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive-foreground"
          >
            <T>AI prefill failed. Check the materials and text generation model, then try again.</T>
          </p>
        ) : notice === "empty" ? (
          <p role="status" className="rounded-lg bg-muted p-2 text-xs text-secondary-label">
            <T>No empty fields could be filled from these materials.</T>
          </p>
        ) : null}
        {!type ? (
          <p className="text-sm text-secondary-label">
            <T>Choose a checklist type to shape this crystal.</T>
          </p>
        ) : (
          CHECKLIST_SPECS[type].map((field) => {
            const row = checklist[field];
            const label = m(fieldLabels[field]);
            const sources = row?.sources ?? [];
            const value = row?.value ?? "";
            return (
              <div
                key={field}
                className={
                  editable
                    ? "space-y-1.5 rounded-lg border border-border/70 bg-background/60 p-2.5"
                    : "space-y-1.5 border-t border-border/60 py-2"
                }
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <h4 className="font-medium text-xs">{label}</h4>
                  {row?.conflict ? (
                    <Badge variant="warning">
                      <T>Unresolved conflict</T>
                    </Badge>
                  ) : validation.missing.includes(field) ? (
                    <span className="text-xs text-secondary-label">
                      <T>Missing</T>
                    </span>
                  ) : null}
                  {editable && row && value.trim() ? (
                    <div className="ms-auto">
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        disabled={busy}
                        onClick={() => changeField(field, { ...row, conflict: !row.conflict })}
                      >
                        {row.conflict ? <T>Clear conflict</T> : <T>Mark conflict</T>}
                      </Button>
                    </div>
                  ) : null}
                </div>
                {editable ? (
                  <Textarea
                    rows={2}
                    aria-label={label}
                    disabled={busy}
                    placeholder={FIELD_HINTS[field]}
                    maxLength={50000}
                    value={readableReferenceText(value)}
                    onChange={(event) => {
                      const text = event.currentTarget.value;
                      changeField(field, {
                        value: text,
                        sources: !text.trim() ? [] : sources.length ? sources : ["user:manual"],
                        conflict: !!text.trim() && !!row?.conflict,
                      });
                    }}
                  />
                ) : (
                  <p
                    className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere"
                    dir="auto"
                  >
                    {readableReferenceText(value)}
                  </p>
                )}
                {sources.length ? (
                  <div className="flex flex-wrap gap-1">
                    {[...new Set(sources)].map((source) => (
                      <SourcePill
                        key={source}
                        source={source}
                        materials={materials}
                        environmentId={props.environmentId}
                        onGraph={props.onGraph}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      {validation.conflicted.length ? (
        <p role="status" className="text-warning-foreground text-xs">
          <T>Resolve flagged conflicts before confirming.</T>
        </p>
      ) : null}
      {failed ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          <T>Could not confirm this crystal.</T>
        </p>
      ) : null}
      {related.length ? (
        <div className="space-y-1.5">
          <h3 className="font-medium text-xs">
            <T>Related crystals</T>
          </h3>
          <div className="flex flex-wrap gap-1">
            {related.map((item) => (
              <Button
                key={item.id}
                size="xs"
                variant="outline"
                onClick={() => props.onSelect(item.id)}
              >
                <span>{readableReferenceText(item.name)}</span>
                <Badge variant="secondary">{gt`${{ count: item.shared }} shared`}</Badge>
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      {editable ? (
        <footer className="flex flex-wrap justify-end gap-2 border-t border-border/70 pt-3">
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !type || (!candidate && !validation.ready)}
            onClick={() => void save()}
          >
            <T>Save checklist</T>
          </Button>
          {candidate ? (
            <Button size="sm" disabled={busy || !validation.ready} onClick={() => void formalize()}>
              <ArrowUp aria-hidden className="size-3.5" />
              <T>Confirm Formal</T>
            </Button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}
