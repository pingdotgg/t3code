import type { EnvironmentSpeechModel } from "@t3tools/contracts/speech";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { ChevronDownIcon, SearchIcon } from "lucide-react";
import { T, useGT, useLocale } from "gt-react";
import { type ReactNode, useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ModelDetails, useSpeechModelSizeFormatter } from "./SpeechModelComparison";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import type { SpeechModelFigures, SpeechModelSort } from "./speechModelBrowser";

/** The chosen model's figures stand over the table's own columns, so one set of headings names both. */
const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)_5.5rem_4rem_5rem] @xl/speech-models:grid-cols-[minmax(0,1fr)_7rem_5.75rem_6.5rem]";
const FIGURES = ["accuracy", "speed", "size"] as const satisfies readonly SpeechModelSort[];
/** Rows in view before the rest is asked for. */
const FOLDED_ROWS = 8;

function useFigureParts() {
  const locale = useFormattingLocale();
  const formatSize = useSpeechModelSizeFormatter();
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const times = (value: number) =>
    value.toLocaleString(locale, {
      minimumFractionDigits: value < 10 ? 1 : 0,
      maximumFractionDigits: value < 10 ? 1 : 0,
    });
  return (
    model: EnvironmentSpeechModel,
    figures: SpeechModelFigures,
    kind: SpeechModelSort,
  ): readonly [number: string, unit: string] => {
    if (kind === "size") {
      const size = formatSize(model.size);
      const unit = size.lastIndexOf(" ");
      return [size.slice(0, unit), size.slice(unit)];
    }
    const value = figures[kind];
    if (value === null) return ["–", ""];
    if (kind === "speed") return [times(value), "×"];
    const parts = percent.formatToParts(value);
    const text = (wanted: boolean) =>
      parts
        .filter((part) => (part.type === "percentSign" || part.type === "literal") === wanted)
        .map((part) => part.value)
        .join("");
    return [text(false), text(true)];
  };
}

function useFigureLabels(): Record<SpeechModelSort, string> {
  const gt = useGT();
  return {
    accuracy: gt({
      context: "column: share of words a speech model transcribes correctly",
    })`Words right`,
    speed: gt({ context: "column: how fast a speech model runs" })`Speed`,
    size: gt({ context: "column: download size" })`Size`,
  };
}

