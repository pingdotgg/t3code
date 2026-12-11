import { useAtomValue } from "@effect/atom-react";
import {
  crossReviewStatus,
  latestCrossReviewLoop,
  type CrossReviewTone,
} from "@t3tools/client-runtime/cross-review";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { CrossReviewLoop, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useLocale, useMessages } from "gt-react";
import { ScanSearchIcon, ShieldCheckIcon } from "lucide-react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { canCrossReviewAtom, openCrossReviewDialog } from "~/state/crossReview";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerVariant } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const VARIANTS: Record<CrossReviewTone, ComposerBannerVariant> = {
  working: "default",
  attention: "info",
  done: "success",
  problem: "warning",
};

const DISMISSED_KEEP = 20;
const DismissedLoops = Schema.Array(Schema.String);

/** The thread's cross-reviews, newest last, or null where the environment runs none. */
export function useCrossReviewLoops(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<CrossReviewLoop> | null {
  const available = useAtomValue(
    canCrossReviewAtom(threadRef?.environmentId ?? ("" as ScopedThreadRef["environmentId"])),
  );
  return useEnvironmentQuery(
    threadRef !== null && available
      ? serverEnvironment.crossReviewLoops({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  ).data;
}

/** The thread's latest cross-review: what it is doing, what it waits on you for, how it ended. */
export function useCrossReviewBannerItem(
  threadRef: ScopedThreadRef | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const loop = latestCrossReviewLoop(useCrossReviewLoops(threadRef));
  const canOperate = useAtomValue(
    serverEnvironment.respondToCrossReview.permissionAtom(threadRef?.environmentId ?? null),
  );
  const [dismissed, setDismissed] = useLocalStorage(
    `t3code:cross-review-dismissed:${threadRef?.environmentId ?? ""}`,
    [],
    DismissedLoops,
  );
  const stop = useAtomCommand(serverEnvironment.stopCrossReview, { reportFailure: false });
  const respond = useAtomCommand(serverEnvironment.respondToCrossReview, {
    reportFailure: false,
  });
  if (threadRef === null || loop === null) return null;
  if (loop.phase === "finished" && dismissed.includes(loop.id)) return null;

  const status = crossReviewStatus(loop, locale, m);
  const round = loop.rounds.at(-1)?.number ?? 1;
  const reportFailure = (title: string) => (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        ...(error instanceof Error ? { description: error.message } : {}),
      }),
    );
  };
  const answer = (action: "send" | "next_round" | "finish") =>
    void respond({
      environmentId: threadRef.environmentId,
      input: { loopId: loop.id, round, action },
    }).then(reportFailure(gt`Could not update the cross-review`));
  const action = (label: string, onClick: () => void) => (
    <Button key={label} size="xs" variant="ghost" onClick={onClick}>
      {label}
    </Button>
  );

  const details = () => openCrossReviewDialog({ view: "details", threadRef, loopId: loop.id });
  const operate = !canOperate
    ? []
    : loop.phase === "awaiting_send"
      ? [action(gt`Send all`, () => answer("send"))]
      : loop.phase === "awaiting_next_round"
        ? [
            action(gt`Review again`, () => answer("next_round")),
            action(gt`Finish`, () => answer("finish")),
          ]
        : loop.phase === "finished"
          ? []
          : [
              action(
                gt`Stop`,
                () =>
                  void stop({
                    environmentId: threadRef.environmentId,
                    input: { loopId: loop.id },
                  }).then(reportFailure(gt`Could not stop the cross-review`)),
              ),
            ];
  const actions = [
    action(
      canOperate && loop.phase === "awaiting_send" ? gt`Choose findings` : gt`Details`,
      details,
    ),
    ...operate,
  ];

  return {
    id: `cross-review:${loop.id}:${loop.phase}`,
    variant: VARIANTS[status.tone],
    icon: loop.config.scope === "project" ? <ShieldCheckIcon /> : <ScanSearchIcon />,
    title: status.title,
    ...(status.detail === null ? {} : { description: status.detail }),
    actions: <>{actions}</>,
    ...(loop.phase === "finished"
      ? {
          dismissLabel: gt`Dismiss`,
          onDismiss: () => setDismissed((current) => [...current, loop.id].slice(-DISMISSED_KEEP)),
        }
      : {}),
  };
}
