/**
 * The server's `IssueTrackerHost`: one stored credential per tracker account. The first account's
 * name is stable across releases, so a saved key survives upgrades.
 * @module issue/IssueTrackerHostLive
 */
import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_LINK_REVOKED,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";

export function issueTrackerSecretName(
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId | null = null,
): string {
  const kind = Buffer.from(tracker, "utf8").toString("base64url");
  return accountId === null
    ? `issue-tracker-${kind}-token`
    : `issue-tracker-${kind}-account-${accountId}-token`;
}

const StoredCredential = Schema.fromJsonString(
  Schema.Struct({ token: Schema.String, fields: Schema.Record(Schema.String, Schema.String) }),
);
const decodeStored = Schema.decodeUnknownOption(StoredCredential);
const encodeStored = Schema.encodeSync(StoredCredential);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * A key alone is stored as itself, which is how Linear's was saved before trackers had fields;
 * one with fields is stored as JSON, which no API key reads as.
 */
export function encodeIssueTrackerCredential(credential: IssueTrackerCredential): Uint8Array {
  return encoder.encode(
    Object.keys(credential.fields).length === 0 ? credential.token : encodeStored(credential),
  );
}

export function decodeIssueTrackerCredential(bytes: Uint8Array): IssueTrackerCredential {
  const text = decoder.decode(bytes);
  return Option.getOrElse(decodeStored(text), () => ({ token: text, fields: {} }));
}

type SecretStore = Pick<ServerSecretStore.ServerSecretStore["Service"], "get">;

/** The cloud this machine is linked to, or null. */
export const readLinkedCloud = (secrets: SecretStore) =>
  Effect.all([
    secrets.get(CLOUD_LINK_REVOKED),
    secrets.get(RELAY_URL_SECRET),
    secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
  ]).pipe(
    Effect.map(([revoked, url, token]) =>
      Option.isNone(revoked) && Option.isSome(url) && Option.isSome(token)
        ? { url: decoder.decode(url.value), token: decoder.decode(token.value) }
        : null,
    ),
  );

/** What a tracker account signs in with: the saved credential, else the cloud link for CabriCode. */
export const readIssueTrackerCredential = Effect.fn("readIssueTrackerCredential")(function* (
  secrets: SecretStore,
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId | null,
) {
  const stored = yield* secrets.get(issueTrackerSecretName(tracker, accountId));
  if (Option.isSome(stored)) return Option.some(decodeIssueTrackerCredential(stored.value));
  if (tracker !== CABRICODE_KIND || accountId !== null) return Option.none();
  const cloud = yield* readLinkedCloud(secrets);
  return cloud === null
    ? Option.none()
    : Option.some<IssueTrackerCredential>({ token: cloud.token, fields: { server: cloud.url } });
});

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return IssueTrackerHost.IssueTrackerHost.of({
    credentials: {
      get: (tracker) =>
        Effect.flatMap(IssueTrackerHost.IssueTrackerAccount, (accountId) =>
          readIssueTrackerCredential(secrets, tracker, accountId),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new IssueTrackerError({
                tracker,
                operation: "readCredential",
                reason: "failed",
                detail: "The stored credential could not be read.",
                cause,
              }),
          ),
        ),
    },
  });
});

export const layer = Layer.effect(IssueTrackerHost.IssueTrackerHost, make);
