// Links the pill's live voice session to the Tandem agent. A handoff's reply returns to the live
// model as the tool result, so it is spoken once. Usage reports carry counts only, never audio or
// transcripts.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TruSphereVoiceSessionGrant,
  TruSphereVoiceUsageInput,
} from "@t3tools/contracts/tandemVoice";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type * as TruSphereVoiceClient from "./TruSphereVoiceClient.ts";

/** The pill's mic went on, or its provider asked for a new connection (`resumptionHandle`). */
export const HelperLiveStart = Schema.Struct({
  event: Schema.Literal("live-start"),
  resumptionHandle: Schema.optional(Schema.String),
});
/** The live model passed on a request; `callId` waits for the agent's answer. */
export const HelperLiveHandoff = Schema.Struct({
  event: Schema.Literal("live-handoff"),
  callId: Schema.String,
  request: Schema.String,
  verbatim: Schema.String,
  generation: Schema.optional(Schema.Int),
  interrupt: Schema.optional(Schema.Boolean),
  sentAt: Schema.optional(Schema.Number),
});
/** A connection closed, with what it used. */
export const HelperLiveUsage = Schema.Struct({
  event: Schema.Literal("live-usage"),
  sessionId: Schema.String,
  ...TruSphereVoiceUsageInput.fields,
});
export type LiveVoiceEvent =
  | { readonly kind: "start"; readonly resumptionHandle?: string }
  | {
      readonly kind: "usage";
      readonly sessionId: string;
      readonly usage: TruSphereVoiceUsageInput;
    };

const MAX_SPOKEN_SUMMARY_CHARS = 240;

export interface PendingLiveHandoff {
  readonly callId: string;
  readonly threadId: ThreadId;
}

export interface LiveVoiceBridgeState {
  readonly activeSessionId: string | null;
  readonly activeProvider: string | null;
  readonly pendingHandoffs: ReadonlyArray<PendingLiveHandoff>;
}

const EMPTY_STATE: LiveVoiceBridgeState = {
  activeSessionId: null,
  activeProvider: null,
  pendingHandoffs: [],
};

/** Condense an agent reply into 1-2 brief spoken sentences suitable for the live voice model. */
export function summarizeForLiveVoice(raw: string): string {
  const cleaned = raw
    .replaceAll(/```[\s\S]*?```/gu, " ")
    .replaceAll(/`([^`]+)`/gu, "$1")
    .replaceAll(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replaceAll(/\s+/gu, " ")
    .trim();
  if (cleaned === "") return "Done.";
  if (cleaned.length <= MAX_SPOKEN_SUMMARY_CHARS) return cleaned;
  const cut = cleaned.slice(0, MAX_SPOKEN_SUMMARY_CHARS);
  const sentenceEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (sentenceEnd >= 60) return cut.slice(0, sentenceEnd + 1).trim();
  const wordEnd = cut.lastIndexOf(" ");
  return `${(wordEnd >= 60 ? cut.slice(0, wordEnd) : cut).trim()}…`;
}

/** A handoff as the agent reads it: the user's own words first, then the live model's reading of them. */
export function formatLiveVoiceThreadPrompt(input: {
  readonly userVerbatim: string;
  readonly request: string;
}): string {
  const verbatim = input.userVerbatim.trim();
  const request = input.request.trim();
  const primary = verbatim !== "" ? verbatim : request;
  if (request !== "" && verbatim !== "" && request.toLowerCase() !== verbatim.toLowerCase()) {
    return `${primary}\n\n[Live voice summary: ${request}]`;
  }
  return primary;
}

export interface LiveVoiceBridge {
  readonly isActive: Effect.Effect<boolean>;
  readonly startSession: (
    provider: string,
    options?: { readonly model?: string; readonly resumptionHandle?: string },
  ) => Effect.Effect<TruSphereVoiceSessionGrant, TruSphereVoiceClient.TruSphereVoiceError>;
  readonly registerHandoff: (callId: string, threadId: ThreadId) => Effect.Effect<void>;
  /**
   * Resolves the oldest pending handoff for `threadId` with `rawText`, returning the `{ callId,
   * summary }` to send back to the live model — or `null` if no handoff is waiting on `threadId`.
   */
  readonly resolveHandoff: (
    threadId: ThreadId,
    rawText: string,
  ) => Effect.Effect<{ readonly callId: string; readonly summary: string } | null>;
  readonly reportUsage: (sessionId: string, usage: TruSphereVoiceUsageInput) => Effect.Effect<void>;
  readonly reset: Effect.Effect<void>;
}

export const makeLiveVoiceBridge = Effect.fn("LiveVoiceBridge.make")(function* (
  client: TruSphereVoiceClient.TruSphereVoiceClient["Service"],
) {
  const state = yield* Ref.make<LiveVoiceBridgeState>(EMPTY_STATE);

  const isActive = Ref.get(state).pipe(Effect.map((s) => s.activeSessionId !== null));

  const startSession: LiveVoiceBridge["startSession"] = Effect.fn("LiveVoiceBridge.startSession")(
    function* (provider, options) {
      const grant = yield* client.createSession({
        provider,
        ...(options?.model !== undefined ? { model: options.model } : {}),
        ...(options?.resumptionHandle !== undefined
          ? { resumptionHandle: options.resumptionHandle }
          : {}),
      });
      yield* Ref.update(state, (current) => ({
        activeSessionId: grant.sessionId,
        activeProvider: grant.provider,
        // Preserve pending handoffs across seamless goAway / sessionResumption reconnects.
        pendingHandoffs: options?.resumptionHandle !== undefined ? current.pendingHandoffs : [],
      }));
      return grant;
    },
  );

  const registerHandoff: LiveVoiceBridge["registerHandoff"] = (callId, threadId) =>
    Ref.update(state, (current) => ({
      ...current,
      pendingHandoffs: [
        ...current.pendingHandoffs.filter((h) => h.callId !== callId),
        { callId, threadId },
      ].slice(-16),
    }));

  const resolveHandoff: LiveVoiceBridge["resolveHandoff"] = (threadId, rawText) =>
    Ref.modify(state, (current) => {
      const index = current.pendingHandoffs.findIndex((h) => h.threadId === threadId);
      if (index === -1) return [null, current];
      const target = current.pendingHandoffs[index]!;
      const remaining = [
        ...current.pendingHandoffs.slice(0, index),
        ...current.pendingHandoffs.slice(index + 1),
      ];
      return [
        { callId: target.callId, summary: summarizeForLiveVoice(rawText) },
        { ...current, pendingHandoffs: remaining },
      ];
    });

  const reportUsage: LiveVoiceBridge["reportUsage"] = Effect.fn("LiveVoiceBridge.reportUsage")(
    function* (sessionId, usage) {
      if (usage.closed) {
        yield* Ref.update(state, (current) =>
          current.activeSessionId === sessionId ? EMPTY_STATE : current,
        );
      }
      if (sessionId.trim() !== "") {
        yield* client.reportUsage(sessionId, usage).pipe(Effect.asVoid);
      }
    },
  );

  const reset = Ref.set(state, EMPTY_STATE);

  const bridge: LiveVoiceBridge = {
    isActive,
    startSession,
    registerHandoff,
    resolveHandoff,
    reportUsage,
    reset,
  };
  return bridge;
});
