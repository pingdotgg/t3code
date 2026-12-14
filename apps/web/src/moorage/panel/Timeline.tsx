/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { PullRequestMetaLine } from "~/components/pullRequest/pullRequestPresentation";

export function Timeline({ children }: { readonly children: ReactNode }) {
  return <ol>{children}</ol>;
}

/** One thing that happened, to an item or a Goal. */
export function Happening({
  icon: Icon,
  title,
  facts,
  change,
  words,
}: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly facts: ReadonlyArray<string>;
  readonly change?:
    | { readonly was: string; readonly now: string; readonly why: string | undefined }
    | undefined;
  /** Left out where a change already says why. */
  readonly words?: string | undefined;
}) {
  return (
    <li className="relative pb-5 pl-10 before:absolute before:top-7 before:bottom-0 before:left-3.5 before:w-px before:bg-border/60 last:pb-0 last:before:hidden">
      <span className="absolute top-0 left-0 grid size-7 place-items-center rounded-full bg-muted text-muted-foreground">
        <Icon aria-hidden className="size-3.5" />
      </span>
      <p className="pt-1 text-sm font-medium">{title}</p>
      <PullRequestMetaLine className="flex-wrap text-xs text-muted-foreground">
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
      </PullRequestMetaLine>
      {change ? (
        <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-sm leading-relaxed [&_dt]:text-xs [&_dt]:text-muted-foreground">
          <dt>Was</dt>
          <dd className="text-muted-foreground">{change.was}</dd>
          <dt>Now</dt>
          <dd>{change.now}</dd>
          {change.why ? (
            <>
              <dt>Why</dt>
              <dd>{change.why}</dd>
            </>
          ) : null}
        </dl>
      ) : words ? (
        <p className="mt-1.5 text-sm leading-relaxed">{words}</p>
      ) : null}
    </li>
  );
}
