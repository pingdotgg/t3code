/**
 * The Jira webhook endpoint's logic. A delivery only wakes the poller: nothing in the payload but
 * the issue key (or id) is read, and the issue, its history and its comments are fetched from Jira
 * on the same path polling uses. The delivery is stored before it is acknowledged.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import type { IssueTrackerAccountId } from "@t3tools/contracts";

import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { policyBlock } from "./JiraAgentPolicy.ts";
import {
  constantTimeEquals,
  verifyWebhookSignature,
} from "../scheduledTasks/webhookVerification.ts";
import * as JiraAgentPoller from "./JiraAgentPoller.ts";
import * as JiraAgentStore from "./JiraAgentStore.ts";

export type DeliveryResult =
  | {
      readonly _tag: "accepted";
      readonly accountId: IssueTrackerAccountId | null;
      readonly issueKey: string;
    }
  /** The path token names no agent account. */
  | { readonly _tag: "not_found" }
  /** A secret is set and the signature is missing or wrong. */
  | { readonly _tag: "unauthorized" }
  | { readonly _tag: "blocked_by_policy" }
  /** The body names no issue. */
  | { readonly _tag: "invalid" };

export class JiraAgentWebhookIngress extends Context.Service<
  JiraAgentWebhookIngress,
  {
    /**
     * Verifies the path token and, when the account has a secret, `X-Hub-Signature`
     * (`sha256=<hex HMAC of the raw body>`), stores the delivery, wakes the poller for the
     * issue, and answers. Never waits for Jira.
     */
    readonly handleDelivery: (input: {
      readonly token: string;
      readonly rawBody: Uint8Array;
      readonly signatureHeader: string | undefined;
    }) => Effect.Effect<DeliveryResult>;
  }
>()("t3/jiraAgent/JiraAgentWebhook/JiraAgentWebhookIngress") {}

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/u;
const ISSUE_ID = /^\d{1,19}$/u;

/**
 * The issue a delivery is about: `issue.key`, else `issue.id`. Both end up in REST paths, so
 * anything that is not an issue key or a numeric id is refused.
 */
export function parseWebhookIssue(bodyText: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const issue = (parsed as { readonly issue?: unknown } | null)?.issue;
  if (typeof issue !== "object" || issue === null) return null;
  const { key, id } = issue as { readonly key?: unknown; readonly id?: unknown };
  if (typeof key === "string" && ISSUE_KEY.test(key)) return key;
  const idText = typeof id === "number" ? String(id) : id;
  return typeof idText === "string" && ISSUE_ID.test(idText) ? idText : null;
}

/** The managed policy forbids the agent, public access, or webhooks. */
const webhookPolicyBlocked = (
  policy: Pick<ManagedPolicy.ManagedPolicy["Service"], "document">,
): boolean =>
  policy.document?.limits?.jiraAgent === false ||
  !ManagedLimits.allowsPublicAccess(policy) ||
  ManagedPolicy.deniedBy(policy, "webhookTasks") !== undefined;

const make = Effect.gen(function* () {
  const store = yield* JiraAgentStore.JiraAgentStore;
  const poller = yield* JiraAgentPoller.JiraAgentPoller;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;
  const crypto = <A, E>(effect: Effect.Effect<A, E, Digest.Digest | Mac.Mac>) =>
    effect.pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Mac.Mac, mac));

  const handleDelivery: JiraAgentWebhookIngress["Service"]["handleDelivery"] = Effect.fn(
    "JiraAgentWebhook.handleDelivery",
  )(function* (input) {
    if (webhookPolicyBlocked(policy)) return { _tag: "blocked_by_policy" } as const;

    // Every candidate is compared, so the time taken does not say which token was close.
    let account: JiraAgentStore.AgentAccountRow | null = null;
    for (const candidate of yield* store.listAccounts) {
      if (candidate.hookToken === null) continue;
      const same = yield* crypto(constantTimeEquals(input.token, candidate.hookToken)).pipe(
        Effect.orElseSucceed(() => false),
      );
      if (same) account = candidate;
    }
    if (account === null) return { _tag: "not_found" } as const;

    if (account.webhookSecret !== null && account.webhookSecret !== "") {
      const signed = yield* crypto(
        verifyWebhookSignature({
          signature: { header: "x-hub-signature", prefix: "sha256=", encoding: "hex" },
          secret: account.webhookSecret,
          headers:
            input.signatureHeader === undefined ? {} : { "x-hub-signature": input.signatureHeader },
          body: input.rawBody,
        }),
      ).pipe(Effect.orElseSucceed(() => false));
      if (!signed) return { _tag: "unauthorized" } as const;
    }

    const issueKey = parseWebhookIssue(new TextDecoder().decode(input.rawBody));
    if (issueKey === null) return { _tag: "invalid" } as const;

    const now = yield* Clock.currentTimeMillis;
    yield* store.touchWebhookDelivery(account.accountId, now);
    const accepted = { _tag: "accepted", accountId: account.accountId, issueKey } as const;
    // While the agent is off only active sessions listen; nothing else is kept or woken.
    const on = (yield* store.isEnabled) && policyBlock(policy) === null;
    if (!on && !(yield* store.activeIssueKeys(account.accountId)).includes(issueKey)) {
      return accepted;
    }

    const bodyHash = yield* digest.digestHex(Digest.sha256, input.rawBody);
    const deliveryId = yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(`${accountKeyOf(account)}:${now}:${bodyHash}`),
    );
    // Stored before the acknowledgement: a sender that hears 200 can rely on it being kept.
    yield* store.insertDelivery({
      deliveryId,
      accountId: account.accountId,
      issueKey,
      receivedAt: now,
    });
    yield* poller.wake({ accountId: account.accountId, issueKey, receivedAt: now });
    return accepted;
  });

  return JiraAgentWebhookIngress.of({ handleDelivery });
});

const accountKeyOf = (account: JiraAgentStore.AgentAccountRow) =>
  JiraAgentStore.accountKey(account.accountId);

export const layer = Layer.effect(JiraAgentWebhookIngress, make);
