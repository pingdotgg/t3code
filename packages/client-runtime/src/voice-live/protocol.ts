/** GPT-Live caps unsolicited context appends at 500 tokens (~1,800 chars stays safely below). */
const GPT_LIVE_MAX_APPEND_CHARS = 1_800;

const truncateForLiveAppend = (text: string): string =>
  text.length > GPT_LIVE_MAX_APPEND_CHARS
    ? `${text.slice(0, GPT_LIVE_MAX_APPEND_CHARS - 1)}…`
    : text;

export type GptLiveProtocolAction =
  | { readonly type: "started" }
  | {
      readonly type: "execute";
      readonly responseKey: string;
      readonly callId: string;
      readonly name: string;
      readonly argumentsJson: string;
    }
  | { readonly type: "send"; readonly event: Readonly<Record<string, unknown>> }
  | {
      readonly type: "transcript";
      readonly speaker: "user" | "assistant";
      readonly delta: string;
    }
  | { readonly type: "closed"; readonly reason: string }
  | { readonly type: "error"; readonly message: string };

interface ResponseCalls {
  key: string;
  delegation: string | undefined;
  readonly calls: Map<string, boolean>;
  completed: boolean;
  abandoned: boolean;
  continued: boolean;
}

interface FunctionCallItem {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
}

const COMPLETED_TYPES = new Set(["response.completed", "response.done"]);
const ABANDONED_TYPES = new Set(["response.failed", "response.cancelled", "response.incomplete"]);
const NO_DELEGATION = "\u0000none";
const MAX_TRACKED_EVENTS = 256;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const namedResponse = (nested: Record<string, unknown>): string | undefined =>
  asString(asRecord(nested.response)?.id) ?? asString(nested.response_id);

const takesCalls = (entry: ResponseCalls | undefined): entry is ResponseCalls =>
  entry !== undefined && !entry.continued && !entry.abandoned;

const isRunning = (entry: ResponseCalls | undefined): entry is ResponseCalls =>
  entry !== undefined && !entry.completed;

/**
 * Pure GPT-Live Responses-delegation protocol state machine.
 * Tracks response/delegation ids, deduplicates function calls by call_id, sends one
 * `function_call_output` per call (even on abandoned responses), and emits `response.create`
 * once all calls in a completed response have finished.
 */
export class GptLiveProtocol {
  private readonly responses = new Map<string, ResponseCalls>();
  private readonly responseByDelegation = new Map<string, string>();
  private readonly callResponses = new Map<string, ResponseCalls>();
  private readonly seenCalls = new Set<string>();
  private readonly sentContinuations = new Map<string, string>();
  private lastResponseId: string | undefined;
  private eventSeq = 0;

  private nextEventId(): string {
    this.eventSeq += 1;
    return `t3-voice-${this.eventSeq}`;
  }

  private entry(responseId: string): ResponseCalls {
    let entry = this.responses.get(responseId);
    if (entry === undefined) {
      entry = {
        key: responseId,
        delegation: undefined,
        calls: new Map(),
        completed: false,
        abandoned: false,
        continued: false,
      };
      this.responses.set(responseId, entry);
    }
    return entry;
  }

  private resolveResponseId(delegationKey: string): string {
    const pendingKey = `pending:${delegationKey}`;
    if (delegationKey === NO_DELEGATION) {
      for (const id of [this.responseByDelegation.get(NO_DELEGATION), this.lastResponseId]) {
        if (id !== undefined && isRunning(this.responses.get(id))) return id;
      }
    } else {
      const delegated = this.responseByDelegation.get(delegationKey);
      if (
        delegated !== undefined &&
        (!this.responses.has(delegated) || takesCalls(this.responses.get(delegated)))
      ) {
        return delegated;
      }
    }
    if (!takesCalls(this.responses.get(pendingKey))) this.responses.delete(pendingKey);
    return pendingKey;
  }

  private moveCalls(fromKey: string, toKey: string): ResponseCalls | undefined {
    const from = this.responses.get(fromKey);
    const to = this.responses.get(toKey);
    if (from === undefined || from === to) return to;
    if (!takesCalls(from)) {
      this.responses.delete(fromKey);
      return to;
    }
    if (to !== undefined && !takesCalls(to)) return to;
    this.responses.delete(fromKey);
    if (to === undefined) {
      from.key = toKey;
      this.responses.set(toKey, from);
      return from;
    }
    for (const [callId, done] of from.calls) {
      to.calls.set(callId, done);
      if (!done) this.callResponses.set(callId, to);
    }
    to.delegation ??= from.delegation;
    to.completed ||= from.completed;
    return to;
  }

