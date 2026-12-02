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

/** Opens a site in the system browser, where no chat browser can show it. */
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

const STATUS_DOT = {
  creating: {
    dot: "bg-info",
    label: msg("Setting up", { $context: "a LabServant environment" }),
  },
  ready: {
    dot: "bg-success",
    label: msg("Ready", { $context: "a LabServant environment" }),
  },
  failed: {
    dot: "bg-destructive",
    label: msg("Needs attention", { $context: "a LabServant environment" }),
  },
  removing: {
    dot: "bg-warning",
    label: msg("Removing", { $context: "a LabServant environment" }),
  },
} as const satisfies Record<LabServantEnvironmentStatus, { dot: string; label: string }>;

const WORKING_LABEL = msg("Working", { $context: "a LabServant environment runs a job" });

export function LabServantStatusDot({
  status,
  busy,
}: {
  readonly status: LabServantEnvironmentStatus;
  /** A job runs in it. */
  readonly busy: boolean;
}) {
  const resolve = useMessages();
  const working = status === "ready" && busy;
  const dot = working ? "bg-info" : STATUS_DOT[status].dot;
  const label = resolve(working ? WORKING_LABEL : STATUS_DOT[status].label);
  return (
    <span className="inline-flex shrink-0 items-center">
      <span aria-hidden="true" className={cn("size-2 rounded-full", dot)} />
      <span className="sr-only">{label}</span>
    </span>
  );
}
