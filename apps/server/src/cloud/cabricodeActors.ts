/** Who a cloud connection acts for on this machine, and what each grant level may do here. */
import {
  AuthDiagnosticsReadScope,
  AuthEnvironmentMaintainScope,
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
} from "@t3tools/contracts/auth";
import {
  CABRICODE_ACTOR_SUBJECT_PREFIX,
  type CabriCodeGrantAccessLevel,
  isCabriCodeGranteeSubject,
} from "@t3tools/contracts/cabricodeEnvironment";
import type { RelayCloudMintCredentialProofPayload } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_LINKED_USER_ID } from "./config.ts";

const OPERATE_SCOPES = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthPreviewOperateScope,
  AuthSourceControlWriteScope,
] as const;

/**
 * No level includes an `access:*` or `relay:*` scope: with those a grantee could pair devices that
 * outlive their grant, or change the owner's link.
 */
export const GRANTEE_SCOPES: Readonly<
  Record<CabriCodeGrantAccessLevel, ReadonlyArray<AuthEnvironmentScope>>
> = {
  // Not `filesystem:read`, which reads any file the host's OS user can.
  connect: [AuthOrchestrationReadScope],
  operate: OPERATE_SCOPES,
  admin: [
    ...OPERATE_SCOPES,
    AuthSettingsWriteScope,
    AuthProvidersManageScope,
    AuthEnvironmentMaintainScope,
    AuthDiagnosticsReadScope,
  ],
};

export interface CloudActor {
  readonly userId: string;
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

const granteeSubject = (userId: string) => `${CABRICODE_ACTOR_SUBJECT_PREFIX}${userId}`;

/** None for any combination of claims the cloud never signs: guessing could make a grantee owner. */
export const classifyCloudActor = (
  proof: Pick<RelayCloudMintCredentialProofPayload, "sub" | "actorUserId" | "grantAccessLevel">,
): Option.Option<CloudActor> => {
  const { sub, actorUserId, grantAccessLevel } = proof;
  if (actorUserId === undefined || actorUserId === sub) {
    return grantAccessLevel === undefined
      ? Option.some({
          userId: sub,
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          scopes: AuthStandardClientScopes,
        })
      : Option.none();
  }
  return grantAccessLevel === undefined
    ? Option.none()
    : Option.some({
        userId: actorUserId,
        subject: granteeSubject(actorUserId),
        scopes: GRANTEE_SCOPES[grantAccessLevel],
      });
};

export const ALL_GRANTEES = { subject: CABRICODE_ACTOR_SUBJECT_PREFIX, match: "prefix" } as const;
export const LINK_OWNER = {
  subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
  match: "exact",
} as const;

/** Whose access a revocation ends. Nobody named means every grantee, never the owner. */
export const revocationTarget = (proof: {
  readonly sub: string;
  readonly actorUserId?: string;
  readonly keepAwaitingApproval?: true;
}): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["revokeCloudActor"]>[0] =>
  proof.actorUserId === undefined
    ? { ...ALL_GRANTEES, ...(proof.keepAwaitingApproval && { keepAwaitingApproval: true }) }
    : proof.actorUserId === proof.sub
      ? LINK_OWNER
      : { subject: granteeSubject(proof.actorUserId), match: "exact" };

/** The cloud account behind a session, or null for one paired without the cloud. */
export const sessionUserId = Effect.fn("cabricodeActors.sessionUserId")(function* (
  subject: string,
) {
  if (isCabriCodeGranteeSubject(subject)) {
    return subject.slice(CABRICODE_ACTOR_SUBJECT_PREFIX.length) || null;
  }
  if (subject !== EnvironmentAuth.CLOUD_CONNECT_SUBJECT) return null;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return yield* secrets.get(CLOUD_LINKED_USER_ID).pipe(
    Effect.map((bytes) =>
      Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) || null : null,
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read who this environment is linked to", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );
});
