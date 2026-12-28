import type { EnvironmentSpeechModel } from "@t3tools/contracts/speech";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  FolderIcon,
  type LucideIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { part, plural, T, useGT, useLocale, Var } from "gt-react";
import { Fragment, type ReactNode, useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ModelProgress } from "./ModelCatalog";
import { useSpeechModelSizeFormatter } from "./SpeechModelComparison";
import type { SpeechModelFigures, SpeechModelSort } from "./speechModelBrowser";

const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)_4.75rem_3.25rem_4rem_3.5rem] items-center @xl/speech-models:grid-cols-[minmax(0,1fr)_6rem_5.5rem_6rem_6rem]";
const FIGURES = ["accuracy", "speed", "size"] as const satisfies readonly SpeechModelSort[];
/** Rows of a long group in view before the rest is asked for. */
const FOLDED_ROWS = 6;

function useFigureText() {
  const locale = useFormattingLocale();
  const formatSize = useSpeechModelSizeFormatter();
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return (model: EnvironmentSpeechModel, figures: SpeechModelFigures, kind: SpeechModelSort) => {
    if (kind === "size") return formatSize(model.size);
    const value = figures[kind];
    if (value === null) return "–";
    if (kind === "accuracy") return percent.format(value);
    const digits = value < 10 ? 1 : 0;
    return `${value.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits })}×`;
  };
}

function useFigureLabels(): Record<SpeechModelSort, string> {
  const gt = useGT();
  return {
    accuracy: gt({
      context: "column: share of words a speech model transcribes correctly",
    })`Accuracy`,
    speed: gt({ context: "column: how fast a speech model runs" })`Speed`,
    size: gt({ context: "column: download size" })`Size`,
  };
}

