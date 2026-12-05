import { msg, T } from "gt-react";
import { AlertCircleIcon, LoaderCircleIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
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

export interface SandboxDispatchState {
  readonly phase: SandboxDispatchPhase;
  readonly stageLabel: string;
  readonly sandboxName: string | null;
  readonly logs: ReadonlyArray<string>;
  readonly error: string | null;
  readonly hasQueuedPrompt: boolean;
  readonly authRequest: ProviderSignInRequest | null;
}

export const IDLE_SANDBOX_DISPATCH_STATE: SandboxDispatchState = {
  phase: "idle",
  stageLabel: "",
  sandboxName: null,
  logs: [],
  error: null,
  hasQueuedPrompt: false,
  authRequest: null,
};

export function sandboxSetupBannerItem(
  state: SandboxDispatchState,
  handlers: {
    readonly onCancel: () => void;
    readonly onDismiss: () => void;
    readonly onOpenSignIn?: (() => void) | undefined;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  if (state.phase === "idle") {
    return null;
  }

  const isError = state.phase === "error";
  const logsChild =
    state.logs.length > 0 ? (
      <ComposerBanner.Body className="pe-2 pt-0.5 pb-1.5">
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
      ...(logsChild ? { children: logsChild } : {}),
      dismissLabel: resolve(msg("Dismiss sandbox error")),
      onDismiss: handlers.onDismiss,
    };
  }

  const stageDescription = state.stageLabel || resolve(msg("Preparing remote environment…"));
  const description =
    state.hasQueuedPrompt && state.phase !== "dispatching"
      ? resolve(
          msg`${{ stage: stageDescription }} · Prompt queued, will send automatically once ready.`,
        )
      : stageDescription;

  return {
    id: "sandbox-setup",
    group: "environment",
    variant: "info",
    icon: <LoaderCircleIcon className="animate-spin" />,
    title: state.sandboxName
      ? resolve(msg`Sandbox · ${{ sandbox: state.sandboxName }}`)
      : resolve(msg("Starting sandbox")),
    description,
    ...(logsChild ? { children: logsChild } : {}),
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
