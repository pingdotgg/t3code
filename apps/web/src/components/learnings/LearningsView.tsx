import { useAtom, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  LearningKind,
  LearningListResult,
  LearningStatus,
  ProjectId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { MoonStarIcon, SearchIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useProjects } from "../../state/entities";
import { learningEnvironment } from "../../state/learnings";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { PageEmptyState } from "../PageEmptyState";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { DreamingSummary, type DreamingState } from "./DreamingSummary";
import { LEARNING_KIND_LABELS, LEARNING_STATUS_LABELS } from "./learningLabels";
import { LearningRow } from "./LearningRow";

const PAGE_SIZE = 50;

interface LearningFilters {
  readonly text: string;
  readonly kind: LearningKind | null;
  readonly projectId: ProjectId | null;
  readonly status: LearningStatus | null;
  readonly page: number;
}

/** Kept for the session, so coming back from a source thread finds the same list. */
const learningFiltersAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<LearningFilters>({
    text: "",
    kind: null,
    projectId: null,
    status: null,
    page: 0,
  }).pipe(Atom.keepAlive),
);

function FilterSelect<Value extends string>({
  label,
  all,
  options,
  value,
  onChange,
}: {
  readonly label: string;
  /** What the choice that filters nothing says. */
  readonly all: string;
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly value: Value | null;
  readonly onChange: (value: Value | null) => void;
}) {
  return (
    <Select
      value={value ?? ""}
      onValueChange={(next) => onChange(next === "" || next === null ? null : (next as Value))}
    >
      <SelectTrigger className="w-auto max-w-56" aria-label={label}>
        <SelectValue>
          {options.find((option) => option.value === value)?.label ?? value ?? all}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value="">{all}</SelectItem>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function LearningsView({
  environmentId,
  dreaming,
}: {
  readonly environmentId: EnvironmentId;
  readonly dreaming: DreamingState;
}) {
  const gt = useGT();
  const m = useMessages();
  const listRef = useRef<HTMLUListElement>(null);
  const canChange = useAtomValue(learningEnvironment.update.permissionAtom(environmentId));
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [filters, setFilters] = useAtom(learningFiltersAtom(environmentId));
  const { text, kind, projectId, status } = filters;
  const filter = (next: Partial<LearningFilters>) => setFilters({ ...filters, page: 0, ...next });
  const query = useDebouncedValue(text.trim(), 200);
  // Each filter reads anew; the last answer stays up meanwhile, so typing does not blank the list.
  const [latest, setLatest] = useState<LearningListResult | null>(null);
  const lastPage = latest === null ? null : Math.max(0, Math.ceil(latest.total / PAGE_SIZE) - 1);
  // The last page is gone once its learnings are deleted or leave the filter.
  const page = lastPage === null ? filters.page : Math.min(filters.page, lastPage);
  const list = useEnvironmentQuery(
    learningEnvironment.list({
      environmentId,
      input: {
        offset: page * PAGE_SIZE,
        limit: PAGE_SIZE,
        ...(query === "" ? {} : { query }),
        ...(kind === null ? {} : { kind }),
        ...(projectId === null ? {} : { projectId }),
        ...(status === null ? {} : { status }),
      },
    }),
  );
  if (list.data !== null && list.data !== latest) setLatest(list.data);
  const result = list.data ?? latest;
  const filtered = query !== "" || kind !== null || projectId !== null || status !== null;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
      <WorkspacePageContainer>
        <DreamingSummary environmentId={environmentId} state={dreaming} />
        <div className="flex flex-wrap items-center gap-2" role="search">
          <InputGroup className="min-w-56 flex-1">
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              maxLength={1_000}
              aria-label={gt`Search learnings`}
              placeholder={gt`Search learnings`}
              value={text}
              onChange={(event) => filter({ text: event.currentTarget.value })}
            />
          </InputGroup>
          <FilterSelect
            label={gt({ context: "kind of learning" })`Kind`}
            all={gt({ context: "every kind of learning" })`All kinds`}
            options={Object.entries(LEARNING_KIND_LABELS).map(([value, label]) => ({
              value: value as LearningKind,
              label: m(label),
            }))}
            value={kind}
            onChange={(kind) => filter({ kind })}
          />
          <FilterSelect
            label={gt({ context: "the project a learning came from" })`Project`}
            all={gt`All projects`}
            options={projects.map((project) => ({ value: project.id, label: project.title }))}
            value={projectId}
            onChange={(projectId) => filter({ projectId })}
          />
          <FilterSelect
            label={gt({ context: "learning status" })`Status`}
            all={gt({ context: "every learning status" })`Any status`}
            options={Object.entries(LEARNING_STATUS_LABELS).map(([value, label]) => ({
              value: value as LearningStatus,
              label: m(label),
            }))}
            value={status}
            onChange={(status) => filter({ status })}
          />
        </div>
        {list.error !== null ? (
          <Alert variant="error">
            <AlertTitle>
              <T>Could not load learnings</T>
            </AlertTitle>
            <AlertDescription>{list.error}</AlertDescription>
            <AlertAction>
              <Button size="sm" variant="outline" onClick={list.refresh}>
                <T>Try again</T>
              </Button>
            </AlertAction>
          </Alert>
        ) : result === null ? (
          <p className="text-sm text-muted-foreground" role="status">
            <T>Loading learnings…</T>
          </p>
        ) : (
          <>
            <p className="sr-only" role="status">
              {gt`Learnings found: ${{ count: result.total }}`}
            </p>
            {result.total === 0 ? (
              <PageEmptyState
                className="py-12"
                icon={filtered ? <SearchIcon /> : <MoonStarIcon />}
                title={filtered ? gt`No matching learnings` : gt`Nothing learned yet`}
                description={
                  filtered
                    ? gt`Try other words or filters.`
                    : gt`Corrections, pitfalls, project facts and preferences from your threads show here after a run.`
                }
              />
            ) : (
              <ul
                ref={listRef}
                tabIndex={-1}
                aria-label={gt({ context: "what agents learned from past threads" })`Learnings`}
                aria-busy={list.data === null}
                className="divide-y divide-border/60 rounded-xl border border-border/70 outline-none"
              >
                {result.learnings.map((learning) => (
                  <LearningRow
                    key={learning.id}
                    environmentId={environmentId}
                    learning={learning}
                    project={projects.find((project) => project.id === learning.projectId)?.title}
                    canChange={canChange}
                    onDeleted={() => {
                      // Its buttons are gone, and with them the keyboard's place on the page.
                      listRef.current?.focus();
                    }}
                  />
                ))}
              </ul>
            )}
            {lastPage !== null && lastPage > 0 ? (
              <nav
                aria-label={gt`Pages of learnings`}
                className="flex items-center justify-end gap-2 text-xs text-muted-foreground"
              >
                <span>{gt`Page ${{ page: page + 1 }} of ${{ pages: lastPage + 1 }}`}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={page === 0}
                  onClick={() => filter({ page: page - 1 })}
                >
                  <T context="page of a list">Previous</T>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={page >= lastPage}
                  onClick={() => filter({ page: page + 1 })}
                >
                  <T context="page of a list">Next</T>
                </Button>
              </nav>
            ) : null}
          </>
        )}
      </WorkspacePageContainer>
    </div>
  );
}
