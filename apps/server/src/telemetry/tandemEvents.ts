// What each Tandem event may carry. TruSphere keeps the same lists (`tandemEventFields.ts`) and
// drops what it does not know, so a new event, field or value needs an entry in both. A string is a
// value from a closed list, an id The Hub made or a catalog model name: no field takes free text,
// so there is nowhere to put a word. Design: docs/internals/27_tandem-telemetry.md.

import { bool, type Check, count, matches, oneOf, type ProjectedEvent } from "./eventProjection.ts";

const session = matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** The board's own id. */
const bubble = matches(/^b\d{1,9}$/);

/** A reason from a closed list. Any other text, such as a provider's own, becomes `other`. */
const reasonOf = (...values: ReadonlyArray<string>): Check => {
  const listed = oneOf(...values);
  return (value) => (typeof value === "string" ? (listed(value) ?? "other") : undefined);
};

// Stricter than other events: a custom or namespaced name can name a private deployment.
const publicModel = matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const model: Check = (value) =>
  value === undefined ? undefined : (publicModel(value) ?? "custom:unknown");

const path = oneOf("call", "fallback", "thread");
const action = oneOf("send", "delete", "buy", "change-access");
const sourceReason = reasonOf(
  "released",
  "dropped",
  "account-changed",
  "slow",
  "busy",
  "offline",
  "signed-out",
  "not-enabled",
  "revoked",
  "unsupported-protocol",
  "no-model",
  "provider-error",
);

export const TANDEM_EVENTS = {
  "tandem.started": { enabled: bool, liveSession: bool, spokenReplies: bool },
  /** The person paused telemetry for 24 hours. */
  "tandem.snoozed": {},
  "tandem.session.started": { session, path },
  "tandem.session.ended": {
    session,
    path,
    reason: reasonOf("closed", "helper-exited", "turned-off", "shutdown"),
    durationMs: count,
    utterances: count,
    speechMs: count,
    asks: count,
    decisions: count,
    undecided: count,
    bubbles: count,
    corrections: count,
    popped: count,
    stops: count,
    echoes: count,
    handedToThread: count,
    pathChanges: count,
  },
  "tandem.path.changed": { session, from: path, to: path, reason: sourceReason },
  "tandem.call.asked": { granted: bool, reason: sourceReason, ms: count },
  "tandem.call.ended": { session, reason: sourceReason, live: bool, durationMs: count },
  "tandem.decision": {
    session,
    source: oneOf("call", "fallback"),
    model,
    outcome: oneOf("decided", "undecided", "overtaken", "failed"),
    reason: sourceReason,
    ms: count,
    sinceSpeechMs: count,
  },
  "tandem.bubble.started": { session, bubble, path, sinceSpeechMs: count },
  "tandem.bubble.ended": {
    session,
    bubble,
    outcome: oneOf("done", "failed", "stopped", "popped", "merged", "promoted", "not-started"),
    durationMs: count,
    launchMs: count,
    firstStepMs: count,
    corrections: count,
    asked: count,
  },
  "tandem.approval": {
    session,
    bubble,
    action,
    outcome: oneOf("asked", "given", "withdrawn"),
    via: oneOf("instruction", "spoken-yes"),
    waitMs: count,
  },
  "tandem.step.checked": {
    action,
    verdict: oneOf("approved", "refused", "off-board"),
    reason: reasonOf("no-quote", "quote-not-heard", "before-stop", "already-used"),
    undone: bool,
  },
  "tandem.stop": { session, how: oneOf("escape", "button", "shortcut"), bubbles: count },
  "tandem.request.delivered": {
    outcome: oneOf("dispatched", "duplicate", "superseded", "dropped", "failed"),
    final: bool,
    ms: count,
  },
  "tandem.click_finder": {
    /** Which one took the click. */
    via: oneOf("direct", "trusphere"),
    /** The person's own click finder did not answer, so TruSphere was asked. */
    standIn: bool,
    outcome: oneOf("found", "failed"),
    reason: reasonOf(
      "timeout",
      "busy",
      "offline",
      "sign-in-required",
      "not-configured",
      "unsupported",
      "not-found",
      "refused",
    ),
    ms: count,
  },
  "tandem.reply": {
    engine: oneOf("kokoro", "apple"),
    outcome: oneOf("spoken", "failed"),
    firstSoundMs: count,
  },
  "tandem.helper.ended": { how: oneOf("exited", "lost", "not-started"), upMs: count },
  "tandem.permission": { kind: oneOf("accessibility", "screen-recording"), granted: bool },
  "tandem.speech": {
    session,
    kind: oneOf("microphone-failed", "recognizer-failed", "reconnected", "audio-lost"),
    source: oneOf("apple", "parakeet", "windows", "call"),
    code: reasonOf(
      "permission-denied",
      "no-device",
      "device-busy",
      "start-failed",
      "interrupted",
      "network",
      "model-missing",
    ),
    ms: count,
  },
} as const satisfies Readonly<Record<string, Readonly<Record<string, Check>>>>;

export type TandemEvent = keyof typeof TANDEM_EVENTS;
export type TandemEventProperties<E extends TandemEvent> = {
  readonly [Field in keyof (typeof TANDEM_EVENTS)[E]]?: string | number | boolean | undefined;
};

/** Tandem events have no levels: the tier is only what `AnalyticsService` passes along. */
export function projectTandemEvent(
  _tier: "minimal" | "full",
  event: string,
  properties: Readonly<Record<string, unknown>> = {},
): ProjectedEvent | undefined {
  if (!Object.hasOwn(TANDEM_EVENTS, event)) return undefined;
  const fields: Readonly<Record<string, Check>> = TANDEM_EVENTS[event as TandemEvent];
  const kept: Record<string, unknown> = {};
  for (const [key, check] of Object.entries(fields)) {
    if (!Object.hasOwn(properties, key)) continue;
    const value = check(properties[key]);
    if (value !== undefined) kept[key] = value;
  }
  return { properties: kept, omitInstallId: false };
}
