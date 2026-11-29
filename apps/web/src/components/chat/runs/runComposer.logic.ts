import type {
  RunMessageDraft,
  RunStatus,
  RunsAvailability,
} from "@t3tools/client-runtime/runs/presentation";
import {
  PluginCardError,
  type PluginRun,
  type PluginRunMessageReason,
  type PluginRunMessageRefusal,
  type PluginRunRole,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { filterTerminalContextsWithText } from "~/lib/terminalContext";
import { randomUUID } from "~/lib/utils";

const isPluginCardError = Schema.is(PluginCardError);

export type RunComposerHint =
  | "blocked"
  | Exclude<PluginRunMessageRefusal, "empty">
  | "stuck"
  | "file"
  | "flattened"
  | "driver-bypass";

/** The one footer hint a run draft shows, most urgent first. */
export function runComposerHint(input: {
  readonly draft: RunMessageDraft;
  readonly blockedReason: string | null;
  readonly stuckRecipient: boolean;
}): RunComposerHint | null {
  const { draft } = input;
  if (input.blockedReason !== null) return "blocked";
  if (draft.refusal !== null && draft.refusal !== "empty") return draft.refusal;
  if (input.stuckRecipient) return "stuck";
  if (draft.refusal === null) {
    if (draft.delivery.kind === "file") return "file";
    if (draft.delivery.flattened) return "flattened";
  }
  return draft.driverBypassesSupervisor ? "driver-bypass" : null;
}

export function runComposerHintBlocksSend(hint: RunComposerHint | null): boolean {
  return hint !== null && hint !== "file" && hint !== "flattened" && hint !== "driver-bypass";
}

export type RunComposerBlock =
  | { readonly kind: "offline"; readonly lastSeenAt: string | null }
  | { readonly kind: "closed" }
  | { readonly kind: "steering-unavailable"; readonly reason: PluginRunMessageReason | null }
  | { readonly kind: "dp-missing" | "dp-incompatible" | "dp-failed" | "claude-signed-out" };

/** Closed outranks offline: no verb reopens a pair, so the last snapshot's closure still holds. */
export function runComposerBlock(input: {
  readonly status: RunStatus;
  readonly availability: RunsAvailability;
  readonly run: PluginRun;
}): RunComposerBlock | null {
  const { status, availability, run } = input;
  if (run.state === "closed" || run.done || status.kind === "closed" || status.kind === "done") {
    return { kind: "closed" };
  }
  if (status.kind === "offline") return { kind: "offline", lastSeenAt: status.lastSeenAt };
  if (availability.kind === "unsupported") return { kind: "steering-unavailable", reason: null };
  if (availability.kind === "unavailable") return { kind: availability.reason };
  if (!availability.steering) {
    return { kind: "steering-unavailable", reason: availability.steeringReason };
  }
  return null;
}

interface RunDraftAttachment<TFile> {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly file: TFile;
}

export interface RunSendDraft {
  readonly prompt: string;
  readonly images: ReadonlyArray<RunDraftAttachment<File>>;
  readonly files: ReadonlyArray<RunDraftAttachment<File | null>>;
  readonly terminalContexts: ReadonlyArray<{ readonly text: string }>;
  readonly previewAnnotations: ReadonlyArray<unknown>;
  readonly reviewComments: ReadonlyArray<unknown>;
  readonly threadContexts: ReadonlyArray<unknown>;
  readonly environmentContexts: ReadonlyArray<unknown>;
  readonly slackContexts: ReadonlyArray<unknown>;
  readonly replyTo: unknown;
}

export interface RunSendAttachment {
  readonly fileName: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly file: File;
}

export type RunSendPayload =
  | { readonly kind: "refused"; readonly reason: "reattach" | "unsupported-context" }
  | {
      readonly kind: "send";
      readonly text: string;
      readonly attachments: ReadonlyArray<RunSendAttachment>;
    };

/** A run session reads only text and files, so anything else in the draft is refused. */
export function runSendPayload(draft: RunSendDraft): RunSendPayload {
  const attachments: RunSendAttachment[] = [];
  for (const attachment of [...draft.images, ...draft.files]) {
    if (attachment.file === null) return { kind: "refused", reason: "reattach" };
    attachments.push({
      fileName: attachment.name,
      mediaType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      file: attachment.file,
    });
  }
  if (
    filterTerminalContextsWithText(draft.terminalContexts).length > 0 ||
    draft.previewAnnotations.length > 0 ||
    draft.reviewComments.length > 0 ||
    draft.threadContexts.length > 0 ||
    draft.environmentContexts.length > 0 ||
    draft.slackContexts.length > 0 ||
    (draft.replyTo !== null && draft.replyTo !== undefined)
  ) {
    return { kind: "refused", reason: "unsupported-context" };
  }
  return { kind: "send", text: draft.prompt, attachments };
}

export function runDraftFingerprint(input: {
  readonly slug: string;
  readonly to: PluginRunRole;
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly fileName: string; readonly sizeBytes: number }>;
}): string {
  return JSON.stringify([
    input.slug,
    input.to,
    input.text,
    input.attachments.map((attachment) => [attachment.fileName, attachment.sizeBytes]),
  ]);
}

export interface RunClientRequest {
  readonly id: string;
  readonly fingerprint: string;
}

/**
 * `previous` is kept only after an unknown outcome, so resending the same draft reuses its id
 * and the server folds the retry into the first message instead of queueing a second.
 */
export function nextClientRequestId(
  previous: RunClientRequest | null,
  fingerprint: string,
  makeId: () => string = randomUUID,
): RunClientRequest {
  if (previous !== null && previous.fingerprint === fingerprint) return previous;
  return { id: makeId(), fingerprint };
}

export type RunSendOutcome =
  | { readonly kind: "queued" }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "unknown" };

export function runSendOutcome(
  failure: { readonly interrupted: boolean; readonly error: unknown } | null,
): RunSendOutcome {
  if (failure === null) return { kind: "queued" };
  if (!failure.interrupted && isPluginCardError(failure.error)) {
    return { kind: "refused", message: failure.error.message };
  }
  return { kind: "unknown" };
}

interface DraftIdentity {
  readonly prompt: string;
  readonly images: ReadonlyArray<{ readonly id: string }>;
  readonly files: ReadonlyArray<{ readonly id: string }>;
}

const sameIds = (
  left: ReadonlyArray<{ readonly id: string }>,
  right: ReadonlyArray<{ readonly id: string }>,
) => left.length === right.length && left.every((item, index) => item.id === right[index]?.id);

export function runDraftUnchanged(sent: DraftIdentity, live: DraftIdentity | null): boolean {
  return (
    live !== null &&
    live.prompt === sent.prompt &&
    sameIds(live.images, sent.images) &&
    sameIds(live.files, sent.files)
  );
}
