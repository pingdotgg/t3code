import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentPullRequestEntry } from "@t3tools/client-runtime/pull-request-list-merge";
import { allowedPullRequestMergeMethods } from "@t3tools/client-runtime/pull-request-actions";
import type { PullRequestAction, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { msg, useGT, useMessages, select } from "gt-react";
import { createContext, use, type ReactNode } from "react";
import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";

import { useShortcutModifierState } from "~/shortcutModifierState";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useUiStateStore } from "~/uiStateStore";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { resolvePullRequestMergeMethod } from "./pullRequestDetail.logic";
import { PullRequestGlyph } from "./pullRequestIcons";
import { pullRequestQuickActions } from "./pullRequestList.logic";
import {
  usePullRequestActionRunner,
  usePullRequestDefaultMergeMethodResolver,
} from "./usePullRequestActions";

import { changeRequestTermKind } from "./changeRequestTerm";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type PullRequestSpeedActionEntry = Pick<
  EnvironmentPullRequestEntry,
  "environmentId" | "projectId" | "host" | "repository" | "number" | "state" | "isDraft"
> & { readonly stack?: object | undefined };

export interface PullRequestSpeedActionResult<Entry = EnvironmentPullRequestEntry> {
  readonly entry: Entry;
  readonly action: PullRequestAction;
  readonly reply?: PullRequestSummary | undefined;
}

export function PullRequestSpeedActions<Entry extends PullRequestSpeedActionEntry>({
  entry,
  hostActions,
  terminology,
  onActed,
  closing = false,
  sweeping = false,
  onCloseSweepStart,
}: {
  entry: Entry;
  hostActions: ReadonlySet<PullRequestAction>;
  terminology: ChangeRequestTerminology;
  onActed?: (result: PullRequestSpeedActionResult<Entry>) => void;
  closing?: boolean;
  sweeping?: boolean;
  onCloseSweepStart?: (entry: Entry, event: PointerEvent) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const canWrite = useAtomValue(
    pullRequestEnvironment.runAction.permissionAtom(entry.environmentId),
  );
  const resolveProjectDefault = usePullRequestDefaultMergeMethodResolver(
    entry.environmentId,
    entry.projectId,
  );
  const reference = {
    projectId: entry.projectId,
    host: entry.host,
    repository: entry.repository,
    number: entry.number,
  };
  const { actionPending, perform } = usePullRequestActionRunner({
    environmentId: entry.environmentId,
    reference,
    terminology,
    onSuccess: (action, reply) => onActed?.({ entry, action, reply }),
    resolveMergeMethod: (detail) => {
      const allowed = allowedPullRequestMergeMethods(detail);
      if (allowed.length === 0)
        throw new Error(resolve(msg("No merge method is available for this repository.")));
      return resolvePullRequestMergeMethod(
        allowed,
        null,
        resolveProjectDefault(),
        useUiStateStore.getState().pullRequestMergeMethod,
      );
    },
  });
  const actions = pullRequestQuickActions(entry, hostActions);
  const busy = actionPending || closing || sweeping;
  if (actions.length === 0) return null;
  return (
    <SpeedModeGroup
      busy={busy}
      pending={actionPending || closing}
      label={gt`Quick actions for ${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )} #${{ number: entry.number }}`}
    >
      {actions.map((action) => {
        const label = resolve(ACTIONS[action].label);
        const Icon = ACTIONS[action].Icon;
        const stackTooltip =
          action === "merge" && entry.stack !== undefined
            ? gt`Open this ${select(
                { term: changeRequestTermKind(terminology) },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )} to merge its stack`
            : undefined;
        return (
          <SharedTooltipTrigger
            key={action}
            render={
              <Button
                variant={action === "close" ? "destructive-outline" : "outline"}
                size="xs"
                disabled={!canWrite || busy}
                aria-disabled={stackTooltip !== undefined || undefined}
                aria-description={stackTooltip}
                aria-label={resolve(ACTIONS[action].numbered({ number: entry.number }))}
                onClick={stackTooltip === undefined ? () => void perform(action) : undefined}
                onPointerDown={(event) => {
                  if (action !== "close" || !event.isPrimary || event.button !== 0) return;
                  event.stopPropagation();
                  onCloseSweepStart?.(entry, event.nativeEvent);
                }}
              />
            }
            label={
              stackTooltip ??
              (action === "close" && onCloseSweepStart
                ? gt`Close immediately, or drag across rows to close several`
                : resolve(ACTIONS[action].immediate))
            }
          >
            {busy ? <Spinner size="xs" /> : <Icon aria-hidden className="size-3" />}
            {label}
          </SharedTooltipTrigger>
        );
      })}
    </SpeedModeGroup>
  );
}

/**
 * Whether Shift is held, as context rather than a row prop: a Shift press then re-renders each
 * row's action group, not the rows or their buttons, in one commit.
 */
export const PullRequestSpeedModeContext = createContext(false);

function isShiftOnly(event: Pick<MouseEvent, "shiftKey" | "metaKey" | "ctrlKey" | "altKey">) {
  return event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;
}

export function usePullRequestSpeedMode() {
  return isShiftOnly(useShortcutModifierState(true));
}

/** Tracks Shift for the quick actions below it. */
export function PullRequestSpeedModeProvider({ children }: { children: ReactNode }) {
  const speedMode = usePullRequestSpeedMode();
  return <PullRequestSpeedModeContext value={speedMode}>{children}</PullRequestSpeedModeContext>;
}

function SpeedModeGroup({
  busy,
  pending,
  label,
  children,
}: {
  busy: boolean;
  pending: boolean;
  label: string;
  children: ReactNode;
}) {
  const speedMode = use(PullRequestSpeedModeContext);
  return (
    <div
      className="shrink-0 items-center gap-1 pr-3"
      style={{ display: speedMode || busy ? "flex" : "none" }}
      role="group"
      aria-label={label}
      onPointerDownCapture={(event) => {
        if (!isShiftOnly(event)) event.stopPropagation();
      }}
      onClickCapture={(event) => {
        // Keyboard and assistive clicks have no pointer click count.
        if (event.detail > 0 && !isShiftOnly(event)) event.stopPropagation();
      }}
      data-pull-request-action-pending={pending}
    >
      {children}
    </div>
  );
}

const ACTIONS = {
  close: {
    label: msg({ context: "verb, close a pull request" })`Close`,
    numbered: ({ number }: { number: number }) => msg`Close #${{ number }}`,
    immediate: msg("Close immediately"),
    Icon: PullRequestGlyph.closed,
  },
  merge: {
    label: msg({ context: "verb, merge a pull request" })`Merge`,
    numbered: ({ number }: { number: number }) => msg`Merge #${{ number }}`,
    immediate: msg("Merge immediately"),
    Icon: PullRequestGlyph.merged,
  },
  ready: {
    label: msg("Ready for review"),
    numbered: ({ number }: { number: number }) => msg`Ready for review #${{ number }}`,
    immediate: msg("Ready for review immediately"),
    Icon: PullRequestGlyph.pullRequest,
  },
  reopen: {
    label: msg("Reopen"),
    numbered: ({ number }: { number: number }) => msg`Reopen #${{ number }}`,
    immediate: msg("Reopen immediately"),
    Icon: PullRequestGlyph.reopen,
  },
} as const;
