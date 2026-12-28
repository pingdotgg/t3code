import {
  CRYSTAL_TYPES,
  type CrystalAction,
  type CrystalChecklist,
  type CrystalDetail,
  type CrystalType,
} from "@t3tools/contracts/pipelineKnowledge";
import { CHECKLIST_SPECS, validateChecklist } from "@t3tools/shared/crystalChecklist";
import { formatReferenceUri, parseReferenceUri } from "@t3tools/shared/pipelineReferences";
import { Archive, ArrowUp, Gem, GitFork, Plus } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { pipelineKnowledge } from "~/state/pipelineKnowledge";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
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
        return result.value.id;
      }
      setFailed(true);
      return null;
    } catch {
      setFailed(true);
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
                  {seed.name}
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
            const id = await act({ action: "createSeed", name: seedName });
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
                  {item.name}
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
                      {item.name}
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
                  {summary}
                </p>
              ) : null}
            </div>
          );
        })}
      </section>
      {detail.data ? (
        <CrystalEditor
          key={`${detail.data.crystal.id}:${detail.data.crystal.updatedAt}`}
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

function CrystalEditor(
  props: KnowledgeViewProps & {
    readonly detail: typeof CrystalDetail.Type;
    readonly busy: boolean;
    readonly act: (input: typeof CrystalAction.Type) => Promise<string | null>;
    readonly refresh: () => void;
    readonly onSelect: (id: string | null) => void;
    readonly onGraph: (uri: string) => void;
  },
) {
  const { crystal, materials, related } = props.detail;
  const m = useMessages();
  const gt = useGT();
  const confirm = useAtomCommand(pipelineKnowledge.confirm);
  const [checklist, setChecklist] = useState(crystal.checklist);
  const [sourceTurn, setSourceTurn] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [failed, setFailed] = useState(false);
  const validation = validateChecklist(crystal.type, checklist);
  const typeItems = CRYSTAL_TYPES.map((value) => ({ value, label: m(typeLabels[value]) }));
  const canEdit = props.canWrite && !props.busy && !confirming;
  const isCandidate = crystal.stage === "candidate";
  const parsedSource = parseReferenceUri(sourceTurn);
  const changeField = (field: string, patch: Partial<CrystalChecklist[string]>) =>
    setChecklist((value) => ({
      ...value,
      [field]: { value: "", sources: [], ...value[field], ...patch },
    }));

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-3">
      <header className="flex items-center gap-2">
        <h2 className="mr-auto min-w-0 break-words font-semibold text-sm">{crystal.name}</h2>
        <Badge variant={isCandidate ? "secondary" : "success"}>
          {isCandidate ? <T>Candidate</T> : <T>Formal</T>}
        </Badge>
      </header>
      {isCandidate && props.canWrite ? (
        <Select
          items={typeItems}
          value={crystal.type}
          disabled={!canEdit}
          onValueChange={(type: CrystalType | null) => {
            if (type) void props.act({ action: "setType", id: crystal.id, type });
          }}
        >
          <SelectTrigger aria-label={m(msg("Checklist type"))} size="sm">
            <SelectValue placeholder={m(msg("Checklist type"))} />
          </SelectTrigger>
          <SelectPopup>
            {typeItems.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      {crystal.type ? (
        CHECKLIST_SPECS[crystal.type].map((field) => {
          const row = checklist[field];
          const label = m(fieldLabels[field]);
          const sources = row?.sources ?? [];
          return (
            <div key={field} className="space-y-1.5">
              <label className="block font-medium text-xs">
                <span className="mb-1 block">{label}</span>
                <Textarea
                  rows={2}
                  value={row?.value ?? ""}
                  readOnly={!props.canWrite}
                  onChange={(event) => changeField(field, { value: event.currentTarget.value })}
                />
              </label>
              <div className="flex flex-wrap items-center gap-1">
                {[...new Set(sources)].map((source) => {
                  const uri = parseReferenceUri(source);
                  const pill = <Badge variant="outline">{source}</Badge>;
                  return uri ? (
                    <button
                      key={source}
                      type="button"
                      className="max-w-full overflow-hidden rounded focus-visible:outline-ring"
                      onClick={() => props.onGraph(uri.uri)}
                    >
                      {pill}
                    </button>
                  ) : (
                    <span key={source} className="max-w-full overflow-hidden">
                      {pill}
                    </span>
                  );
                })}
              </div>
              {props.canWrite ? (
                <>
                  <Input
                    aria-label={gt`Sources for ${{ field: label }}`}
                    placeholder={m(msg("Source URIs, separated by commas"))}
                    defaultValue={sources.join(", ")}
                    onChange={(event) =>
                      changeField(field, {
                        sources: event.currentTarget.value
                          .split(",")
                          .map((source) => source.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                  <label className="flex items-center gap-2 text-xs text-secondary-label">
                    <Checkbox
                      checked={row?.conflict ?? false}
                      onCheckedChange={(conflict) => changeField(field, { conflict })}
                    />
                    <T>Unresolved conflict</T>
                  </label>
                </>
              ) : null}
            </div>
          );
        })
      ) : (
        <p className="text-sm text-secondary-label">
          <T>Choose a checklist type to shape this crystal.</T>
        </p>
      )}
      {isCandidate && props.canWrite ? (
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <Input
              aria-label={m(msg("Material turn URI"))}
              placeholder={m(msg("Material turn URI"))}
              value={sourceTurn}
              onChange={(event) => setSourceTurn(event.currentTarget.value)}
            />
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={!canEdit || parsedSource?.kind !== "message"}
            onClick={async () => {
              if (
                parsedSource?.kind !== "message" ||
                !parsedSource.segments[0] ||
                !parsedSource.segments[1]
              )
                return;
              const added = await props.act({
                action: "attachMaterial",
                id: crystal.id,
                ref: {
                  kind: "turn",
                  threadId: parsedSource.segments[0],
                  anchorId: parsedSource.segments[1],
                },
              });
              if (added) setSourceTurn("");
            }}
          >
            <T>Add source turn</T>
          </Button>
        </div>
      ) : null}
      {materials.length ? (
        <details className="text-xs text-secondary-label">
          <summary>{gt`Materials ${{ count: materials.length }}`}</summary>
          <ul className="space-y-1 pt-2">
            {materials.map(({ id, ref, preview }) => (
              <li key={id} className="break-words">
                {preview ??
                  (ref.kind === "turn"
                    ? ref.anchorId
                    : ref.kind === "bundle"
                      ? ref.bundleId
                      : ref.text)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {validation.conflicted.length > 0 ? (
        <p role="status" className="text-warning-foreground text-xs">
          <T>Resolve flagged conflicts before confirming.</T>
        </p>
      ) : null}
      {failed ? (
        <p role="alert" className="text-destructive-foreground text-xs">
          <T>Could not confirm this crystal.</T>
        </p>
      ) : null}
      {props.canWrite ? (
        <div className="flex flex-wrap gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={!canEdit || !crystal.type}
            onClick={() => void props.act({ action: "saveChecklist", id: crystal.id, checklist })}
          >
            <T>Save checklist</T>
          </Button>
          {isCandidate ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || !crystal.type || materials.length === 0}
                onClick={async () => {
                  const saved = await props.act({
                    action: "saveChecklist",
                    id: crystal.id,
                    checklist,
                  });
                  if (saved) await props.act({ action: "prefill", id: crystal.id });
                }}
              >
                <T>Prefill</T>
              </Button>
              <Button
                size="xs"
                disabled={!canEdit || !validation.ready}
                onClick={async () => {
                  setConfirming(true);
                  setFailed(false);
                  try {
                    const result = await confirm({
                      environmentId: props.environmentId,
                      input: { id: crystal.id, payload: { checklist } },
                    }).finally(() => setConfirming(false));
                    if (result._tag === "Success") props.refresh();
                    else setFailed(true);
                  } catch {
                    setFailed(true);
                  }
                }}
              >
                <ArrowUp aria-hidden className="size-3.5" />
                <T>Confirm Formal</T>
              </Button>
            </>
          ) : null}
        </div>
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
                <span>{item.name}</span>
                <Badge variant="secondary">{gt`${{ count: item.shared }} shared`}</Badge>
              </Button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
