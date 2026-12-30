import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import { ORG_THEME_LABEL_MAX_LENGTH } from "@t3tools/contracts/cabricodeCloud";
import { WandSparklesIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { errorMessage } from "../../lib/adminApi";
import { APPEARANCES } from "../../lib/orgTheme";
import {
  createVividThemeColors,
  getStandardThemeColors,
  orgThemeCssProblem,
  parseThemeColor,
  type ThemeAppearance,
  type ThemeColorRole,
  themeColorToHex,
  withOrgThemeColor,
} from "../../lib/sharedThemes";
import {
  contrastProblems,
  importTheme,
  suggestThemeId,
  type ThemeDraft,
} from "../../lib/themeDraft";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox, Field, Input, LABEL, Textarea } from "../ui/field";
import { SEGMENTED_CHOICE, SEGMENTED_LIST } from "../ui/segmented";
import { ThemePreview } from "./ThemePreview";

const DRAFT_FIELD = "draft";
/** The studio keeps the draft in a hidden field, where the form that holds it reads it. */
export const readThemeDraft = (fields: FormData): ThemeDraft | null =>
  JSON.parse(String(fields.get(DRAFT_FIELD) ?? "null")) as ThemeDraft | null;

const APPEARANCE_NAMES = { light: "Light", dark: "Dark" };
const COLORS: ReadonlyArray<{ readonly role: ThemeColorRole; readonly label: string }> = [
  { role: "accent", label: "Accent" },
  { role: "canvas", label: "Background" },
  { role: "surface", label: "Cards" },
  { role: "sidebar", label: "Sidebar" },
  { role: "text", label: "Text" },
  { role: "border", label: "Borders" },
];

/** A picker, and the same color as text for a value from a brand guide. */
function ColorField({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const hex = themeColorToHex(value) ?? "#000000";
  // What is typed until it is a color, or the field is left.
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-col gap-2">
      <span aria-hidden className={LABEL}>
        {label}
      </span>
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={`${label} color`}
          value={hex.slice(0, 7)}
          onChange={(event) => {
            setTyped(null);
            onChange(event.target.value);
          }}
          className="size-9 shrink-0 cursor-pointer rounded-lg border border-input bg-background p-1 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-8"
        />
        <Input
          aria-label={`${label} value`}
          value={typed ?? hex}
          spellCheck={false}
          autoComplete="off"
          className="font-mono"
          onChange={(event) => {
            const next = event.target.value;
            setTyped(next);
            if (parseThemeColor(next.trim())) onChange(next.trim());
          }}
          onBlur={() => setTyped(null)}
        />
      </div>
    </div>
  );
}

