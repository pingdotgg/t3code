import {
  DEFAULT_RUN_RECIPIENT,
  replyQuote,
  runMessageDraft,
  type RunStatus,
  type RunsAvailability,
} from "@t3tools/client-runtime/runs/presentation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PluginRun, PluginRunRole } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import {
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { runsAtoms } from "~/rpc/runs";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatRelativeTime } from "~/timestampFormat";
import type { ChatComposerProps } from "../ChatComposer";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useRunNowMinute } from "./runCopy";
import {
  nextClientRequestId,
  type RunClientRequest,
  type RunComposerBlock,
  runComposerBlock,
  runDraftFingerprint,
  runDraftUnchanged,
  runSendOutcome,
  runSendPayload,
  type RunSendPayload,
} from "./runComposer.logic";

/** @public */
export interface RunComposerSteering {
  readonly recipient: PluginRunRole;
  readonly onRecipientChange: (recipient: PluginRunRole) => void;
  readonly blockedReason: string | null;
  readonly placeholder: string;
  /** A stuck message to this recipient blocks later ones until its session restarts. */
  readonly stuckRecipient: boolean;
  readonly sending: boolean;
}

interface RunComposer {
  readonly steering: RunComposerSteering;
  readonly onSend: ChatComposerProps["onSend"];
  readonly setRecipient: (recipient: PluginRunRole) => void;
  readonly prefillReply: (question: string) => void;
}

/**
 * Steers a run from the composer: who the message goes to, why it cannot go, and a send that
 * queues it through the run's own command instead of starting a turn on the thread.
 * @public
 */