/** Picks a model by what the person is after. */
export function ModelGoals<Goal extends string>(props: {
  goals: readonly { readonly id: Goal; readonly label: string }[];
  value: Goal | undefined;
  onChange: (goal: Goal) => void;
}) {
  const gt = useGT();
  return (
    <ToggleGroup
      aria-label={gt`Suggested models`}
      size="toolbar"
      className="w-full"
      value={props.value === undefined ? [] : [props.value]}
      onValueChange={([next]) => {
        if (next !== undefined) props.onChange(next as Goal);
      }}
    >
      {props.goals.map((goal) => (
        <Toggle
          key={goal.id}
          value={goal.id}
          className="min-w-0 flex-auto @xl/speech-models:flex-1"
        >
          <span className="truncate">{goal.label}</span>
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

/** The model being looked at, and everything there is to do with it. */
export function ChosenModel(props: {
  model: EnvironmentSpeechModel;
  figures: SpeechModelFigures;
  actions: ReactNode;
  children?: ReactNode;
}) {
  const gt = useGT();
  const locale = useLocale();
  const labels = useFigureLabels();
  const parts = useFigureParts();
  const { model } = props;
  const [only] = model.languages;
  // Half the catalog has no description of its own, only its name again.
  const description =
    model.description && model.description !== `${model.name} speech-to-text.`
      ? model.description
      : model.languages.length === 1 && only
        ? gt`${{ language: speechLanguageLabel(only, locale) }} only`
        : gt`Understands ${{ count: model.languages.length }} languages`;
  return (
    <div className="pt-6 pb-5">
      <div className={cn(COLUMNS, "items-baseline")}>
        <h3 className="flex min-w-0 pe-3 text-lg leading-snug font-semibold tracking-tight @xl/speech-models:text-xl">
          <SharedTooltipTrigger
            render={
              <span
                tabIndex={0}
                className="truncate rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              />
            }
            label={
              <ModelDetails
                name={model.name}
                languages={model.languages}
                linkedFrom={model.linkedFrom}
                streaming={model.supportsStreaming}
                translation={model.supportsTranslation}
              />
            }
            align="start"
          >
            {model.name}
          </SharedTooltipTrigger>
        </h3>
        {FIGURES.map((kind) => {
          const [number, unit] = parts(model, props.figures, kind);
          return (
            <p
              key={kind}
              className="text-end text-lg leading-snug font-semibold tracking-tight whitespace-nowrap tabular-nums @xl/speech-models:text-2xl"
            >
              <span className="sr-only">{labels[kind]} </span>
              {number}
              <span className="text-xs font-medium tracking-normal text-muted-foreground @xl/speech-models:text-sm">
                {unit}
              </span>
            </p>
          );
        })}
      </div>
      <p className="mt-0.5 text-sm text-pretty text-muted-foreground">{description}</p>
      <div className="mt-3.5 flex min-h-8 flex-wrap items-center gap-1.5">{props.actions}</div>
      {props.children}
    </div>
  );
}

/** Search and order, in the table's own heading row. */
export function ModelTableHead(props: {
  count: number;
  search: string;
  onSearch: (search: string) => void;
  sort: SpeechModelSort;
  onSort: (sort: SpeechModelSort) => void;
  /** The hardware the speeds were measured on. */
  hardware: string;
}) {
  const gt = useGT();
  const labels = useFigureLabels();
  const { search, onSearch, sort } = props;
  const hints: Record<SpeechModelSort, string> = {
    accuracy: gt`Share of words it got right in a standard test`,
    speed: gt`Times faster than speech on a reference ${{ hardware: props.hardware }}. Yours may differ.`,
    size: gt`Space it takes on disk`,
  };
  return (
    <div
      className={cn(
        COLUMNS,
        "h-9 items-center border-b border-border text-xs text-muted-foreground",
      )}
    >
      <label className="flex h-full min-w-0 items-center gap-2 pe-3">
        <SearchIcon aria-hidden className="size-3.5 shrink-0" />
        {/* Native search inputs clear on Escape even during IME composition. */}
        <input
          type="text"
          role="searchbox"
          aria-label={gt`Search transcription models`}
          placeholder={gt`Search ${{ count: props.count }} models`}
          value={search}
          className="h-6 min-w-0 flex-1 rounded-sm bg-transparent text-foreground outline-none placeholder:text-muted-foreground pointer-coarse:text-base"
          onChange={(event) => onSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const composing = event.nativeEvent.isComposing || event.keyCode === 229;
            if (!composing && !search && !event.repeat) return;
            event.stopPropagation();
            if (composing) return;
            event.preventDefault();
            onSearch("");
          }}
        />
      </label>
      {FIGURES.map((kind) => (
        <SharedTooltipTrigger
          key={kind}
          render={
            <button
              type="button"
              aria-label={gt`Sort by ${{ column: labels[kind] }}`}
              aria-pressed={sort === kind}
              onClick={() => props.onSort(kind)}
              className="h-6 cursor-pointer justify-self-end truncate rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:text-foreground"
            />
          }
          label={hints[kind]}
          align="end"
        >
          {labels[kind]}
        </SharedTooltipTrigger>
      ))}
    </div>
  );
}

export interface ModelTableRow {
  readonly model: EnvironmentSpeechModel;
  readonly figures: SpeechModelFigures;
  /** Why it stands out, such as Recommended. These rows stay in view while the rest is folded. */
  readonly notes: readonly string[];
}

/** Every model, best first in the chosen column. A row opens its model above. */
export function ModelTable(props: {
  rows: readonly ModelTableRow[];
  sort: SpeechModelSort;
  chosenId: string;
  /** Shows every row, as while searching. */
  unfolded: boolean;
  onChoose: (id: string) => void;
}) {
  const gt = useGT();
  const labels = useFigureLabels();
  const parts = useFigureParts();
  const [expanded, setExpanded] = useState(false);
  const { rows, sort } = props;
  const noted = rows.filter((row) => row.notes.length > 0);
  const others = rows.filter((row) => row.notes.length === 0);
  const folded = new Set([...noted, ...others.slice(0, Math.max(0, FOLDED_ROWS - noted.length))]);
  const hidden = rows.length - folded.size;
  const shown = expanded || props.unfolded ? rows : rows.filter((row) => folded.has(row));
  return (
    <div className="pt-1">
      {rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          <T>No models match.</T>
        </p>
      ) : (
        <table className="block text-sm tabular-nums">
          <thead className="sr-only">
            <tr>
              <th>
                <T>Model</T>
              </th>
              {FIGURES.map((kind) => (
                <th key={kind}>{labels[kind]}</th>
              ))}
            </tr>
          </thead>
          <tbody className="block">
            {shown.map(({ model, figures, notes }) => {
              const loading = model.state === "downloading" || model.state === "verifying";
              return (
                <tr
                  key={model.id}
                  data-chosen={model.id === props.chosenId ? "" : undefined}
                  className={cn(
                    COLUMNS,
                    "group/row relative isolate h-10 items-center text-end whitespace-nowrap text-muted-foreground before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-md before:transition-colors hover:before:bg-muted/50 has-focus-visible:before:ring-2 has-focus-visible:before:ring-ring has-focus-visible:before:ring-inset data-chosen:before:bg-muted",
                  )}
                >
                  <td className="flex min-w-0 pe-3 text-start">
                    <button
                      type="button"
                      aria-pressed={model.id === props.chosenId}
                      onClick={() => props.onChoose(model.id)}
                      className="flex min-w-0 cursor-pointer items-baseline gap-2 text-start outline-none after:absolute after:-inset-x-2 after:inset-y-0"
                    >
                      <span className="truncate font-medium text-foreground">{model.name}</span>
                      {notes.map((note) => (
                        <span key={note} className="hidden shrink-0 @md/speech-models:inline">
                          {note}
                        </span>
                      ))}
                    </button>
                  </td>
                  {FIGURES.map((kind) => (
                    <td key={kind} className={cn(kind === sort && "text-foreground")}>
                      {kind === "size" && loading
                        ? gt`${{ percent: speechModelDownloadPercent(model.downloaded ?? 0, model.size) }}%`
                        : parts(model, figures, kind).join("")}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {hidden > 0 && !props.unfolded ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="relative isolate flex h-10 w-full cursor-pointer items-center gap-2 text-sm text-muted-foreground outline-none before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-md before:transition-colors hover:before:bg-muted/50 focus-visible:before:ring-2 focus-visible:before:ring-ring focus-visible:before:ring-inset"
        >
          <ChevronDownIcon aria-hidden className={cn("size-4", expanded && "rotate-180")} />
          {expanded ? gt`Show less` : gt`Show ${{ count: hidden }} more`}
        </button>
      ) : null}
    </div>
  );
}
