import type { LivecheckResultCardData } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

type Verdict = LivecheckResultCardData["verdict"];

export interface VerdictPresentation {
  readonly label: string;
  readonly icon: "check" | "x" | "alert";
  readonly tone: "success" | "destructive" | "warning";
}

export function verdictPresentation(
  verdict: Verdict,
  resolve: MessageResolver = m,
): VerdictPresentation {
  switch (verdict) {
    case "pass":
      return {
        label: resolve(msg("Passed", { $context: "status of a check, phase or run" })),
        icon: "check",
        tone: "success",
      };
    case "fail":
      return {
        label: resolve(msg("Failed", { $context: "status of a check, phase or run" })),
        icon: "x",
        tone: "destructive",
      };
    case "blocked":
      return {
        label: resolve(msg("Blocked", { $context: "status of a check, phase or run" })),
        icon: "alert",
        tone: "warning",
      };
    case "error":
      return {
        label: resolve(msg("Error", { $context: "status of a check, phase or run" })),
        icon: "alert",
        tone: "warning",
      };
  }
}

export function thumbnailCaption(step: { readonly index: number; readonly label: string }): string {
  return `${step.index}. ${step.label}`;
}

export interface ExpandableImage {
  readonly stepIndex: number;
  readonly src: string;
  readonly name: string;
}

export function expandableImages(
  steps: ReadonlyArray<{
    readonly index: number;
    readonly label: string;
    readonly assetId: string | null;
  }>,
  loadedUrls: ReadonlyMap<string, string>,
): ReadonlyArray<ExpandableImage> {
  return steps.flatMap((step) => {
    const src = step.assetId === null ? undefined : loadedUrls.get(step.assetId);
    return src === undefined ? [] : [{ stepIndex: step.index, src, name: thumbnailCaption(step) }];
  });
}

export function resultSummary(
  data: Pick<LivecheckResultCardData, "verdict" | "summary">,
  resolve: MessageResolver = m,
): string {
  if (data.summary !== "") return data.summary;
  return data.verdict === "error" ? resolve(msg("The run ended without a result")) : "";
}

/** The "of N" only appears once the total is known to be ahead of the current step. */
export function progressMeta(
  data: {
    readonly currentStep: number | null;
    readonly totalSteps: number;
  },
  resolve: MessageResolver = m,
): string | null {
  if (data.currentStep === null) return null;
  return data.totalSteps > data.currentStep
    ? resolve(
        msg("step {current} of {total}", { current: data.currentStep, total: data.totalSteps }),
      )
    : resolve(msg("step {current}", { current: data.currentStep }));
}
