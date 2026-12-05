import { T, useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { RiskChip } from "./RiskChip";
import { flaggedPaths, type FileRiskAssessment } from "./riskSignals";

export interface RiskOverviewProps {
  /** Assessments in review order, as returned by `assessFiles`. */
  readonly assessments: ReadonlyArray<FileRiskAssessment>;
  /** Wire to the Diff pane's existing file-select/reveal handler. */
  readonly onSelectFile: (path: string) => void;
  /** Wire to a store that persists dismissed signal keys (see `signalKey`). */
  readonly onDismissSignal: (key: string) => void;
  readonly className?: string;
}

export function RiskOverview({
  assessments,
  onSelectFile,
  onDismissSignal,
  className,
}: RiskOverviewProps) {
  const gt = useGT();
  const paths = flaggedPaths(assessments);
  const signature = paths.join("\u0000");
  const [step, setStep] = useState<{ signature: string; index: number } | null>(null);
  const index = step?.signature === signature ? step.index : null;

  const advance = () => {
    if (paths.length === 0) return;
    if (index === null) {
      const first = paths[0];
      if (first) {
        setStep({ signature, index: 0 });
        onSelectFile(first);
      }
      return;
    }
    const next = index + 1;
    if (next >= paths.length) {
      setStep(null);
      return;
    }
    const target = paths[next];
    if (target) {
      setStep({ signature, index: next });
      onSelectFile(target);
    }
  };

  return (
    <div className={cn("flex min-h-0 flex-col bg-background", className)} data-surface-subheader>
      <div className="flex h-10 min-h-10 shrink-0 items-center gap-2 border-b border-border/60 px-2 text-xs text-muted-foreground in-data-[preview-panel-mode=inline]:mb-3 in-data-[preview-panel-mode=inline]:h-7 in-data-[preview-panel-mode=inline]:min-h-7 in-data-[preview-panel-mode=inline]:border-b-transparent">
        <span className="px-1 font-medium text-foreground">
          <T>Risk overview</T>
        </span>
        <span className="ml-auto tabular-nums">{assessments.length}</span>
        {paths.length > 0 ? (
          <>
            <button
              type="button"
              aria-label={index === null ? gt`Walk through flagged files` : gt`Next flagged file`}
              onClick={advance}
              className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-xs text-foreground hover:bg-muted"
            >
              {index === null ? <T>Walkthrough</T> : index + 1 >= paths.length ? <T>Finish</T> : <T>Next</T>}
            </button>
            {index !== null ? (
              <button
                type="button"
                aria-label={gt`Exit walkthrough`}
                onClick={() => setStep(null)}
                className="rounded px-1 py-0.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <T>Exit</T>
              </button>
            ) : null}
          </>
        ) : null}
      </div>
      {index !== null ? (
        <div role="status" className="shrink-0 truncate border-b border-border/40 px-2 py-1 text-xs text-muted-foreground">
          {gt`Step ${index + 1} of ${paths.length}: ${{ path: paths[index] ?? "" }}`}
        </div>
      ) : null}
      <ul className="min-h-0 flex-1 overflow-y-auto">
        {assessments.map((assessment) => (
          <li key={assessment.path} className="border-b border-border/40 last:border-b-0">
            <button
              type="button"
              onClick={() => onSelectFile(assessment.path)}
              aria-label={gt`Open diff for ${{ path: assessment.path }}`}
              className="flex w-full min-w-0 items-center gap-2 px-2 py-1.5 text-left hover:bg-muted/50"
            >
              <RiskChip level={assessment.level} />
              <span title={assessment.path} className="min-w-0 flex-1 truncate text-xs">
                {assessment.path}
              </span>
            </button>
            {assessment.signals.length > 0 ? (
              <div className="flex flex-wrap gap-1 px-2 pb-1.5 pl-9">
                {assessment.signals.map((signal) => (
                  <span
                    key={signal.key}
                    title={signal.evidence ? `${signal.reason} ${signal.evidence}` : signal.reason}
                    className="inline-flex max-w-full items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 text-[11px] leading-snug text-muted-foreground"
                  >
                    <span className="truncate">{signal.reason}</span>
                    <button
                      type="button"
                      aria-label={gt`Dismiss risk signal: ${{ reason: signal.reason }}`}
                      onClick={() => onDismissSignal(signal.key)}
                      className="shrink-0 rounded px-0.5 leading-none hover:text-foreground"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <div className="px-2 pb-1.5 pl-9 text-[11px] text-muted-foreground">
                <T>No risk signals for this file.</T>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
