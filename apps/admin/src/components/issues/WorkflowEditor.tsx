import type {
  CabriCodeAdminWorkflowState,
  CabriCodeAdminWorkflowStatesInput,
  CabriCodeWorkflowStateKind,
} from "@t3tools/contracts/cabricodeAdmin";
import { useMutation } from "@tanstack/react-query";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { callAdmin } from "../../lib/adminApi";
import type { ScopeParams } from "../../lib/queries";
import { ErrorNotice } from "../QueryState";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/field";
import { Select, type SelectOption } from "../ui/select";
import { Cell, Table } from "../ui/table";
import { toast } from "../ui/toast";

const COLUMNS = ["State", "Kind", "Issues", ""];
const MAX_STATES = 50;
const KINDS: ReadonlyArray<SelectOption<CabriCodeWorkflowStateKind>> = [
  { value: "backlog", label: "Backlog" },
  { value: "unstarted", label: "Unstarted" },
  { value: "started", label: "Started" },
  { value: "completed", label: "Completed" },
  { value: "canceled", label: "Canceled" },
];

interface DraftState {
  readonly id: number;
  readonly name: string;
  readonly kind: CabriCodeWorkflowStateKind;
  /** Absent for a state that is not saved yet. */
  readonly savedName?: string;
}

interface WorkflowDraft {
  /** The saved names this draft began from. The API refuses it once they have changed. */
  readonly expected: ReadonlyArray<string>;
  readonly states: ReadonlyArray<DraftState>;
}

export const draftOf = (saved: ReadonlyArray<CabriCodeAdminWorkflowState>): WorkflowDraft => ({
  expected: saved.map(({ name }) => name),
  states: saved.map(({ name, kind }, id) => ({ id, name, kind, savedName: name })),
});

export const moveState = (
  states: ReadonlyArray<DraftState>,
  from: number,
  to: number,
): ReadonlyArray<DraftState> => {
  const moved = [...states];
  moved.splice(to, 0, ...moved.splice(from, 1));
  return moved;
};

export const workflowInput = ({
  expected,
  states,
}: WorkflowDraft): CabriCodeAdminWorkflowStatesInput => ({
  expected,
  states: states.map(({ name, kind, savedName }) => ({
    name: name.trim(),
    kind,
    ...(savedName !== undefined && savedName !== name.trim() && { previousName: savedName }),
  })),
});

export const saveWorkflow = (params: ScopeParams, payload: CabriCodeAdminWorkflowStatesInput) =>
  callAdmin((client) => client.issueConfig.setStates({ params, payload }));

const isUnchanged = (
  saved: ReadonlyArray<CabriCodeAdminWorkflowState>,
  expected: readonly string[],
) => saved.length === expected.length && saved.every(({ name }, index) => name === expected[index]);

export function WorkflowEditor({
  params,
  states: saved,
  readOnly,
}: {
  readonly params: ScopeParams;
  readonly states: ReadonlyArray<CabriCodeAdminWorkflowState>;
  readonly readOnly: boolean;
}) {
  /** Null until something is edited, so an untouched list follows the server. */
  const [edited, setEdited] = useState<WorkflowDraft | null>(null);
  const save = useMutation({
    mutationFn: (input: CabriCodeAdminWorkflowStatesInput) => saveWorkflow(params, input),
    onSuccess: () => toast.success("Workflow saved"),
  });
  const draft = edited ?? draftOf(saved);
  const locked = readOnly || save.isPending;
  const outdated = !save.isPending && !isUnchanged(saved, draft.expected);
  const names = draft.states.map(({ name }) => name.trim());
  const hasDuplicate = new Set(names).size < names.length;

  const setStates = (states: ReadonlyArray<DraftState>) => setEdited({ ...draft, states });
  const edit = (id: number, change: Partial<Pick<DraftState, "name" | "kind">>) =>
    setStates(draft.states.map((state) => (state.id === id ? { ...state, ...change } : state)));
  const discard = () => {
    setEdited(null);
    save.reset();
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(workflowInput(draft), { onSuccess: () => setEdited(null) });
      }}
    >
      <p className="text-xs text-muted-foreground">
        An issue in a completed or canceled state is closed. Renaming a state keeps its issues in
        it. Nothing changes until you save.
      </p>
      <Table label="Workflow states" columns={COLUMNS}>
        {draft.states.map((state, index) => {
          const label = state.name.trim() || "the new state";
          // Counted now rather than when the draft began: issues keep moving meanwhile.
          const issueCount = saved.find(({ name }) => name === state.savedName)?.issueCount ?? 0;
          return (
            <tr key={state.id}>
              <Cell className="min-w-40">
                <Input
                  aria-label={`Name of state ${index + 1}`}
                  value={state.name}
                  onChange={(event) => edit(state.id, { name: event.target.value })}
                  disabled={locked}
                  required
                  maxLength={64}
                  pattern=".*\S.*"
                  autoComplete="off"
                />
              </Cell>
              <Cell>
                <Select
                  label={`Kind of ${label}`}
                  hideLabel
                  className="w-32"
                  options={KINDS}
                  value={state.kind}
                  onChange={(kind) => edit(state.id, { kind })}
                  disabled={locked}
                />
              </Cell>
              <Cell>
                <Badge>{issueCount}</Badge>
              </Cell>
              <Cell>
                <div className="flex items-center justify-end gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Move ${label} up`}
                    disabled={locked || index === 0}
                    onClick={() => setStates(moveState(draft.states, index, index - 1))}
                  >
                    <ArrowUpIcon aria-hidden />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Move ${label} down`}
                    disabled={locked || index === draft.states.length - 1}
                    onClick={() => setStates(moveState(draft.states, index, index + 1))}
                  >
                    <ArrowDownIcon aria-hidden />
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    aria-label={`Delete ${label}`}
                    disabled={locked || issueCount > 0 || draft.states.length === 1}
                    onClick={() => setStates(draft.states.filter(({ id }) => id !== state.id))}
                  >
                    Delete
                  </Button>
                </div>
              </Cell>
            </tr>
          );
        })}
      </Table>
      {!readOnly && (
        <>
          <p className="text-xs text-muted-foreground">
            A state that still has issues cannot be deleted. Move them to another state first.
          </p>
          {hasDuplicate && (
            <p role="alert" className="text-destructive-foreground">
              Two states have the same name.
            </p>
          )}
          {outdated ? (
            <Alert role="alert" tone="warning">
              Someone else changed this workflow while you were editing. Discard your changes to
              start from theirs.
            </Alert>
          ) : (
            save.isError && <ErrorNotice error={save.error} />
          )}
          <div className="flex flex-wrap justify-between gap-2">
            <Button
              disabled={locked || draft.states.length >= MAX_STATES}
              onClick={() =>
                setStates([
                  ...draft.states,
                  {
                    id: Math.max(-1, ...draft.states.map(({ id }) => id)) + 1,
                    name: "",
                    kind: "unstarted",
                  },
                ])
              }
            >
              <PlusIcon aria-hidden />
              Add state
            </Button>
            <div className="flex gap-2">
              <Button disabled={locked || edited === null} onClick={discard}>
                Discard changes
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={locked || edited === null || hasDuplicate || outdated}
              >
                Save workflow
              </Button>
            </div>
          </div>
        </>
      )}
    </form>
  );
}
