import { msg, part, plural, T } from "gt-react";
import { AlertCircleIcon, LoaderCircleIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ProviderSignInRequest } from "./ProviderSignInDialog";

export type SandboxDispatchPhase =
  | "idle"
  | "ensuring"
  | "connecting"
  | "opening_project"
  | "waiting_auth"
  | "dispatching"
  | "error";

export type SandboxDispatchMode = "new" | "existing" | "wake";

export interface SandboxDispatchState {
  readonly phase: SandboxDispatchPhase;
  readonly mode: SandboxDispatchMode | null;
  readonly stageLabel: string;
  readonly sandboxName: string | null;
  readonly logs: ReadonlyArray<string>;
  readonly error: string | null;
  readonly hasQueuedPrompt: boolean;
  readonly queuedPromptPreview: string | null;
  readonly queuedAttachmentCount: number;
  readonly authRequest: ProviderSignInRequest | null;
}

export const IDLE_SANDBOX_DISPATCH_STATE: SandboxDispatchState = {
  phase: "idle",
  mode: null,
  stageLabel: "",
  sandboxName: null,
  logs: [],
  error: null,
  hasQueuedPrompt: false,
  queuedPromptPreview: null,
  queuedAttachmentCount: 0,
  authRequest: null,
};

function resolveSandboxBannerTitle(state: SandboxDispatchState, resolve: MessageResolver): string {
  const sandbox = state.sandboxName;
  switch (state.phase) {
    case "ensuring":
      if (state.mode === "new") {
        return sandbox
          ? resolve(msg`Creating sandbox · ${{ sandbox }}`)
          : resolve(msg("Creating sandbox…"));
      }
      if (state.mode === "wake") {
        return sandbox
          ? resolve(msg`Waking sandbox · ${{ sandbox }}`)
          : resolve(msg("Waking sandbox…"));
      }
      return sandbox
        ? resolve(msg`Starting sandbox · ${{ sandbox }}`)
        : resolve(msg("Starting sandbox…"));
    case "connecting":
      return sandbox
        ? resolve(msg`Connecting to ${{ sandbox }}…`)
        : resolve(msg("Connecting to sandbox…"));
    case "opening_project":
      return sandbox
        ? resolve(msg`Opening workspace in ${{ sandbox }}…`)
        : resolve(msg("Opening sandbox workspace…"));
    case "waiting_auth":
      return sandbox
        ? resolve(msg`Sign in required · ${{ sandbox }}`)
        : resolve(msg("Sign in required"));
    case "dispatching":
      return sandbox
        ? resolve(msg`Sending to ${{ sandbox }}…`)
        : resolve(msg("Sending to sandbox…"));
    default:
      return sandbox ? resolve(msg`Sandbox · ${{ sandbox }}`) : resolve(msg("Starting sandbox"));
  }
}

export function sandboxSetupBannerItem(
  state: SandboxDispatchState,
  handlers: {
    readonly onCancel: () => void;
    readonly onDismiss: () => void;
    readonly onEditQueuedPrompt?: (() => void) | undefined;
    readonly onOpenSignIn?: (() => void) | undefined;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  if (state.phase === "idle") {
    return null;
  }

  const isError = state.phase === "error";
  const showQueuedPromptRow = !isError && state.hasQueuedPrompt;
  const canEditQueuedPrompt =
    Boolean(handlers.onEditQueuedPrompt) &&
    (state.phase === "ensuring" ||
      state.phase === "connecting" ||
      state.phase === "opening_project");
  const showLogs = state.logs.length > 0;

  const bodyChild =
    showQueuedPromptRow || showLogs ? (
      <ComposerBanner.Body className="flex flex-col gap-1.5 pe-2 pt-0.5 pb-1.5">
        {showQueuedPromptRow ? (
          <div
            data-testid="sandbox-queued-prompt"
            className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/55 px-2.5 py-1.5 text-xs"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Badge size="sm" variant="info">
                <T>Queued</T>
              </Badge>
              <span className="min-w-0 truncate text-foreground">
                {state.queuedPromptPreview || resolve(msg("Message queued"))}
              </span>
              {state.queuedAttachmentCount > 0 ? (
                <Badge size="sm" variant="outline">
                  {resolve(
                    msg`${plural(
                      { count: state.queuedAttachmentCount },
                      {
                        one: part`${{ count: state.queuedAttachmentCount }} file`,
                        other: part`${{ count: state.queuedAttachmentCount }} files`,
                      },
                    )}`,
                  )}
                </Badge>
              ) : null}
            </div>
            {canEditQueuedPrompt ? (
              <Button size="xs" variant="ghost" onClick={handlers.onEditQueuedPrompt}>
                <T>Edit</T>
              </Button>
            ) : null}
          </div>
        ) : null}
        {showLogs ? (
          <details className="group text-xs" open={isError}>
            <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
              {isError
                ? resolve(msg`Build & boot logs (${{ count: state.logs.length }})`)
                : resolve(msg`Live logs (${{ count: state.logs.length }})`)}
            </summary>
            <pre className="mt-1.5 max-h-36 overflow-y-auto whitespace-pre-wrap break-all rounded-md border border-border/50 bg-background/60 px-3 py-2 font-mono text-2xs leading-relaxed text-muted-foreground">
              {state.logs.join("\n")}
            </pre>
          </details>
        ) : null}
      </ComposerBanner.Body>
    ) : undefined;

  if (isError) {
    return {
      id: "sandbox-setup",
      group: "environment",
      variant: "error",
      icon: <AlertCircleIcon />,
      title: state.sandboxName
        ? resolve(msg`Sandbox failed (${{ sandbox: state.sandboxName }})`)
        : resolve(msg("Sandbox setup failed")),
      description: state.error ?? resolve(msg("Could not start or connect to the sandbox.")),
      ...(bodyChild ? { children: bodyChild } : {}),
      dismissLabel: resolve(msg("Dismiss sandbox error")),
      onDismiss: handlers.onDismiss,
    };
  }

  const stageDescription = state.stageLabel || resolve(msg("Preparing remote environment…"));

  return {
    id: "sandbox-setup",
    group: "environment",
    variant: "info",
    icon: <LoaderCircleIcon className="animate-spin" />,
    title: resolveSandboxBannerTitle(state, resolve),
    description: stageDescription,
    ...(bodyChild ? { children: bodyChild } : {}),
    actions: (
      <div className="flex items-center gap-1.5">
        {state.phase === "waiting_auth" && handlers.onOpenSignIn ? (
          <Button size="xs" variant="outline" onClick={handlers.onOpenSignIn}>
            <T>Sign in</T>
          </Button>
        ) : null}
        <Button size="xs" variant="ghost" onClick={handlers.onCancel}>
          <T>Cancel</T>
        </Button>
      </div>
    ),
  };
}