function Studio({
  draft,
  isNew,
  onChange,
}: {
  readonly draft: ThemeDraft;
  readonly isNew: boolean;
  readonly onChange: (draft: ThemeDraft) => void;
}) {
  const present = APPEARANCES.filter((appearance) => draft.modes[appearance]);
  const [chosen, setChosen] = useState<ThemeAppearance>("light");
  const shown = draft.modes[chosen] ? chosen : present[0]!;
  const mode = draft.modes[shown]!;
  const { colors } = mode;
  const setColors = (next: typeof colors) =>
    onChange({ ...draft, modes: { ...draft.modes, [shown]: { ...mode, colors: next } } });
  const problems = contrastProblems(colors);
  const cssProblem = orgThemeCssProblem(draft.css);
  return (
    <div className="grid gap-x-6 gap-y-4 md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
      <div className="flex min-w-0 flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input
              value={draft.label}
              required
              maxLength={ORG_THEME_LABEL_MAX_LENGTH}
              pattern=".*\S.*"
              autoComplete="off"
              onChange={(event) => {
                const label = event.target.value;
                // The id follows the name until someone writes their own.
                const follows = isNew && draft.themeId === suggestThemeId(draft.label);
                onChange({ ...draft, label, ...(follows && { themeId: suggestThemeId(label) }) });
              }}
            />
          </Field>
          <Field label="Id">
            <Input
              value={draft.themeId}
              required
              disabled={!isNew}
              maxLength={63}
              pattern="[a-z0-9][a-z0-9\-]*"
              title="Lowercase letters, digits and hyphens"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onChange={(event) => onChange({ ...draft, themeId: event.target.value })}
            />
          </Field>
        </div>
        <fieldset className="flex flex-wrap gap-x-5 gap-y-2">
          <legend className="sr-only">Appearances</legend>
          {APPEARANCES.map((appearance) => (
            <Checkbox
              key={appearance}
              label={`${APPEARANCE_NAMES[appearance]} colors`}
              checked={draft.modes[appearance] !== undefined}
              disabled={present.length === 1 && present[0] === appearance}
              onChange={(event) => {
                const { [appearance]: _removed, ...others } = draft.modes;
                onChange({
                  ...draft,
                  modes: event.target.checked
                    ? { ...others, [appearance]: { colors: getStandardThemeColors(appearance) } }
                    : others,
                });
                if (event.target.checked) setChosen(appearance);
              }}
            />
          ))}
        </fieldset>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToggleGroup<ThemeAppearance>
            aria-label="Appearance to edit"
            className={SEGMENTED_LIST}
            value={[shown]}
            onValueChange={([next]) => {
              if (next) setChosen(next);
            }}
          >
            {present.map((appearance) => (
              <Toggle key={appearance} value={appearance} className={SEGMENTED_CHOICE}>
                {APPEARANCE_NAMES[appearance]}
              </Toggle>
            ))}
          </ToggleGroup>
          <Button
            size="sm"
            title="Makes every other color from the accent and the background"
            onClick={() => {
              const matched = createVividThemeColors(shown, colors.canvas, colors.accent);
              setColors(withOrgThemeColor(shown, matched, "accent", colors.accent));
            }}
          >
            <WandSparklesIcon aria-hidden />
            Match to accent
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3">
          {COLORS.map(({ role, label }) => (
            <ColorField
              key={`${shown}:${role}`}
              label={label}
              value={colors[role]}
              onChange={(value) => setColors(withOrgThemeColor(shown, colors, role, value))}
            />
          ))}
        </div>
        <details open={draft.css !== "" || undefined}>
          <summary className="w-fit cursor-pointer rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Custom CSS
          </summary>
          <div className="mt-3 flex flex-col gap-2">
            <Textarea
              aria-label="Custom CSS"
              value={draft.css}
              spellCheck={false}
              className="min-h-32 font-mono text-xs sm:text-xs"
              onChange={(event) => onChange({ ...draft, css: event.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              For the web and desktop apps, up to 64 KiB. It may not load files.
            </p>
            {cssProblem && (
              <Alert role="alert" tone="error">
                {cssProblem}
              </Alert>
            )}
          </div>
        </details>
      </div>
      <div className="flex min-w-0 flex-col gap-3 md:sticky md:top-0 md:self-start">
        <ThemePreview colors={colors} />
        {problems.length > 0 && (
          <Alert role="note" tone="warning">
            Hard to read: {problems.join(", ")}. Aim for at least 4.5:1.
          </Alert>
        )}
      </div>
    </div>
  );
}

function ImportPanel({
  again,
  onImport,
}: {
  readonly again: boolean;
  readonly onImport: (source: string) => void;
}) {
  const [pasted, setPasted] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const load = (source: string) => {
    try {
      onImport(source);
      setProblem(null);
      setPasted("");
    } catch (error) {
      setProblem(errorMessage(error));
    }
  };
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-dashed p-3">
      <Field label={again ? "Add the theme's other appearance" : "Theme file"}>
        <input
          type="file"
          accept=".json,.jsonc,application/json"
          className="text-sm text-muted-foreground file:mr-3 file:h-8 file:cursor-pointer file:rounded-lg file:border file:border-solid file:border-input file:bg-popover file:px-3 file:text-sm file:font-medium file:text-foreground"
          onChange={(event) => {
            const input = event.target;
            const file = input.files?.[0];
            // Choosing the same file again has to count as a change.
            void file?.text().then((source) => {
              input.value = "";
              load(source);
            });
          }}
        />
      </Field>
      <Field label="Or paste its JSON">
        <Textarea
          value={pasted}
          spellCheck={false}
          className="max-h-40 font-mono text-xs sm:text-xs"
          placeholder={'{ "name": "…", "type": "dark", "colors": { … } }'}
          onChange={(event) => setPasted(event.target.value)}
        />
      </Field>
      {problem && (
        <Alert role="alert" tone="error">
          {problem}
        </Alert>
      )}
      <Button
        size="sm"
        className="self-start"
        disabled={pasted.trim() === ""}
        onClick={() => load(pasted)}
      >
        Load pasted theme
      </Button>
    </div>
  );
}

/** The fields of a `FormDialog`. `start` is null to begin with an import. */
export function ThemeStudio({
  start,
  isNew = false,
}: {
  readonly start: ThemeDraft | null;
  readonly isNew?: boolean;
}): ReactNode {
  const [draft, setDraft] = useState(start);
  return (
    <>
      <input type="hidden" name={DRAFT_FIELD} value={JSON.stringify(draft)} />
      {start === null && (
        <ImportPanel
          again={draft !== null}
          onImport={(source) => setDraft(importTheme(source, draft))}
        />
      )}
      {draft && <Studio draft={draft} isNew={isNew || start === null} onChange={setDraft} />}
    </>
  );
}