export function ModelSearch(props: {
  count: number;
  value: string;
  onChange: (search: string) => void;
}) {
  const gt = useGT();
  const { value, onChange } = props;
  return (
    <InputGroup
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const composing = event.nativeEvent.isComposing || event.keyCode === 229;
        if (!composing && !value && !event.repeat) return;
        event.stopPropagation();
        if (composing) return;
        event.preventDefault();
        onChange("");
      }}
    >
      <InputGroupAddon>
        <SearchIcon aria-hidden />
      </InputGroupAddon>
      {/* Native search inputs clear on Escape even during IME composition. */}
      <InputGroupInput
        type="text"
        role="searchbox"
        size="sm"
        spellCheck={false}
        autoComplete="off"
        aria-label={gt`Search transcription models`}
        placeholder={gt`Search ${{ count: props.count }} models`}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {value ? (
        <InputGroupAddon align="inline-end">
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Clear search`}
            onClick={() => onChange("")}
          >
            <XIcon />
          </Button>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}

/** For the few who already have a model file, out of everyone else's way. */
export function ModelFromDisk(props: {
  disabled: boolean;
  /** Resolves to whether the path was taken. */
  onSubmit: (path: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="xs" variant="ghost-muted" />}>
        <FolderIcon />
        <T>Add from disk</T>
      </PopoverTrigger>
      <PopoverPopup align="end" width="md">
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void props.onSubmit(path).then((taken) => {
              if (!taken) return;
              setPath("");
              setOpen(false);
            });
          }}
        >
          <p className="text-sm text-pretty text-muted-foreground">
            <T>Use a model you already have. Its file stays where it is.</T>
          </p>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                aria-label={gt`Path to a model file or folder already on this environment`}
                placeholder={gt`File or folder path`}
                dir="ltr"
                value={path}
                onChange={(event) => setPath(event.target.value)}
              />
            </div>
            <Button type="submit" size="sm" disabled={props.disabled || !path.trim()}>
              <T>Add</T>
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}

/** What a row leaves out, on hover. */
function ModelAbout({ model }: { model: EnvironmentSpeechModel }) {
  const gt = useGT();
  const locale = useLocale();
  const { languages } = model;
  // Half the catalog has no description of its own, only its name again.
  const described = model.description && model.description !== `${model.name} speech-to-text.`;
  const spoken =
    languages.length > 3
      ? gt`${plural(
          { count: languages.length },
          {
            one: part`${{ count: languages.length }} language`,
            other: part`${{ count: languages.length }} languages`,
          },
        )}`
      : new Intl.ListFormat(locale).format(
          languages.map((code) => speechLanguageLabel(code, locale)),
        );
  const facts = [
    // Some descriptions already count them.
    ...(described && model.description.includes(`${languages.length} `) ? [] : [spoken]),
    ...(model.supportsStreaming ? [gt`Transcribes as you speak`] : []),
    ...(model.supportsTranslation ? [gt`Translates to English`] : []),
  ];
  return (
    <div className="flex max-w-64 flex-col gap-1 text-pretty">
      <p className="font-medium">{model.name}</p>
      {described ? <p>{model.description}</p> : null}
      {facts.length > 0 ? <p className="opacity-70">{facts.join(" · ")}</p> : null}
      {model.linkedFrom ? (
        <p className="break-all opacity-70">
          <T>
            Using your file at <Var>{model.linkedFrom}</Var>
          </T>
        </p>
      ) : null}
    </div>
  );
}

export interface ModelTableEntry {
  readonly model: EnvironmentSpeechModel;
  readonly figures: SpeechModelFigures;
  /** Why it stands out, such as Recommended. */
  readonly note?: { readonly icon: LucideIcon; readonly label: string } | undefined;
  /** Filtered out, but kept so a test running in it survives. */
  readonly hidden?: boolean;
}

export interface ModelTableGroup {
  readonly id: string;
  readonly label: string;
  readonly rows: readonly ModelTableEntry[];
  /** Shows only its first rows until asked for the rest. */
  readonly folds?: boolean;
}

export function ModelTableRow(props: {
  row: ModelTableEntry;
  sort: SpeechModelSort;
  actions: ReactNode;
  /** Shown under the row, such as a running test. */
  children?: ReactNode;
}) {
  const text = useFigureText();
  const { model, figures, note } = props.row;
  const loading = model.state === "downloading" || model.state === "verifying";
  return (
    <tbody
      hidden={props.row.hidden}
      className="group/model relative isolate block before:absolute before:-inset-x-3 before:inset-y-0 before:-z-10 before:rounded-lg hover:before:bg-muted/50 [&[hidden]]:hidden"
    >
      <tr className={cn(COLUMNS, "h-10 text-end whitespace-nowrap text-muted-foreground")}>
        <th scope="row" className="flex min-w-0 items-center gap-2.5 pe-3 text-start font-normal">
          <SharedTooltipTrigger
            render={
              <span
                tabIndex={0}
                className="truncate rounded-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              />
            }
            label={<ModelAbout model={model} />}
            align="start"
          >
            {model.name}
          </SharedTooltipTrigger>
          {loading ? (
            <ModelProgress
              compact
              name={model.name}
              percent={speechModelDownloadPercent(model.downloaded ?? 0, model.size)}
              verifying={model.state === "verifying"}
            />
          ) : note ? (
            <span className="flex shrink-0 items-center gap-1.5 text-xs">
              <note.icon aria-hidden strokeWidth={1.75} className="size-3.5" />
              <span className="sr-only @xl/speech-models:not-sr-only">{note.label}</span>
            </span>
          ) : null}
        </th>
        {FIGURES.map((kind) => (
          <td key={kind} className={cn(kind === props.sort && "text-foreground")}>
            {text(model, figures, kind)}
          </td>
        ))}
        <td className="flex items-center justify-end gap-0.5">{props.actions}</td>
      </tr>
      {props.children ? (
        <tr className="block">
          <td className="block" colSpan={5}>
            {props.children}
          </td>
        </tr>
      ) : null}
    </tbody>
  );
}

/** Every model in short groups, best first in the chosen column. */
export function ModelTable(props: {
  groups: readonly ModelTableGroup[];
  sort: SpeechModelSort;
  onSort: (sort: SpeechModelSort) => void;
  /** The hardware the speeds were measured on. */
  hardware: string;
  renderRow: (row: ModelTableEntry) => ReactNode;
}) {
  const gt = useGT();
  const labels = useFigureLabels();
  const [expanded, setExpanded] = useState(false);
  const { sort } = props;
  const hints: Record<SpeechModelSort, string> = {
    accuracy: gt`Share of words it got right in a standard test`,
    speed: gt`Times faster than speech on a reference ${{ hardware: props.hardware }}. Yours may differ.`,
    size: gt`Space it takes on disk`,
  };
  const SortIcon = sort === "size" ? ArrowUpIcon : ArrowDownIcon;
  const visible = props.groups.filter((group) => group.rows.some((row) => !row.hidden));
  const headings = (
    <>
      {FIGURES.map((kind) => (
        <th key={kind} className="flex justify-end font-normal">
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                aria-label={gt`Sort by ${{ column: labels[kind] }}`}
                aria-pressed={sort === kind}
                onClick={() => props.onSort(kind)}
                className="flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:text-foreground"
              />
            }
            label={hints[kind]}
            align="end"
          >
            {sort === kind ? <SortIcon aria-hidden className="size-3 shrink-0" /> : null}
            <span className="truncate">{labels[kind]}</span>
          </SharedTooltipTrigger>
        </th>
      ))}
    </>
  );
  return (
    <table className="block text-sm tabular-nums">
      <thead className="block">
        <tr className={cn(COLUMNS, "h-9 border-b border-border/60 text-xs text-muted-foreground")}>
          <th scope="col" className="truncate text-start font-normal">
            {visible[0]?.label}
          </th>
          {headings}
        </tr>
      </thead>
      {props.groups.map((group) => {
        const place = visible.indexOf(group);
        const kept = group.rows.filter(
          ({ model }, index) =>
            !group.folds ||
            expanded ||
            index < FOLDED_ROWS ||
            model.state === "downloading" ||
            model.state === "verifying",
        );
        const hidden = group.rows.length - kept.length;
        return [
          place > 0 ? (
            <tbody key={group.id} className="block">
              <tr className="block">
                <th
                  scope="rowgroup"
                  colSpan={5}
                  className="flex h-13 items-end border-b border-border/60 pb-2.5 text-xs font-normal text-muted-foreground"
                >
                  {group.label}
                </th>
              </tr>
            </tbody>
          ) : null,
          ...kept.map((row) => <Fragment key={row.model.id}>{props.renderRow(row)}</Fragment>),
          group.folds && (hidden > 0 || (expanded && group.rows.length > FOLDED_ROWS)) ? (
            <tbody key={`${group.id}-more`} className="block">
              <tr className="block">
                <td colSpan={5} className="block pt-1">
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    className="-ms-2"
                    aria-expanded={expanded}
                    onClick={() => setExpanded(!expanded)}
                  >
                    <ChevronDownIcon className={cn(expanded && "rotate-180")} />
                    {expanded ? gt`Show less` : gt`Show ${{ count: hidden }} more`}
                  </Button>
                </td>
              </tr>
            </tbody>
          ) : null,
        ];
      })}
      {visible.length === 0 ? (
        <tbody className="block">
          <tr className="block">
            <td colSpan={5} className="block py-6 text-center text-muted-foreground">
              <T>No models match.</T>
            </td>
          </tr>
        </tbody>
      ) : null}
    </table>
  );
}