  private adopt(delegationKey: string, responseId: string): ResponseCalls | undefined {
    if (!this.responses.has(responseId) || takesCalls(this.responses.get(responseId))) {
      this.responseByDelegation.set(delegationKey, responseId);
    }
    return this.moveCalls(`pending:${delegationKey}`, responseId);
  }

  private maybeContinue(entry: ResponseCalls): Array<GptLiveProtocolAction> {
    if (
      !entry.completed ||
      entry.continued ||
      entry.calls.size === 0 ||
      [...entry.calls.values()].some((done) => !done)
    ) {
      return [];
    }
    if (entry.abandoned) {
      this.forget(entry.key);
      return [];
    }
    entry.continued = true;
    const eventId = this.nextEventId();
    this.sentContinuations.set(eventId, entry.key);
    if (this.sentContinuations.size > MAX_TRACKED_EVENTS) {
      const oldest = this.sentContinuations.keys().next().value;
      if (oldest !== undefined) this.sentContinuations.delete(oldest);
    }
    // Prune completed response tracking so long-lived sessions stay bounded in memory.
    this.forget(entry.key);
    return [{ type: "send", event: { type: "response.create", event_id: eventId } }];
  }

  private newCall(item: Record<string, unknown> | undefined): FunctionCallItem | undefined {
    if (asString(item?.type) !== "function_call") return undefined;
    const callId = asString(item?.call_id);
    const name = asString(item?.name);
    if (callId === undefined || name === undefined || this.seenCalls.has(callId)) return undefined;
    this.seenCalls.add(callId);
    if (this.seenCalls.size > MAX_TRACKED_EVENTS) {
      const oldest = this.seenCalls.values().next().value;
      if (oldest !== undefined) this.seenCalls.delete(oldest);
    }
    return { callId, name, argumentsJson: asString(item?.arguments) ?? "{}" };
  }

  private execute(entry: ResponseCalls, found: FunctionCallItem): GptLiveProtocolAction {
    entry.calls.set(found.callId, false);
    this.callResponses.set(found.callId, entry);
    return { type: "execute", responseKey: entry.key, ...found };
  }

  private forget(responseKey: string) {
    const entry = this.responses.get(responseKey);
    for (const [key, candidate] of this.responses) {
      if (candidate === entry) this.responses.delete(key);
    }
    for (const [callId, candidate] of this.callResponses) {
      if (candidate === entry) this.callResponses.delete(callId);
    }
    for (const [delegation, responseId] of this.responseByDelegation) {
      if (responseId === responseKey) this.responseByDelegation.delete(delegation);
    }
    if (this.lastResponseId === responseKey) this.lastResponseId = undefined;
  }

