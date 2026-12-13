import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type OrchestrationV2ProviderFailureClass,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";
import { useId, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  dismissProviderStatusBannerForSession,
  getProviderStatusBannerVariant,
  getProviderStatusReason,
  ProviderStatusBanner,
} from "./ProviderStatusBanner";
import {
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerMessage,
  getThreadErrorBannerVariant,
  ThreadErrorBanner,
} from "./ThreadErrorBanner";

/**
 * Provider and thread warnings. A thread with a header shows them behind one control beside its
 * title; an embedded pane has no header, so it pins them above the timeline instead. The dismiss
 * handlers are built here from plain values, so a ChatView render that changes neither warning
 * leaves both cached.
 */
export function ChatBannerLane(props: {
  placement: "lane" | "header";
  environmentId: EnvironmentId;
  providerStatus: ServerProvider | null;
  providerStatusDismissalKey: string | null;
  onOpenProviderSetup: (instanceId: ProviderInstanceId) => void;
  threadId: ThreadId;
  threadError: string | null;
  threadErrorClass: OrchestrationV2ProviderFailureClass | null;
  threadErrorCode: string | null;
  threadErrorBannerKey: string | null;
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  setThreadErrorBannerDismissTick: Dispatch<SetStateAction<number>>;
}) {
  const {
    placement,
    providerStatus,
    providerStatusDismissalKey,
    onOpenProviderSetup,
    threadId,
    threadError,
    threadErrorClass,
    threadErrorCode,
    threadErrorBannerKey,
    setThreadError,
    setThreadErrorBannerDismissTick,
  } = props;
  const layout = placement === "lane" ? "lane" : "popover";
  const banners = (
    <>
      <ProviderStatusBanner
        environmentId={props.environmentId}
        status={providerStatus}
        onDismiss={() => dismissProviderStatusBannerForSession(providerStatusDismissalKey)}
        onOpenProviderSetup={onOpenProviderSetup}
        layout={layout}
      />
      <ThreadErrorBanner
        error={threadError}
        errorClass={threadErrorClass}
        errorCode={threadErrorCode}
        layout={layout}
        onDismiss={() => {
          setThreadError(threadId, null);
          dismissThreadErrorBannerForSession(threadErrorBannerKey);
          setThreadErrorBannerDismissTick((tick) => tick + 1);
        }}
      />
    </>
  );
  if (placement === "lane") {
    return (
      <div className="chat-banner-lane pointer-events-none absolute top-0 z-30 flex flex-col">
        {banners}
      </div>
    );
  }
  return (
    <ChatWarningsControl
      environmentId={props.environmentId}
      providerStatus={providerStatus}
      threadError={threadError}
      threadErrorClass={threadErrorClass}
      threadErrorCode={threadErrorCode}
    >
      {banners}
    </ChatWarningsControl>
  );
}

function ChatWarningsControl(props: {
  environmentId: EnvironmentId;
  providerStatus: ServerProvider | null;
  threadError: string | null;
  threadErrorClass: OrchestrationV2ProviderFailureClass | null;
  threadErrorCode: string | null;
  children: ReactNode;
}) {
  const { providerStatus, threadError, threadErrorClass, threadErrorCode } = props;
  const gt = useGT();
  const messages = useMessages();
  const reasonsId = useId();
  const canManageProviders = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const variants = [
    providerStatus ? getProviderStatusBannerVariant(providerStatus, canManageProviders) : null,
    threadError ? getThreadErrorBannerVariant(threadErrorClass, threadErrorCode) : null,
  ];
  if (providerStatus === null && threadError === null) return null;
  const severity = variants.includes("error")
    ? "error"
    : variants.includes("warning")
      ? "warning"
      : "notice";
  const chatGptLimit =
    threadErrorCode === CHATGPT_USAGE_LIMIT_CODE ||
    threadErrorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const reasons = [
    providerStatus ? getProviderStatusReason(providerStatus, messages) : null,
    threadError
      ? chatGptLimit
        ? gt`ChatGPT usage limit reached`
        : getThreadErrorBannerMessage(threadError)
      : null,
  ].filter((reason) => reason !== null);
  const label =
    severity === "error"
      ? gt`Show errors`
      : severity === "warning"
        ? gt`Show warnings`
        : gt`Show notices`;
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={label}
                aria-describedby={reasonsId}
                data-chat-warnings={severity}
                className="ms-1 shrink-0"
              />
            }
          />
        }
        label={
          <div className="flex max-w-80 flex-col gap-1">
            {reasons.map((reason) => (
              <p key={reason} className="line-clamp-3 whitespace-pre-wrap">
                {reason}
              </p>
            ))}
          </div>
        }
      >
        {severity === "error" ? (
          <CircleAlertIcon className="text-error" />
        ) : severity === "warning" ? (
          <TriangleAlertIcon className="text-warning-foreground" />
        ) : (
          <InfoIcon className="text-muted-foreground" />
        )}
      </SharedTooltipTrigger>
      {/* Errors used to announce as alerts over the timeline; the live region keeps that. */}
      <span
        id={reasonsId}
        className="sr-only"
        aria-live={severity === "error" ? "assertive" : "polite"}
      >
        {reasons.join("\n")}
      </span>
      <PopoverPopup align="start" padding="compact" width="lg">
        <div className="-mx-1 flex max-h-[min(32rem,calc(var(--available-height)-1rem))] flex-col gap-2 overflow-y-auto px-1">
          {props.children}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
