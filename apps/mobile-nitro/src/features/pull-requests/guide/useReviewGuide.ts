import { useAtomValue } from "@effect/atom-react";
import { reviewGuideState } from "@t3tools/client-runtime/review-guide-tour";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { MessageResolver } from "../../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../../lib/screenState.ts";
import { commandError, formatQueryError, pullRequests } from "../../../state/forge.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment } from "../../../state/server.ts";
import { pullRequestTarget, type PullRequestParams } from "../pullRequestDiff.ts";
import { usePullRequestConnected } from "../pullRequestPermissions.ts";

const POLL_MS = 5_000;
const NO_GUIDE = Atom.make(AsyncResult.initial<PullRequestReviewGuideResult, never>(false));

export function useReviewGuidesEnabled(params: PullRequestParams) {
  return useAtomValue(
    serverEnvironment.settingsValueAtom(params.environmentId),
    (settings) => settings?.reviewGuidesEnabled === true,
  );
}

/**
 * apps/mobile's useReviewGuide: the saved guide and its run, refreshed while `visible` and polled
 * while an agent writes it.
 */
export function useReviewGuide(params: PullRequestParams, visible = true) {
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const enabled = useReviewGuidesEnabled(params);
  const guideAtom = useMemo(
    () => (enabled ? pullRequests.reviewGuide(target) : NO_GUIDE),
    [enabled, target],
  );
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

  const focused = useIsFocused();
  const foreground = useAppForeground();
  const active = enabled && visible && focused && foreground;

  // Polls the server while the guide is on screen and an agent is writing it.
  useEffect(() => {
    if (!active) return;
    appAtomRegistry.refresh(guideAtom);
    if (!running) return;
    const timer = setInterval(() => {
      // Refreshing interrupts an in-flight read, so a read slower than the interval would never land.
      if (appAtomRegistry.get(guideAtom).waiting) return;
      appAtomRegistry.refresh(guideAtom);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [active, running, guideAtom]);

  const write = useCallback(async () => {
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
  }, [canWrite, enabled, running, setStartError, setStarting, target]);
  const refresh = useCallback(() => appAtomRegistry.refresh(guideAtom), [guideAtom]);
  return useMemo(
    () => ({ data, error, enabled, canWrite, running, startError, refresh, write }),
    [canWrite, data, enabled, error, refresh, running, startError, write],
  );
}

export type GuideNoticeInput = Pick<
  ReturnType<typeof useReviewGuide>,
  "data" | "canWrite" | "running" | "startError" | "error"
>;

/** apps/mobile's guideNoticeState. */
export function guideNoticeState(state: GuideNoticeInput, resolve: MessageResolver) {
  const { guide, stale, failure } = reviewGuideState(state.data);
  if (state.running)
    return {
      kind: "writing" as const,
      title: resolve(msg("Rewriting guide")),
      description: guide
        ? resolve(msg("You can keep reading this guide while the agent writes the update."))
        : resolve(
            msg(
              "An agent is reading the change and writing the tour. You can leave and come back when it’s ready.",
            ),
          ),
      action: guide ? resolve(msg("Rewriting…")) : resolve(msg("Writing guide…")),
    };
  const error = state.startError ?? failure;
  if (error)
    return {
      kind: "failed" as const,
      title: resolve(msg("Could not write guide")),
      description: error,
      action: resolve(msg("Try again")),
    };
  if (state.error)
    return {
      kind: "unavailable" as const,
      title: resolve(msg("Could not refresh guide")),
      description: state.error,
      action: resolve(msg("Try again")),
    };
  if (!state.data)
    return {
      kind: "loading" as const,
      title: resolve(msg("Review guide")),
      description: resolve(msg("Checking for a saved guide…")),
      action: resolve(msg("Loading guide…")),
    };
  if (stale)
    return {
      kind: "stale" as const,
      title: resolve(msg("New changes since this guide")),
      description: resolve(
        msg("You can read the previous guide, or rewrite it for the latest changes."),
      ),
      action: resolve(msg("Rewrite guide")),
    };
  return {
    kind: guide ? ("ready" as const) : ("empty" as const),
    title: resolve(msg("Review guide")),
    description: resolve(
      msg("Get a tour of the change, with code excerpts and notes on what needs a closer look."),
    ),
    action: resolve(msg("Write guide")),
  };
}