  handleServerEvent(raw: unknown): Array<GptLiveProtocolAction> {
    const event = asRecord(raw);
    const type = asString(event?.type);
    if (event === undefined || type === undefined) return [];
    switch (type) {
      case "session.started":
        return [{ type: "started" }];
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        const delta = asString(event.delta);
        if (delta === undefined || delta.length === 0) return [];
        return [
          {
            type: "transcript",
            speaker: type === "session.input_transcript.delta" ? "user" : "assistant",
            delta,
          },
        ];
      }
      case "session.closed":
        return [{ type: "closed", reason: asString(event.reason) ?? "closed" }];
      case "error": {
        const err = asRecord(event.error);
        const clientEventId = asString(err?.client_event_id) ?? asString(event.client_event_id);
        if (clientEventId !== undefined) {
          const responseKey = this.sentContinuations.get(clientEventId);
          if (responseKey !== undefined) {
            this.forget(responseKey);
          }
        }
        return [
          {
            type: "error",
            // oxlint-disable-next-line t3code/no-untranslated-copy -- protocol-level fallback for OpenAI Live error frame
            message: asString(err?.message) ?? "GPT-Live session error",
          },
        ];
      }
      case "session.delegation.created": {
        const delegation = asRecord(event.delegation);
        const id = asString(delegation?.id);
        const responseId = asString(delegation?.response_id);
        if (id !== undefined && responseId !== undefined) {
          this.responseByDelegation.set(id, responseId);
        }
        return [];
      }
      case "response.event":
        return this.handleResponseEvent(asString(event.delegation_id) ?? NO_DELEGATION, event);
      default:
        return [];
    }
  }

  private handleResponseEvent(
    delegationKey: string,
    envelope: Record<string, unknown>,
  ): Array<GptLiveProtocolAction> {
    const nested = asRecord(envelope.event);
    const nestedType = asString(nested?.type);
    if (nested === undefined || nestedType === undefined) return [];

    if (nestedType === "response.created") {
      const responseId = asString(asRecord(nested.response)?.id);
      if (responseId === undefined) return [];
      this.lastResponseId = responseId;
      const entry = this.adopt(delegationKey, responseId) ?? this.entry(responseId);
      if (delegationKey !== NO_DELEGATION) entry.delegation ??= delegationKey;
      return [];
    }

    if (nestedType === "response.output_item.done") {
      const found = this.newCall(asRecord(nested.item));
      if (found === undefined) return [];
      const named = namedResponse(nested);
      const entry =
        (named === undefined ? undefined : this.adopt(delegationKey, named)) ??
        this.entry(named ?? this.resolveResponseId(delegationKey));
      if (delegationKey !== NO_DELEGATION) entry.delegation ??= delegationKey;
      return [this.execute(entry, found)];
    }

    if (COMPLETED_TYPES.has(nestedType) || ABANDONED_TYPES.has(nestedType)) {
      const named = namedResponse(nested);
      const key = named ?? this.resolveResponseId(delegationKey);
      let entry = named !== undefined ? this.adopt(delegationKey, named) : this.responses.get(key);
      const output = asRecord(nested.response)?.output;
      const listed = COMPLETED_TYPES.has(nestedType) && Array.isArray(output) ? output : [];
      const calls = listed.flatMap((item) => this.newCall(asRecord(item)) ?? []);
      if (entry === undefined) {
        if (named === undefined && delegationKey === NO_DELEGATION && calls.length === 0) {
          return [];
        }
        entry = this.entry(key);
      }
      if (delegationKey !== NO_DELEGATION) entry.delegation ??= delegationKey;
      const executes = calls.map((found) => this.execute(entry, found));
      entry.completed = true;
      if (ABANDONED_TYPES.has(nestedType)) entry.abandoned = true;
      return [...executes, ...this.maybeContinue(entry)];
    }

    return [];
  }

  handleCallFinished(
    responseKey: string,
    callId: string,
    outputJson: string,
  ): Array<GptLiveProtocolAction> {
    const entry = this.callResponses.get(callId) ?? this.responses.get(responseKey);
    if (entry === undefined || !entry.calls.has(callId) || entry.calls.get(callId) === true) {
      return [];
    }
    entry.calls.set(callId, true);
    this.callResponses.delete(callId);
    return [
      {
        type: "send",
        event: {
          type: "response.item.create",
          event_id: this.nextEventId(),
          item: { type: "function_call_output", call_id: callId, output: outputJson },
        },
      },
      ...this.maybeContinue(entry),
    ];
  }

  buildSpokenAppendEvent(content: string): Readonly<Record<string, unknown>> {
    return {
      type: "session.commentary.append",
      event_id: this.nextEventId(),
      delegation_id: null,
      content: truncateForLiveAppend(content),
    };
  }

  buildSilentContextEvent(content: string): Readonly<Record<string, unknown>> {
    return {
      type: "session.thinking.append",
      event_id: this.nextEventId(),
      delegation_id: null,
      content: truncateForLiveAppend(content),
    };
  }

  buildCloseEvent(): Readonly<Record<string, unknown>> {
    return {
      type: "session.close",
      event_id: this.nextEventId(),
    };
  }
}

export interface VoiceTranscriptTurn {
  readonly speaker: "user" | "assistant";
  readonly text: string;
  readonly isNew: boolean;
}

/** Groups streaming transcript deltas into clean speaker turns for UI display. */
export class VoiceTurnAccumulator {
  private speaker: "user" | "assistant" | undefined;
  private text = "";
  private emitted = false;

  append(speaker: "user" | "assistant", delta: string): VoiceTranscriptTurn | undefined {
    if (speaker !== this.speaker) this.reset();
    this.speaker = speaker;
    this.text += delta;
    const trimmed = this.text.trim();
    if (trimmed.length === 0) return undefined;
    const isNew = !this.emitted;
    this.emitted = true;
    return { speaker, text: trimmed, isNew };
  }

  reset(): void {
    this.speaker = undefined;
    this.text = "";
    this.emitted = false;
  }
}
