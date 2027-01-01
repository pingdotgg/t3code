// oxlint-disable effecttsgo/node-builtin-import -- compares signatures with the constant-time comparison only Node has.
import * as NodeCrypto from "node:crypto";

import {
  type CabriCodeSandboxConfig,
  CabriCodeSandboxCreateAnswer,
  type CabriCodeSandboxDriver,
} from "@t3tools/contracts/cabricodeCloud";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type Reach, sendSigned, signWebhook } from "../admin/webhookRequest.ts";
import { decryptSecretWithFallback } from "../auth/secretCrypto.ts";
import type * as CloudConfig from "../config.ts";
import type { sandboxTemplates } from "../persistence/schema.ts";

/** How far the clocks of a provisioner and this server may be apart, and how long a replay works. */
const CALLBACK_WINDOW_SECONDS = 5 * 60;
const MAX_ANSWER_BYTES = 64 * 1_024;

/** Bound to its template: a secret copied to another template's row does not decrypt. */
export const templateSecretUse = (templateId: string) => ({
  purpose: "cabricode-sandbox-template-secret",
  rowId: templateId,
});

/** None when it was moved, or encrypted under a `BETTER_AUTH_SECRET` that is no longer listed. */
const readSecret = (
  { authSecret, previousAuthSecrets }: CloudConfig.AuthSecrets,
  { id, secretEncrypted }: Pick<Provisioner, "id" | "secretEncrypted">,
) =>
  Effect.try({
    try: () =>
      decryptSecretWithFallback(
        authSecret,
        previousAuthSecrets,
        templateSecretUse(id),
        secretEncrypted,
      ).plaintext,
    catch: () => "unreadable" as const,
  }).pipe(Effect.option);

/** The template's columns that say how to reach its provisioner. */
export type Provisioner = Pick<
  typeof sandboxTemplates.$inferSelect,
  "id" | "slug" | "driver" | "provisionerUrl" | "secretEncrypted"
>;

export interface CreateRequest {
  readonly instanceId: string;
  readonly orgId: string;
  readonly orgSlug: string;
  readonly requestedByUserId: string;
  readonly label: string;
  readonly repoUrl: string | null;
  readonly branch: string | null;
  readonly config: CabriCodeSandboxConfig;
  readonly callbackUrl: string;
  /**
   * Keys of whoever launches, by environment variable. For the provisioner alone: never store or
   * log it, nor an answer to it, which may quote it.
   */
  readonly providerEnv?: Readonly<Record<string, string>>;
}

export interface StopRequest {
  readonly instanceId: string;
  /** Null when the provisioner never named it. It knows the sandbox by `instanceId` too. */
  readonly externalId: string | null;
  readonly orgId: string;
  readonly reason: string;
}

export type CreateOutcome =
  | { readonly created: CabriCodeSandboxCreateAnswer }
  | {
      readonly error: string;
      /** Nothing says that the provisioner refused, so the sandbox may exist all the same. */
      readonly mayRun: boolean;
    };

/** What runs an org's sandboxes. Failures are results, and nothing here touches the database. */
export interface SandboxDriver {
  readonly create: (to: Provisioner, request: CreateRequest) => Effect.Effect<CreateOutcome>;
  /** Null once the sandbox is gone, or else what went wrong. */
  readonly stop: (to: Provisioner, request: StopRequest) => Effect.Effect<string | null>;
}

const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(CabriCodeSandboxCreateAnswer),
);

/** Members read it, and may not know where the provisioner is. */
const withoutAddress = (error: string, url: string) => {
  const code = /\bE[A-Z_]{4,}\b/.exec(error)?.[0];
  if (code === undefined && !error.includes(new URL(url).hostname)) return error;
  return `The provisioner could not be reached${code ? ` (${code})` : ""}.`;
};

/** What a provisioner answered with an error may hold anything. */
export const withoutAnswer = (error: string) =>
  error.replace(/\b(HTTP \d{3}(?:, a redirect, which is not followed)?): .*/s, "$1");

/** Any provisioner that answers signed HTTPS requests, so no key to a host is kept here. */
const makeWebhookSandboxDriver = (
  secrets: CloudConfig.AuthSecrets,
  reach: Reach,
): SandboxDriver => {
  const send = Effect.fnUntraced(function* (to: Provisioner, payload: object, maxAnswerBytes = 0) {
    const secret = yield* readSecret(secrets, to);
    if (Option.isNone(secret)) {
      return { status: null, error: "The signing secret cannot be read.", text: "", sent: false };
    }
    const answer = yield* sendSigned({
      url: to.provisionerUrl,
      secret: secret.value,
      headers: { "user-agent": "CabriCode-Sandboxes" },
      payload: { ...payload, templateSlug: to.slug },
      reach,
      whose: "provisioner",
      maxAnswerBytes,
    });
    const { status, error, text } = answer;
    return {
      status,
      error: status === null && error !== null ? withoutAddress(error, to.provisionerUrl) : error,
      text,
      sent: true,
    };
  });
  return {
    create: Effect.fn("WebhookSandboxDriver.create")(function* (to, request) {
      const payload = { action: "create", ...request };
      const { status, error, text, sent } = yield* send(to, payload, MAX_ANSWER_BYTES);
      if (error !== null) {
        // The last two come from whatever stands in front of the provisioner.
        return {
          // An error page may quote the request in any form, which no pattern finds for sure.
          error: request.providerEnv ? withoutAnswer(error) : error,
          mayRun: sent && (status === null || status === 502 || status === 504),
        };
      }
      const answer = decodeAnswer(text);
      return Option.isSome(answer)
        ? { created: answer.value }
        : { error: "The provisioner's answer is not the JSON it has to be.", mayRun: true };
    }),
    stop: Effect.fn("WebhookSandboxDriver.stop")(function* (to, request) {
      const { status, error } = yield* send(to, { action: "stop", ...request });
      return status === 404 || status === 410 ? null : error;
    }),
  };
};

export const makeSandboxDrivers = (
  secrets: CloudConfig.AuthSecrets,
  reach: Reach,
): Record<CabriCodeSandboxDriver, SandboxDriver> => ({
  webhook: makeWebhookSandboxDriver(secrets, reach),
});

/** Whether the provisioner that holds the template's secret signed `body` just now. */
export const isSignedCallback = Effect.fnUntraced(function* (
  secrets: CloudConfig.AuthSecrets,
  template: Pick<Provisioner, "id" | "secretEncrypted">,
  signed: {
    readonly timestamp: string | undefined;
    readonly signature: string | undefined;
    readonly body: string;
  },
) {
  const { timestamp = "", signature = "", body } = signed;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const now = (yield* Clock.currentTimeMillis) / 1_000;
  if (Math.abs(now - Number(timestamp)) > CALLBACK_WINDOW_SECONDS) return false;
  const secret = yield* readSecret(secrets, template);
  if (Option.isNone(secret)) return false;
  const expected = Buffer.from(signWebhook(secret.value, Number(timestamp), body));
  const given = Buffer.from(signature);
  return given.length === expected.length && NodeCrypto.timingSafeEqual(given, expected);
});
