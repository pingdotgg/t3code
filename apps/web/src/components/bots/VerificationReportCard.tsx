import type { VerificationReport } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { Badge } from "~/components/ui/badge";

const VERDICT_VARIANT = {
  verified: "success",
  unconfirmed: "warning",
  failed: "error",
} as const;

const CHECK_VARIANT = {
  passed: "success",
  failed: "error",
  error: "error",
  skipped: "secondary",
} as const;

/** Read-only rendering of a verification report: verdict, checks, findings, evidence. */
export function VerificationReportCard({ report }: { readonly report: VerificationReport }) {
  const gt = useGT();
  const verdictLabel =
    report.verdict === "verified"
      ? gt("Verified")
      : report.verdict === "unconfirmed"
        ? gt("Unconfirmed")
        : gt("Failed");
  return (
    <div className="mt-3 rounded-md border border-border/60 bg-card/40 p-3 text-sm">
      <div className="flex items-center gap-2">
        <Badge variant={VERDICT_VARIANT[report.verdict]}>{verdictLabel}</Badge>
        <span className="text-xs font-medium text-muted-foreground">
          <T>Verification report</T>
        </span>
      </div>
      {report.summary.length > 0 ? (
        <p className="mt-2 break-words whitespace-pre-wrap">{report.summary}</p>
      ) : null}
      {report.checkerSkippedReason !== undefined ? (
        <p className="mt-2 rounded-sm bg-warning/8 px-2 py-1 text-xs text-warning-foreground dark:bg-warning/16">
          <T>The checker could not run:</T> {report.checkerSkippedReason}
        </p>
      ) : null}
      {report.deterministicChecks.length > 0 ? (
        <div className="mt-3">
          <p className="text-xs font-medium text-muted-foreground">
            <T>Deterministic checks</T>
          </p>
          <ul className="mt-1 space-y-1">
            {report.deterministicChecks.map((check) => (
              <li key={check.name} className="flex flex-wrap items-center gap-2">
                <Badge variant={CHECK_VARIANT[check.status]} size="sm">
                  {check.status}
                </Badge>
                <span className="font-medium">{check.name}</span>
                {check.exitCode !== null ? (
                  <span className="text-xs text-muted-foreground">
                    {gt("exit {code}", { code: String(check.exitCode) })}
                  </span>
                ) : null}
                {check.summary.length > 0 ? (
                  <span className="text-xs break-words text-muted-foreground">{check.summary}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {report.findings.length > 0 ? (
        <div className="mt-3">
          <p className="text-xs font-medium text-muted-foreground">
            <T>Findings</T>
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {report.findings.map((finding) => (
              <li key={finding} className="break-words">
                {finding}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {report.evidence.length > 0 ? (
        <div className="mt-3">
          <p className="text-xs font-medium text-muted-foreground">
            <T>Evidence</T>
          </p>
          <ul className="mt-1 space-y-1">
            {report.evidence.map((item) => (
              <li
                key={`${item.kind}:${item.label}:${item.reference}`}
                className="flex flex-wrap items-baseline gap-x-2"
              >
                <span className="font-medium">{item.label}</span>
                <span className="text-xs text-muted-foreground">{item.kind}</span>
                <span className="text-xs break-all text-muted-foreground">{item.reference}</span>
                {item.detail !== undefined ? (
                  <span className="text-xs break-words text-muted-foreground">{item.detail}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