export function useRunComposer(input: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun;
  readonly status: RunStatus;
  readonly availability: RunsAvailability;
  readonly environmentLabel: string;
  readonly draftTarget: ComposerThreadTarget;
}): RunComposer;
/** Without a run it returns null and starts no clock. */
export function useRunComposer(input: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun | null;
  readonly status: RunStatus | null;
  readonly availability: RunsAvailability;
  readonly environmentLabel: string;
  readonly draftTarget: ComposerThreadTarget;
}): RunComposer | null;
export function useRunComposer(input: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun | null;
  readonly status: RunStatus | null;
  readonly availability: RunsAvailability;
  readonly environmentLabel: string;
  readonly draftTarget: ComposerThreadTarget;
}): RunComposer | null {
  const { environmentId, run, status, availability, environmentLabel, draftTarget } = input;
  const gt = useGT();
  const nowMinute = useRunNowMinute(run !== null);
  const sendRunMessage = useAtomCommand(runsAtoms.sendRunMessage, { reportFailure: false });
  const [chosen, setChosen] = useState<{ slug: string | null; recipient: PluginRunRole }>({
    slug: run?.slug ?? null,
    recipient: DEFAULT_RUN_RECIPIENT,
  });
  const recipient =
    run !== null && chosen.slug === run.slug ? chosen.recipient : DEFAULT_RUN_RECIPIENT;
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const unknownOutcomeRequestRef = useRef<RunClientRequest | null>(null);

  const blockText = (block: RunComposerBlock): string => {
    const environment = environmentLabel;
    switch (block.kind) {
      case "closed":
        return gt("This pair is closed");
      case "offline": {
        const ago =
          block.lastSeenAt === null
            ? null
            : formatRelativeTime(block.lastSeenAt, Date.parse(`${nowMinute}:00.000Z`));
        return ago === null
          ? gt("{environment} offline", { environment })
          : gt("{environment} offline · last seen {ago}", { environment, ago: ago.value });
      }
      case "dp-missing":
        return gt("Dispatch isn't installed on {environment}", { environment });
      case "dp-incompatible":
        return gt("Update dispatch on {environment} to steer this run", { environment });
      case "dp-failed":
        return gt("Couldn't check dispatch on {environment}", { environment });
      case "claude-signed-out":
        return gt("Sign in to Claude on {environment} to steer this run", { environment });
      case "steering-unavailable":
        switch (block.reason) {
          case "dp-missing":
            return gt("Dispatch isn't installed on {environment}", { environment });
          case "dp-incompatible":
            return gt("Update dispatch on {environment} to steer this run", { environment });
          case "terminal-unavailable":
            return gt("Terminal sessions aren't available on {environment}", { environment });
          case "tool-missing":
            return gt("Claude Code isn't installed on {environment}", { environment });
          default:
            return gt("Steering is unavailable on {environment}", { environment });
        }
    }
  };

  const block =
    run === null || status === null ? null : runComposerBlock({ status, availability, run });
  const blockedReason = block === null ? null : blockText(block);
  const stuckRecipient =
    run?.messages.some((message) => message.to === recipient && message.status === "stuck") ??
    false;
  const placeholder =
    blockedReason ??
    (recipient === "driver" ? gt("Message the driver") : gt("Message the supervisor"));

  const setRecipient = useStableCallback((next: PluginRunRole) => {
    if (run === null) return;
    setChosen({ slug: run.slug, recipient: next });
  });

  const warn = (title: string, description?: string) => {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title,
        ...(description === undefined ? {} : { description }),
      }),
    );
  };

  const send = async () => {
    if (run === null || sendingRef.current || blockedReason !== null || stuckRecipient) return;
    const draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    if (draft === null) return;
    const payload = runSendPayload(draft);
    if (payload.kind === "refused") {
      warn(
        payload.reason === "reattach"
          ? gt("Reattach the file to send it")
          : gt("Only text, images and files can be sent to a run"),
      );
      return;
    }
    const attachmentSizes = payload.attachments.map((attachment) => attachment.sizeBytes);
    if (!runMessageDraft({ text: payload.text, to: recipient, attachmentSizes }).sendable) return;

    const slug = run.slug;
    const request = nextClientRequestId(
      unknownOutcomeRequestRef.current,
      runDraftFingerprint({
        slug,
        to: recipient,
        text: payload.text,
        attachments: payload.attachments,
      }),
    );
    sendingRef.current = true;
    setSending(true);
    await deliver({ slug, to: recipient, draft, payload, requestId: request.id }).then(
      (outcome) => {
        unknownOutcomeRequestRef.current = outcome?.kind === "unknown" ? request : null;
      },
    );
    sendingRef.current = false;
    setSending(false);
  };

  const deliver = async (input: {
    readonly slug: string;
    readonly to: PluginRunRole;
    readonly draft: ComposerThreadDraftState;
    readonly payload: Extract<RunSendPayload, { kind: "send" }>;
    readonly requestId: string;
  }) => {
    const { slug, to, draft, payload } = input;
    const attachments = await Promise.all(
      payload.attachments.map(async ({ fileName, mediaType, file }) => ({
        fileName,
        mediaType,
        bytes: new Uint8Array(await file.arrayBuffer()),
      })),
    ).catch(() => null);
    if (attachments === null) {
      warn(gt("Reattach the file to send it"));
      return null;
    }
    const result = await sendRunMessage({
      environmentId,
      input: {
        slug,
        to,
        text: payload.text,
        ...(attachments.length > 0 ? { attachments } : {}),
        clientRequestId: input.requestId,
      },
    });
    const outcome = runSendOutcome(
      result._tag === "Success"
        ? null
        : {
            interrupted: isAtomCommandInterrupted(result),
            error: squashAtomCommandFailure(result),
          },
    );
    if (outcome.kind === "queued") {
      const store = useComposerDraftStore.getState();
      // Clear only what was sent; the user may have kept typing while it was in flight.
      if (runDraftUnchanged(draft, store.getComposerDraft(draftTarget))) {
        store.clearComposerContent(draftTarget);
      }
    } else if (outcome.kind === "refused") {
      warn(gt("Message not sent"), outcome.message);
    } else {
      warn(gt("Couldn't confirm the message was queued. Sending again won't duplicate it."));
    }
    return outcome;
  };

  const onSend = useStableCallback((event?: { preventDefault: () => void }) => {
    event?.preventDefault();
    void send();
  });

  const prefillReply = useStableCallback((question: string) => {
    if (run === null) return;
    setChosen({ slug: run.slug, recipient: "supervisor" });
    const store = useComposerDraftStore.getState();
    const existing = store.getComposerDraft(draftTarget)?.prompt ?? "";
    store.setPrompt(draftTarget, replyQuote(question) + existing);
  });

  if (run === null) return null;
  return {
    steering: {
      recipient,
      onRecipientChange: setRecipient,
      blockedReason,
      placeholder,
      stuckRecipient,
      sending,
    },
    onSend,
    setRecipient,
    prefillReply,
  };
}
