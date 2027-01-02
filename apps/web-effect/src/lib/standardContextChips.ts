import type { ThemeAppearance } from "@t3tools/shared/themePalettes";

/**
 * The standard theme's context-chip colours, as contextChips.ts solves them; precomputed so
 * startup paints them without loading culori. contextChips.test.ts keeps them in step.
 */
export const STANDARD_CONTEXT_CHIP_VARIABLES: Readonly<
  Record<ThemeAppearance, Readonly<Record<string, string>>>
> = {
  light: {
    "--context-chip-image": "#006a99",
    "--context-chip-video": "#a54800",
    "--context-chip-file": "#006a99",
    "--context-chip-mention": "#006d80",
    "--context-chip-terminal": "#00724f",
    "--context-chip-element": "#8c5800",
    "--context-chip-preview-annotation": "#8c5800",
    "--context-chip-review-comment": "#6c51ba",
    "--context-chip-pull-request": "#5358c0",
    "--context-chip-pr-open": "#00724f",
    "--context-chip-pr-draft": "#5d6470",
    "--context-chip-pr-merged": "#6c51ba",
    "--context-chip-pr-closed": "#b23649",
    "--context-chip-skill": "#92439f",
    "--context-chip-model": "#6c6500",
    "--context-chip-thread": "#006f6b",
    "--context-chip-environment": "#327037",
    "--context-chip-citation": "#2361be",
    "--context-chip-doc-pdf": "#b33739",
    "--context-chip-doc-word": "#0066ab",
    "--context-chip-doc-spreadsheet": "#11732f",
    "--context-chip-doc-slides": "#9b4f00",
    "--context-chip-doc-epub": "#6b51bb",
    "--context-chip-invalid": "#c10007",
  },
  dark: {
    "--context-chip-image": "#0f96d3",
    "--context-chip-video": "#dd6e29",
    "--context-chip-file": "#0f96d3",
    "--context-chip-mention": "#0d9ab4",
    "--context-chip-terminal": "#08a170",
    "--context-chip-element": "#c27f19",
    "--context-chip-preview-annotation": "#c27f19",
    "--context-chip-review-comment": "#957bea",
    "--context-chip-pull-request": "#7983ef",
    "--context-chip-pr-open": "#08a170",
    "--context-chip-pr-draft": "#868e99",
    "--context-chip-pr-merged": "#957bea",
    "--context-chip-pr-closed": "#e46371",
    "--context-chip-skill": "#bf6ecc",
    "--context-chip-model": "#989016",
    "--context-chip-thread": "#009e97",
    "--context-chip-environment": "#5c9b5e",
    "--context-chip-citation": "#4e8cee",
    "--context-chip-doc-pdf": "#e46561",
    "--context-chip-doc-word": "#3e92da",
    "--context-chip-doc-spreadsheet": "#479e58",
    "--context-chip-doc-slides": "#cd7833",
    "--context-chip-doc-epub": "#937cea",
    "--context-chip-invalid": "#ff6467",
  },
};
