import type { Html } from "@effect/ui/html";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import {
  workflowChip,
  workflowRunState,
  type WorkflowRunNode,
  type WorkflowRunTone,
} from "@t3tools/client-runtime/workflows";

import { IDENTITY_TONE_CLASSES } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";

const CHIP_TONES = IDENTITY_TONE_CLASSES;

/** Which workflow a run is of, at a glance: the same letters and colour wherever it shows. */
export const WorkflowChip = <M>(h: Html.H<M>, name: string) => {
  const chip = workflowChip(name);
  return h.span
    .attr("aria-hidden", "true")
    .class(
      "grid size-4 shrink-0 place-items-center rounded-sm text-[8px] leading-none font-bold",
      CHIP_TONES[chip.tone] ?? CHIP_TONES[0],
    )
    .children(chip.letters);
};

export const WORKFLOW_TONE_CLASS: Record<WorkflowRunTone, string> = {
  input: "text-warning",
  failed: "text-destructive",
  working: "text-info",
  quiet: "text-muted-foreground",
  done: "text-success",
};

export const WorkflowStateWord = <M>(
  h: Html.H<M>,
  node: WorkflowRunNode,
  resolve: MFunctionType = mFallback,
) => {
  const state = workflowRunState(node, resolve);
  return h.span
    .class(
      "flex shrink-0 items-center gap-1 text-xs font-medium whitespace-nowrap",
      WORKFLOW_TONE_CLASS[state.tone],
    )
    .children(
      state.tone === "working"
        ? h.span.attr("aria-hidden", "true").class("size-1.5 rounded-full bg-info")
        : state.tone === "done"
          ? Icons.check(h, 12)
          : null,
      state.word,
    );
};

export const nthTry = (count: number, resolve: MFunctionType = mFallback): string =>
  resolve(
    msg(
      "{count, selectordinal, one {{count}st try} two {{count}nd try} few {{count}rd try} other {{count}th try}}",
      { count },
    ),
  );

const PART = "\u0001";

/** A placeholder value for `interleave`: the translated sentence keeps a control's place. */
export const part = (name: string) => `${PART}${name}${PART}`;

/** A translated sentence with controls inside it, as the pieces to render in order. */
export function interleave<T>(text: string, parts: Readonly<Record<string, T>>): Array<string | T> {
  return text.split(PART).flatMap((piece, index): Array<string | T> => {
    if (index % 2 === 0) return piece === "" ? [] : [piece];
    const found = parts[piece];
    return found === undefined ? [] : [found];
  });
}
