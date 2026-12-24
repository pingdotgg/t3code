import { msg, type M } from "gt-i18n";
import {
  FEEDBACK_ORIGIN,
  FEEDBACK_ISSUER,
  FeedbackFixResponse,
  type FeedbackFixInput,
  type FeedbackFixReceipt,
} from "@t3tools/contracts/feedbackFix";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { ManagedRelaySession } from "./relay/managedRelayState.ts";

const errors = {
  unavailable: msg("Could not load feedback. Try again."),
  signIn: msg("Sign in to S3 Connect to send feedback."),
  limit: msg("Daily feedback limit reached. Try again tomorrow."),
  changed: msg("Feedback changed. Refresh to see its status."),
};

const decodeReceipts = HttpClientResponse.schemaBodyJson(FeedbackFixResponse);

const requestFeedback = Effect.fn("feedback.request")(function* (
  session: ManagedRelaySession,
  input: FeedbackFixInput,
) {
  const token = yield* session.readClerkToken().pipe(Effect.orElseSucceed(() => null));
  if (!token) return yield* Effect.fail(errors.signIn);
  const claims = yield* decodeRelayJwt(token).pipe(Effect.mapError(() => errors.signIn));
  // Never forward credentials from a fork's own relay to S3.
  const audience = claims.aud;
  if (
    claims.iss !== FEEDBACK_ISSUER ||
    claims.sub !== session.accountId ||
    !(
      audience === "t3-code-relay" ||
      (Array.isArray(audience) && audience.includes("t3-code-relay"))
    )
  ) {
    return yield* Effect.fail(errors.signIn);
  }
  const response = yield* HttpClientRequest.post(FEEDBACK_ORIGIN + "/feedback").pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.bodyJson(input),
    Effect.flatMap(HttpClient.execute),
    Effect.provideService(FetchHttpClient.RequestInit, {
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.provide(FetchHttpClient.layer),
    Effect.mapError(() => errors.unavailable),
  );
  if (response.status !== 200) {
    return yield* Effect.fail(
      response.status === 401
        ? errors.signIn
        : response.status === 429
          ? errors.limit
          : response.status === 409
            ? errors.changed
            : errors.unavailable,
    );
  }
  return yield* decodeReceipts(response).pipe(Effect.mapError(() => errors.unavailable));
});

const labels = {
  queued: msg("Queued"),
  working: msg("Preparing a fix"),
  verifying: msg("Checking the change"),
  review: msg("Awaiting review"),
  publishing: msg("Publishing"),
  published: msg("On main"),
  declined: msg("Declined"),
  cancelled: msg("Cancelled"),
  failed: msg("Failed"),
  stale: msg("Main changed. Submit again for a fresh review."),
};
export function feedbackFixLabel(item: FeedbackFixReceipt, m: M) {
  return [m(labels[item.status]), item.status === "published" ? item.commitId?.slice(0, 10) : null]
    .filter(Boolean)
    .join(" · ");
}
export function canCancelFeedback(item: FeedbackFixReceipt) {
  return (
    item.status === "queued" ||
    item.status === "working" ||
    item.status === "verifying" ||
    item.status === "review"
  );
}

interface Snapshot {
  text: string;
  busy: boolean;
  error: (typeof errors)[keyof typeof errors] | null;
  items: readonly FeedbackFixReceipt[];
}
export function createFeedbackInbox(
  platform: Extract<FeedbackFixInput, { action: "submit" }>["platform"],
  uuid: () => string,
  session: ManagedRelaySession,
) {
  let state: Snapshot = { text: "", error: null, busy: false, items: [] };
  let requestId: string | undefined;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<Snapshot>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const run = async (input: FeedbackFixInput) => {
    if (state.busy) return;
    update({ busy: true, error: null });
    const result = await Effect.runPromise(
      requestFeedback(session, input).pipe(
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () => Effect.fail(errors.unavailable),
        }),
        Effect.catchDefect(() => Effect.fail(errors.unavailable)),
        Effect.result,
      ),
    );
    if (result._tag === "Success") {
      if (input.action === "submit") requestId = undefined;
      update({
        busy: false,
        items: result.success,
        ...(input.action === "submit" ? { text: "" } : {}),
      });
    } else {
      update({ busy: false, error: result.failure });
    }
  };
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    change: (text: string) => {
      if (text !== state.text) requestId = undefined;
      update({ text, error: null });
    },
    refresh: () => run({ action: "list" }),
    cancel: (id: string) => run({ action: "cancel", id }),
    submit: () => {
      const text = state.text.trim();
      if (!text || text.length > 2000 || state.busy) return;
      requestId ??= uuid();
      return run({ action: "submit", id: requestId, text, platform });
    },
  };
}
