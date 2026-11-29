import { useAtomValue } from "@effect/atom-react";
import { reviewGuideState } from "@t3tools/client-runtime/review-guide-tour";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

import { commandError, formatQueryError, pullRequests } from "../../../state/forge.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment } from "../../../state/server.ts";
import { pullRequestTarget, type PullRequestParams } from "../pullRequestDiff.ts";
import { usePullRequestConnected } from "../pullRequestPermissions.ts";

const POLL_MS = 5_000;
const NO_GUIDE = Atom.make(AsyncResult.initial<PullRequestReviewGuideResult, never>(false));

export function useReviewGuidesEnabled(params: PullRequestParams) {
  return (
    useAtomValue(serverEnvironment.settingsValueAtom(params.environmentId))?.reviewGuidesEnabled ===
    true
  );
}

/**
 * apps/mobile's useReviewGuide: the saved guide and its run, refreshed while `visible` and polled
 * while an agent writes it.
 */
export function useReviewGuide(params: PullRequestParams, visible = true) {
  const target = pullRequestTarget(params);
  const enabled = useReviewGuidesEnabled(params);
  const guideAtom = enabled ? pullRequests.reviewGuide(target) : NO_GUIDE;
  const result = useAtomValue(guideAtom);
  const data = AsyncResult.getOrElse(result, () => null);
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const connected = usePullRequestConnected(params.environmentId);
  const permitted = useAtomValue(
    pullRequests.generateReviewGuide.permissionAtom(params.environmentId),
  );
  const canWrite = connected && permitted;
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const pending = useRef(false);
  const running = starting || reviewGuideState(data).running;

  // Polls the server while the guide is on screen and an agent is writing it.
  useEffect(() => {
    if (!enabled || !visible) return;
    appAtomRegistry.refresh(guideAtom);
    if (!running) return;
    const timer = setInterval(() => appAtomRegistry.refresh(guideAtom), POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, visible, running, guideAtom]);

  const write = async () => {
    if (!enabled || !canWrite || running || pending.current) return;
    pending.current = true;
    setStarting(true);
    setStartError(null);
    const response = await runAtomCommand(
      appAtomRegistry,
      pullRequests.generateReviewGuide,
      target,
      { reportFailure: false },
    );
    pending.current = false;
    setStarting(false);
    setStartError(commandError(response));
  };
  return {
    data,
    error,
    enabled,
    canWrite,
    running,
    startError,
    refresh: () => appAtomRegistry.refresh(guideAtom),
    write,
  };
}

export type GuideNoticeInput = Pick<
  ReturnType<typeof useReviewGuide>,
  "data" | "canWrite" | "running" | "startError" | "error"
>;

/** apps/mobile's guideNoticeState, in English. */
export function guideNoticeState(state: GuideNoticeInput) {
  const { guide, stale, failure } = reviewGuideState(state.data);
  if (state.running)
    return {
      kind: "writing" as const,
      title: "Rewriting guide",
      description: guide
        ? "You can keep reading this guide while the agent writes the update."
        : "An agent is reading the change and writing the tour. You can leave and come back when it’s ready.",
      action: guide ? "Rewriting…" : "Writing guide…",
    };
  const error = state.startError ?? failure;
  if (error)
    return {
      kind: "failed" as const,
      title: "Could not write guide",
      description: error,
      action: "Try again",
    };
  if (state.error)
    return {
      kind: "unavailable" as const,
      title: "Could not refresh guide",
      description: state.error,
      action: "Try again",
    };
  if (!state.data)
    return {
      kind: "loading" as const,
      title: "Review guide",
      description: "Checking for a saved guide…",
      action: "Loading guide…",
    };
  if (stale)
    return {
      kind: "stale" as const,
      title: "New changes since this guide",
      description: "You can read the previous guide, or rewrite it for the latest changes.",
      action: "Rewrite guide",
    };
  return {
    kind: guide ? ("ready" as const) : ("empty" as const),
    title: "Review guide",
    description:
      "Get a tour of the change, with code excerpts and notes on what needs a closer look.",
    action: "Write guide",
  };
}
