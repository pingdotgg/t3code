import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { LabServantEnvironmentStatus, LabServantJobStatus } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { CheckIcon, ServerCogIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { m } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** A failed LabServant call as a toast; a refusal's fixed message says what to do. */
export function reportLabServantFailure(
  title: string,
  result: AtomCommandResult<unknown, unknown>,
): void {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("An unexpected error occurred.")),
    }),
  );
}

/** The page has no browser of its own, so a site opens in the system browser. */
export function openLabServantUrl(url: string): void {
  void readLocalApi()
    ?.shell.openExternal(url)
    .catch(() =>
      toastManager.add(
        stackedThreadToast({ type: "error", title: m(msg("Unable to open link.")) }),
      ),
    );
}

export function LabServantRelativeTime({ value }: { readonly value: string }) {
  return formatRelativeTimeLabel(value, Date.parse(`${useNowMinute()}:00.000Z`));
}

export function LabServantEmpty({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ServerCogIcon />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
        {children}
      </Empty>
    </div>
  );
}

type Tone = "working" | "failed" | "done" | "quiet";

// The thread list's own colours, as workflow runs use them.
const TONE_CLASS: Record<Tone, string> = {
  working: "text-info-foreground",
  failed: "text-destructive",
  done: "text-success-foreground",
  quiet: "text-muted-foreground",
};

function StateWord({ tone, word }: { readonly tone: Tone; readonly word: string }) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1 text-xs font-medium whitespace-nowrap",
        TONE_CLASS[tone],
      )}
    >
      {tone === "working" ? (
        <span aria-hidden className="size-1.5 rounded-full bg-info" />
      ) : tone === "done" ? (
        <CheckIcon aria-hidden className="size-3" />
      ) : null}
      {word}
    </span>
  );
}

const JOB_STATE = {
  queued: { tone: "quiet", word: msg("Queued", { $context: "a LabServant job waits to start" }) },
  running: { tone: "working", word: msg("Running", { $context: "a LabServant job" }) },
  done: { tone: "done", word: msg("Done", { $context: "a LabServant job" }) },
  failed: { tone: "failed", word: msg("Failed", { $context: "a LabServant job" }) },
  cancelled: { tone: "quiet", word: msg("Stopped", { $context: "a LabServant job" }) },
} as const satisfies Record<LabServantJobStatus, { tone: Tone; word: string }>;

export function LabServantJobStateWord({ status }: { readonly status: LabServantJobStatus }) {
  const resolve = useMessages();
  const state = JOB_STATE[status];
  return <StateWord tone={state.tone} word={resolve(state.word)} />;
}

const ENVIRONMENT_STATE = {
  creating: { tone: "working", word: msg("Setting up", { $context: "a LabServant environment" }) },
  ready: { tone: "quiet", word: msg("Ready", { $context: "a LabServant environment" }) },
  failed: {
    tone: "failed",
    word: msg("Needs attention", { $context: "a LabServant environment" }),
  },
  removing: { tone: "working", word: msg("Removing", { $context: "a LabServant environment" }) },
} as const satisfies Record<LabServantEnvironmentStatus, { tone: Tone; word: string }>;

export function LabServantEnvironmentStateWord({
  status,
  busy,
}: {
  readonly status: LabServantEnvironmentStatus;
  /** A job runs in it. */
  readonly busy: boolean;
}) {
  const resolve = useMessages();
  if (status === "ready" && busy) {
    return (
      <StateWord
        tone="working"
        word={resolve(msg("Working", { $context: "a LabServant environment runs a job" }))}
      />
    );
  }
  const state = ENVIRONMENT_STATE[status];
  return <StateWord tone={state.tone} word={resolve(state.word)} />;
}
