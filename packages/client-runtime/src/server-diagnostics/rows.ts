import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { type M, mSource } from "gt-i18n";

import type { FormattingLocale } from "./format.ts";

/** What the texts of a page are written with. */
export interface DiagnosticsText {
  readonly resolve: M;
  readonly locale: FormattingLocale;
}

export const SOURCE_TEXT: DiagnosticsText = { resolve: mSource, locale: "en" };

/** One line of a diagnostics list on a phone. What is longer than a line opens with a tap. */
export interface DiagnosticsRow {
  readonly key: string;
  readonly title: string;
  /** Set where the title is an environment's name. */
  readonly machine?: EnvironmentMachineKind;
  readonly value?: string;
  /** At most one line is drawn under the title. */
  readonly line?: string;
  readonly danger?: boolean;
  /** All there is to say, behind a tap. */
  readonly detail?: string;
  /** What the detail offers to copy, such as a trace ID. */
  readonly copy?: { readonly label: string; readonly text: string };
}

export interface DiagnosticsSection {
  readonly key: string;
  readonly title: string;
  readonly footer?: string;
  /** Shown in place of the rows when there are none. */
  readonly empty?: string;
  readonly rows: ReadonlyArray<DiagnosticsRow>;
}

/** Rows a section shows before "Show all". */
export const DIAGNOSTICS_ROW_LIMIT = 5;

/** `Label: value` lines for a detail. */
export const detailLines = (
  lines: ReadonlyArray<readonly [label: string, value: string | null | undefined]>,
): string => lines.flatMap(([label, value]) => (value ? [`${label}: ${value}`] : [])).join("\n");
