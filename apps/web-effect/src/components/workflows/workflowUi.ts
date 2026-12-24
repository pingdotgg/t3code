import { textDirection } from "@t3tools/shared/textDirection";
import type * as Html from "effect/ui/html/Html";
import { mSource, msg, ordinal, part as gtPart } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  workflowChip,
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowRunState,
  type WorkflowRunNode,
  type WorkflowRunTone,
} from "@t3tools/client-runtime/workflows";
import type { WorkflowRunReference, WorkflowRunSubject } from "@t3tools/contracts/workflow";
import {
  CircleCheck,
  CircleDot,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  Link,
} from "lucide";

import { IDENTITY_TONE_CLASSES, LucideIcon, PlainButton } from "../../ui/index.ts";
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
  resolve: Messages = mSource,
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

export const nthTry = (count: number, resolve: Messages = mSource): string =>
  resolve(
    msg`${ordinal({ count }, { one: gtPart`${{ count }}st try`, two: gtPart`${{ count }}nd try`, few: gtPart`${{ count }}rd try`, other: gtPart`${{ count }}th try` })}`,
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

/** A reference, or a run's subject, which says nothing of where it stands. */
type Shown = WorkflowRunSubject & Partial<Pick<WorkflowRunReference, "state">>;

const OPEN_TONE = "text-emerald-600 dark:text-emerald-300/90";
const MERGED_TONE = "text-violet-600 dark:text-violet-300/90";

// apps/web's referenceGlyph: the kind's icon in the PR-state ink its own page uses. A subject
// says nothing of its state, so its mark wears none.
const referenceGlyph = (reference: Shown) => {
  const unknown = reference.state === undefined ? "text-muted-foreground" : null;
  if (workflowReferencePullRequest(reference) !== null) {
    if (reference.state === "merged") return { icon: GitMerge, tone: MERGED_TONE };
    if (reference.state === "closed")
      return { icon: GitPullRequestClosed, tone: "text-red-600 dark:text-red-300/90" };
    return { icon: GitPullRequestArrow, tone: unknown ?? OPEN_TONE };
  }
  if (workflowReferenceIssue(reference) !== null) {
    return reference.state === "closed"
      ? { icon: CircleCheck, tone: MERGED_TONE }
      : { icon: CircleDot, tone: unknown ?? OPEN_TONE };
  }
  return { icon: Link, tone: "text-muted-foreground" };
};

export const WorkflowReferenceMark = <M>(h: Html.H<M>, reference: Shown) => {
  const glyph = referenceGlyph(reference);
  return h.span
    .attr("aria-hidden", "true")
    .class("inline-flex shrink-0", glyph.tone)
    .children(LucideIcon(h, glyph.icon, { size: 12 }));
};

/** apps/web's WorkflowReferenceChip: a thing the run touched, which opens it beside the run. */
export const WorkflowReferenceChip = <M>(
  h: Html.H<M>,
  options: {
    readonly reference: Shown;
    /** It shows in the pane now, so another press closes it. */
    readonly open: boolean;
    /** On a step, where the label is enough. */
    readonly small?: boolean;
    readonly onOpen: M;
  },
) => {
  const { reference, small = false } = options;
  const label = workflowReferenceLabel(reference);
  const title = reference.title === label ? "" : reference.title;
  return PlainButton(h, { onPress: options.onOpen })
    .key(`${reference.kind}:${reference.key}`)
    .attr("aria-pressed", options.open ? "true" : "false")
    .attr("aria-label", title === "" ? label : `${label} ${title}`)
    .class(
      "inline-flex min-w-0 max-w-72 cursor-pointer items-center gap-1.5 rounded-full border bg-card text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
      small ? "py-px ps-1.5 pe-2 text-2xs" : "py-0.5 ps-2 pe-2.5 text-xs",
      options.open ? "border-primary ring-1 ring-primary" : "border-border",
    )
    .children(
      WorkflowReferenceMark(h, reference),
      h.span.class("shrink-0 text-muted-foreground").children(label),
      small || title === ""
        ? null
        : // A title often opens with an English term, so most of its words decide.
          h.span.attr("dir", textDirection(title)).class("min-w-0 truncate").children(title),
    );
};
