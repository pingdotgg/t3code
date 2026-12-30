import type {
  CabriCodeOrgThemesState,
  CabriCodeWorkspaceDefaultsUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeAppearanceMode, CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { type ColorsByAppearance, themeChoices } from "../../lib/orgTheme";
import {
  changedDefaults,
  ROW_LAYOUTS,
  rowLayoutValue,
  updateDefaults,
} from "../../lib/workspaceDefaults";
import { ConfirmButton } from "../ConfirmButton";
import { ErrorNotice } from "../QueryState";
import { Button } from "../ui/button";
import { Select, type SelectOption } from "../ui/select";
import { toast } from "../ui/toast";
import { ThemeSwatches } from "./ThemeSwatches";

const CARD =
  "flex cursor-pointer rounded-lg border p-3 has-checked:border-primary has-checked:bg-primary/4 has-disabled:cursor-default has-disabled:opacity-64 has-focus-visible:ring-2 has-focus-visible:ring-ring";
const RADIO = "mt-0.5 size-4 shrink-0 accent-primary outline-none";

const APPEARANCE_OPTIONS: ReadonlyArray<SelectOption<CabriCodeAppearanceMode | null>> = [
  { value: null, label: "No default" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

const ENFORCEMENT = [
  {
    locked: false,
    label: "Suggested",
    hint: "Everyone starts with the theme once, and can choose another.",
  },
  {
    locked: true,
    label: "Enforced (locked)",
    hint: "Everyone has the theme and cannot change it. Light or dark stays their choice.",
  },
];

function ThemeCard({
  label,
  hint,
  colors,
  checked,
  onChoose,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly colors: ColorsByAppearance;
  readonly checked: boolean;
  readonly onChoose: () => void;
}) {
  return (
    <label className={`${CARD} min-w-0 flex-col gap-2.5`}>
      {hint ? (
        <span className="flex h-10 items-center text-xs text-muted-foreground">{hint}</span>
      ) : (
        <ThemeSwatches colors={colors} />
      )}
      <span className="flex min-w-0 items-start gap-2">
        <input
          type="radio"
          name="defaultThemeId"
          checked={checked}
          onChange={onChoose}
          className={RADIO}
        />
        <span className="min-w-0 truncate font-medium">{label}</span>
      </span>
    </label>
  );
}

export function ThemeDefaults({
  orgId,
  state,
  readOnly,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly state: CabriCodeOrgThemesState;
  readonly readOnly: boolean;
}) {
  const saved = state.defaults;
  const [themeId, setThemeId] = useState(saved.defaultThemeId);
  const [locked, setLocked] = useState(saved.themeLocked);
  const [appearance, setAppearance] = useState(saved.defaultAppearance);
  const [layout, setLayout] = useState(rowLayoutValue(saved.defaultSidebarRowLayout));
  const save = useMutation({
    mutationFn: (payload: CabriCodeWorkspaceDefaultsUpdateInput) => updateDefaults(orgId, payload),
    onSuccess: () => toast.success("Workspace defaults saved"),
  });
  const choices = themeChoices(state);
  const savedLabel = choices.find((choice) => choice.themeId === saved.defaultThemeId)?.label;
  const changes = changedDefaults(saved, {
    defaultThemeId: themeId,
    themeLocked: themeId !== null && locked,
    defaultAppearance: appearance,
    ...(layout !== rowLayoutValue(saved.defaultSidebarRowLayout) && {
      defaultSidebarRowLayout: ROW_LAYOUTS.find(({ value }) => value === layout)?.layout ?? null,
    }),
  });
  const changed = Object.keys(changes).length > 0;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(changes);
      }}
    >
      <fieldset
        disabled={readOnly || save.isPending}
        className="flex min-w-0 flex-col gap-5 rounded-xl border bg-card p-4 shadow-xs/5"
      >
        <legend className="sr-only">Workspace defaults</legend>
        <section aria-labelledby="default-theme" className="flex flex-col gap-3">
          <h2 id="default-theme" className="text-base font-semibold">
            Default theme
          </h2>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <ThemeCard
              label="No default"
              hint="Everyone keeps the theme they have."
              colors={{}}
              checked={themeId === null}
              onChoose={() => setThemeId(null)}
            />
            {choices.map((choice) => (
              <ThemeCard
                key={choice.themeId}
                label={choice.label}
                colors={choice.colors}
                checked={themeId === choice.themeId}
                onChoose={() => setThemeId(choice.themeId)}
              />
            ))}
          </div>
          <fieldset disabled={themeId === null} className="grid min-w-0 gap-3 md:grid-cols-2">
            <legend className="sr-only">Enforcement</legend>
            {ENFORCEMENT.map((option) => (
              <label key={option.label} className={`${CARD} items-start gap-3`}>
                <input
                  type="radio"
                  name="themeLocked"
                  checked={(themeId !== null && locked) === option.locked}
                  onChange={() => setLocked(option.locked)}
                  className={RADIO}
                />
                <span className="flex min-w-0 flex-col gap-1">
                  <span className="font-medium">{option.label}</span>
                  <span className="text-xs text-muted-foreground">{option.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
        </section>
        <section aria-label="Appearance and layout" className="grid gap-4 sm:grid-cols-2">
          <Select
            label="Default appearance"
            options={APPEARANCE_OPTIONS}
            value={appearance}
            onChange={setAppearance}
            disabled={readOnly || save.isPending}
          />
          <Select
            label="Default sidebar row layout"
            options={[
              { value: null, label: "No default" },
              ...ROW_LAYOUTS,
              ...(rowLayoutValue(saved.defaultSidebarRowLayout) === "custom"
                ? [{ value: "custom", label: "Custom, set through the API" }]
                : []),
            ]}
            value={layout}
            onChange={setLayout}
            disabled={readOnly || save.isPending}
          />
        </section>
        <p className="max-w-prose text-xs text-muted-foreground">
          Each app applies a default once when you save it. What someone chooses afterwards stays,
          until you change that default or push it again.
        </p>
        {save.isError && <ErrorNotice error={save.error} />}
        {!readOnly && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4">
            <ConfirmButton
              label="Re-push default to team"
              accessibleLabel="Re-push default to team"
              disabled={saved.defaultThemeId === null || saved.themeLocked || changed}
              title={`Push ${savedLabel ?? "the default theme"} again?`}
              description="It replaces the theme of everyone in the organization, also of those who chose another one. They can change it again afterwards."
              successMessage="Default theme pushed to everyone"
              onConfirm={() => updateDefaults(orgId, { reassertDefaultTheme: true })}
            />
            <Button type="submit" variant="primary" disabled={!changed || save.isPending}>
              Save defaults
            </Button>
          </div>
        )}
      </fieldset>
    </form>
  );
}
