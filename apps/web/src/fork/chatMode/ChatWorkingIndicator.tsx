import type { EnvironmentId, isChatThread } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { tickTextContent } from "../../lib/tickTextContent";
import { isChatServerThread, resolveChatPresentationPolicy } from "./chatPresentation";
import {
  chatWorkingReservePx,
  type IndicatorRun,
  type IndicatorRuntime,
  scrollToEndBottom,
  showsWorkingIndicator,
  workingDurationText,
} from "./chatWorkingIndicator.logic";
import { useIsChatDraft } from "./classicDraft";

export function useChatSurface(input: {
  readonly isServerThread: boolean;
  readonly draftId: string | null;
  readonly projectionThread: Parameters<typeof isChatThread>[0];
  readonly shellSource: Parameters<typeof isChatThread>[0];
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly localSendPending: boolean;
  readonly draftHero: boolean;
  readonly activityRun: IndicatorRun | null;
  readonly runtime: IndicatorRuntime | null;
  readonly startedAt: string | null;
  readonly composerInset: number;
  readonly scrollToEndClearance: number;
}) {
  const isChatDraft = useIsChatDraft(input.isServerThread ? null : input.draftId);
  const active = isChatServerThread(input) || isChatDraft;
  const policy = resolveChatPresentationPolicy(active);
  const reserve = chatWorkingReservePx(active, input.draftHero);
  return {
    active,
    policy,
    timelineInset: input.composerInset + reserve,
    scrollToEndBottom: scrollToEndBottom(input.scrollToEndClearance, input.composerInset, reserve),
    indicator:
      active && !input.draftHero ? (
        <ChatWorkingIndicator
          chatMode
          draftHero={input.draftHero}
          environmentId={input.environmentId}
          working={input.working}
          localSendPending={input.localSendPending}
          activityRun={input.activityRun}
          runtime={input.runtime}
          startedAt={input.startedAt}
          composerInset={input.composerInset}
        />
      ) : null,
  };
}

export function ChatWorkingIndicator(props: {
  readonly chatMode: boolean;
  readonly draftHero?: boolean;
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly localSendPending: boolean;
  readonly activityRun: IndicatorRun | null;
  readonly runtime: IndicatorRuntime | null;
  readonly startedAt: string | null;
  readonly composerInset: number;
}) {
  if (!showsWorkingIndicator(props)) return null;
  return (
    <WorkingIndicatorLayer
      startedAt={props.startedAt}
      environmentId={props.environmentId}
      composerInset={props.composerInset}
    />
  );
}

function WorkingTimer(props: {
  readonly startedAt: string;
  readonly environmentId: EnvironmentId;
}) {
  const resolve = useMessages();
  const { startedAt, environmentId } = props;
  return (
    <span
      ref={tickTextContent(
        (nowMs) => workingDurationText(startedAt, environmentId, nowMs, resolve),
        true,
      )}
    />
  );
}

const WorkingIndicatorLayer = memo(function WorkingIndicatorLayer(props: {
  readonly startedAt: string | null;
  readonly environmentId: EnvironmentId;
  readonly composerInset: number;
}) {
  const gt = useGT();
  const { startedAt, environmentId } = props;
  return (
    <div
      data-chat-working-indicator="true"
      className="chat-composer-lane pointer-events-none absolute inset-x-0 z-10"
      style={{ bottom: props.composerInset + 2 }}
    >
      <div className="mx-auto w-full max-w-(--chat-content-max-width)">
        <div className="h-6 w-fit rounded-md bg-background px-1 text-sm leading-6 text-muted-foreground tabular-nums">
          {startedAt === null ? (
            gt`Working…`
          ) : (
            <T>
              Working for <WorkingTimer startedAt={startedAt} environmentId={environmentId} />
            </T>
          )}
        </div>
      </div>
    </div>
  );
});
