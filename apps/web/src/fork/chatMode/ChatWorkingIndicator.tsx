import type { EnvironmentId, isChatThread } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { tickTextContent } from "../../lib/tickTextContent";
import { isChatServerThread } from "./chatPresentation";
import {
  chatWorkingReservePx,
  type IndicatorRun,
  type IndicatorRuntime,
  scrollToEndBottom,
  showsWorkingIndicator,
  workingForText,
} from "./chatWorkingIndicator.logic";

export function resolveChatModeOverlay(input: {
  readonly isServerThread: boolean;
  readonly isChatDraft?: boolean;
  readonly projectionThread: Parameters<typeof isChatThread>[0];
  readonly shellSource: Parameters<typeof isChatThread>[0];
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly localSendPending: boolean;
  readonly activityRun: IndicatorRun | null;
  readonly runtime: IndicatorRuntime | null;
  readonly startedAt: string | null;
  readonly composerInset: number;
  readonly scrollToEndClearance: number;
}) {
  const active = isChatServerThread(input) || input.isChatDraft === true;
  const reserve = chatWorkingReservePx(active);
  return {
    active,
    timelineInset: input.composerInset + reserve,
    scrollToEndBottom: scrollToEndBottom(input.scrollToEndClearance, input.composerInset, reserve),
    indicator: active ? (
      <ChatWorkingIndicator
        chatMode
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

const WorkingIndicatorLayer = memo(function WorkingIndicatorLayer(props: {
  readonly startedAt: string | null;
  readonly environmentId: EnvironmentId;
  readonly composerInset: number;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { startedAt, environmentId } = props;
  const formatWorkingFor = (duration: string) => gt`Working for ${{ duration }}`;
  return (
    <div
      data-chat-working-indicator="true"
      className="chat-composer-lane pointer-events-none absolute inset-x-0 z-10"
      style={{ bottom: props.composerInset + 2 }}
    >
      <div className="mx-auto w-full max-w-(--chat-content-max-width)">
        <div className="flex h-6 w-fit items-baseline rounded-md bg-background px-1 text-sm leading-relaxed text-muted-foreground tabular-nums">
          {startedAt === null ? (
            <T>Working…</T>
          ) : (
            <span
              ref={tickTextContent(
                (nowMs) =>
                  workingForText(startedAt, environmentId, nowMs, formatWorkingFor, resolve),
                true,
              )}
            />
          )}
        </div>
      </div>
    </div>
  );
});
