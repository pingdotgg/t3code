// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 hashing for local sync token lookup.
import * as NodeCrypto from "node:crypto";

import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  canMemberAccessTeamEnvironment,
  canMemberInterruptTeamTurn,
  canMemberReadTeamView,
  isTeamAdminRole,
  ProviderSessionId,
  resolveTeamThreadPostBlockReason,
  TeamGitHubRemoteLeaseIssueRequest,
  TeamGitHubRemoteLeaseResolveRequest,
  TeamGitHubRemoteLeaseRevokeRequest,
  TeamGitHubScheduledLeaseIssueRequest,
  TeamRunnerScheduledTurnPrepareRequest,
  AuthSessionId,
  type TeamMember,
  type TeamProviderLeaseResponse,
  type TeamWorkspace,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as TeamGitHubRepository from "./TeamGitHubRepository.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import * as TeamGitHubBroker from "./TeamGitHubBroker.ts";
import * as TeamGitHubOAuth from "./TeamGitHubOAuth.ts";
import { localSyncMirroredRunId } from "./TeamLocalSyncService.ts";
import * as TeamRepository from "./TeamRepository.ts";
import * as TeamService from "./TeamService.ts";
import * as RunnerBinding from "./RunnerBinding.ts";
import { TeamProviderManager } from "./TeamProviderManager.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import * as RunnerScheduledTasks from "./RunnerScheduledTasks.ts";

const GITHUB_LEASE_ISSUE_PATH = "/api/team/github-lease/issue";
const GITHUB_LEASE_RESOLVE_PATH = "/api/team/github-lease/resolve";
const GITHUB_LEASE_RENEW_PATH = "/api/team/github-lease/renew";
const GITHUB_LEASE_REVOKE_PATH = "/api/team/github-lease/revoke";
const GITHUB_OAUTH_CALLBACK_PATH = TeamGitHubOAuth.TEAM_GITHUB_OAUTH_CALLBACK_PATH;

const NO_STORE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const OAUTH_HTML_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
} as const;

const decodeIssueRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(TeamGitHubRemoteLeaseIssueRequest),
);
const decodeResolveRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(TeamGitHubRemoteLeaseResolveRequest),
);
const decodeRevokeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(TeamGitHubRemoteLeaseRevokeRequest),
);
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function hashToken(raw: string): string {
  return NodeCrypto.createHash("sha256").update(raw.trim(), "utf8").digest("hex");
}

function extractBearerToken(request: HttpServerRequest.HttpServerRequest): string | null {
  const auth = request.headers.authorization;
  if (typeof auth !== "string") return null;
  const match = /^(?:Bearer|DPoP)\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || null;
}

function jsonResponse(status: number, body: unknown) {
  return HttpServerResponse.text(encodeJsonUnknown(body), {
    status,
    contentType: "application/json",
    headers: NO_STORE_HEADERS,
  });
}

type LeaseAuthOutcome =
  | {
      readonly ok: true;
      readonly team: TeamWorkspace;
      readonly member: TeamMember;
      readonly sessionId: AuthSessionId;
      readonly scopes: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 404;
      readonly code: string;
      readonly message: string;
    };

const authenticateLeaseCaller = Effect.fn("TeamGitHubHttp.authenticateCaller")(function* (
  request: HttpServerRequest.HttpServerRequest,
): Effect.fn.Return<
  LeaseAuthOutcome,
  never,
  TeamRepository.TeamRepository | EnvironmentAuth.EnvironmentAuth
> {
  const teamRepo = yield* TeamRepository.TeamRepository;
  const envAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const assetsRepoOpt = yield* Effect.serviceOption(TeamAssetsRepository.TeamAssetsRepository);
  const authSessionsOpt = yield* Effect.serviceOption(AuthSessions.AuthSessionRepository);

  const workspaceOpt = yield* teamRepo
    .getWorkspace()
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(workspaceOpt)) {
    return {
      ok: false,
      status: 404,
      code: "not_configured",
      message: "No team workspace is configured on this server.",
    };
  }
  const team = workspaceOpt.value;

  const presentedToken = extractBearerToken(request);
  if (presentedToken !== null && Option.isSome(assetsRepoOpt)) {
    const syncTokenOpt = yield* assetsRepoOpt.value
      .findLocalSyncTokenByHash(hashToken(presentedToken))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(syncTokenOpt)) {
      const tokenRecord = syncTokenOpt.value;
      if (tokenRecord.revokedAt !== null || tokenRecord.teamId !== team.id) {
        return {
          ok: false,
          status: 403,
          code: "team_access_revoked",
          message: "Your team access has been revoked.",
        };
      }
      if (Option.isNone(authSessionsOpt)) {
        return {
          ok: false,
          status: 403,
          code: "team_access_revoked",
          message: "Session verification service is unavailable.",
        };
      }
      const sessionOpt = yield* authSessionsOpt.value
        .getById({ sessionId: tokenRecord.sessionId })
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (
        Option.isNone(sessionOpt) ||
        sessionOpt.value.revokedAt !== null ||
        DateTime.toEpochMillis(sessionOpt.value.expiresAt) <= nowMs
      ) {
        return {
          ok: false,
          status: 403,
          code: "team_access_revoked",
          message: "Your team session has expired or been revoked.",
        };
      }
      const memberOpt = yield* teamRepo
        .getMemberById(tokenRecord.memberId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(memberOpt) || memberOpt.value.status !== "active") {
        return {
          ok: false,
          status: 403,
          code: "team_access_revoked",
          message: "Your team membership is no longer active.",
        };
      }
      return {
        ok: true,
        team,
        member: memberOpt.value,
        sessionId: tokenRecord.sessionId,
        scopes: sessionOpt.value.scopes,
      };
    }
  }

  const sessionResult = yield* Effect.result(envAuth.authenticateHttpRequest(request));
  if (sessionResult._tag === "Failure") {
    return {
      ok: false,
      status: 401,
      code: "auth_invalid",
      message: "Authentication required for team GitHub credential leases.",
    };
  }
  const bindingOpt = yield* teamRepo
    .getSessionBinding(sessionResult.success.sessionId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(bindingOpt) || bindingOpt.value.teamId !== team.id) {
    return {
      ok: false,
      status: 403,
      code: "team_access_revoked",
      message: "Session is not bound to an active team member.",
    };
  }
  const memberOpt = yield* teamRepo
    .getMemberById(bindingOpt.value.memberId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(memberOpt) || memberOpt.value.status !== "active") {
    return {
      ok: false,
      status: 403,
      code: "team_access_revoked",
      message: "Your team membership is no longer active.",
    };
  }
  return {
    ok: true,
    team,
    member: memberOpt.value,
    sessionId: sessionResult.success.sessionId,
    scopes: sessionResult.success.scopes,
  };
});

const handleIssueRemoteLease = Effect.fn("TeamGitHubHttp.issue")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* authenticateLeaseCaller(request);
  if (!auth.ok) {
    return jsonResponse(auth.status, { code: auth.code, message: auth.message });
  }
  if (!auth.scopes.includes(AuthOrchestrationOperateScope)) {
    return jsonResponse(403, {
      code: "forbidden",
      message: "Session lacks orchestration:operate scope required to issue GitHub turn leases.",
    });
  }
  const rawBody = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
  const parsed = decodeIssueRequest(rawBody);
  if (Option.isNone(parsed)) {
    return jsonResponse(400, {
      code: "invalid_input",
      message: "Invalid GitHub turn lease issue request.",
    });
  }
  const payload = parsed.value;
  const teamRepo = yield* TeamRepository.TeamRepository;
  const broker = yield* TeamGitHubBroker.TeamGitHubBroker;

  const envOpt = yield* teamRepo
    .getEnvironmentByEnvironmentId({
      teamId: auth.team.id,
      environmentId: payload.environmentId,
    })
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(envOpt)) {
    return jsonResponse(404, {
      code: "not_found",
      message: "Target environment is not attached to this team.",
    });
  }
  if (!canMemberAccessTeamEnvironment(auth.member, envOpt.value)) {
    return jsonResponse(403, {
      code: "forbidden",
      message: "You do not have access to this team environment.",
    });
  }

  const authorKind = payload.authorKind ?? "member";
  if (authorKind === "team_automation") {
    if (!isTeamAdminRole(auth.member.role) || !auth.scopes.includes(AuthAccessWriteScope)) {
      return jsonResponse(403, {
        code: "forbidden",
        message:
          "Only owner and admin sessions with access:write may issue team automation GitHub leases.",
      });
    }
  } else if (
    // Strictly bind human remote turn leases to the authenticated member — never allow spoofing another memberId.
    payload.authorMemberId !== undefined &&
    payload.authorMemberId !== null &&
    payload.authorMemberId !== auth.member.id
  ) {
    return jsonResponse(403, {
      code: "forbidden",
      message: "Cannot request a GitHub turn lease for another team member.",
    });
  }

  // Verify server-side thread & turn attribution when targeting the hub's default environment,
  // or whenever attribution exists on the hub for an attached runner environment. Unmirrored
  // attached runner turns rely on author-scoped lease keys in TeamGitHubBroker so one member
  // cannot overwrite or borrow another member's lease tuple.
  const threadAttribution = yield* teamRepo
    .getThreadAttribution(payload.threadId)
    .pipe(Effect.result);
  if (threadAttribution._tag === "Failure") {
    return jsonResponse(503, {
      code: "unavailable",
      message: "Unable to verify thread attribution.",
    });
  }
  const threadAttrOpt = threadAttribution.success;
  if (Option.isNone(threadAttrOpt)) {
    if (envOpt.value.isDefault) {
      return jsonResponse(404, {
        code: "not_found",
        message: "Thread attribution could not be found for this GitHub turn lease.",
      });
    }
  } else {
    const threadAttr = threadAttrOpt.value;
    if (threadAttr.teamId !== auth.team.id) {
      return jsonResponse(404, {
        code: "not_found",
        message: "Thread attribution could not be found for this GitHub turn lease.",
      });
    }
    if (
      threadAttr.executionEnvironmentId === null
        ? !envOpt.value.isDefault
        : threadAttr.executionEnvironmentId !== payload.environmentId
    ) {
      return jsonResponse(403, {
        code: "forbidden",
        message: "Target environment does not match the thread's execution environment.",
      });
    }
    if (authorKind !== "team_automation") {
      const viewOpt = yield* teamRepo
        .getViewById(threadAttr.viewId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const view =
        Option.isSome(viewOpt) && viewOpt.value.teamId === auth.team.id ? viewOpt.value : null;
      if (!canMemberReadTeamView(auth.member, view)) {
        return jsonResponse(403, {
          code: "forbidden",
          message: "You do not have permission to access this thread's view.",
        });
      }
      const postBlock = resolveTeamThreadPostBlockReason({
        member: auth.member,
        attribution: threadAttr,
        view,
      });
      if (postBlock !== "ok") {
        return jsonResponse(403, {
          code: "forbidden",
          message:
            postBlock === "locked"
              ? "This thread is locked and cannot issue member GitHub turn leases."
              : "You do not have permission to run turns in this thread's view.",
        });
      }
    }
  }

  const mirroredRunId = localSyncMirroredRunId(payload.threadId, payload.turnId);
  const turnAttribution = yield* Effect.gen(function* () {
    const direct = yield* teamRepo.getTurnAttribution(payload.turnId);
    return Option.isSome(direct) ? direct : yield* teamRepo.getTurnAttribution(mirroredRunId);
  }).pipe(Effect.result);
  if (turnAttribution._tag === "Failure") {
    return jsonResponse(503, {
      code: "unavailable",
      message: "Unable to verify turn attribution.",
    });
  }
  const turnAttrOpt = turnAttribution.success;
  if (Option.isNone(turnAttrOpt)) {
    if (envOpt.value.isDefault) {
      return jsonResponse(404, {
        code: "not_found",
        message: "Turn attribution could not be found for this GitHub turn lease.",
      });
    }
  } else {
    const turnAttr = turnAttrOpt.value;
    if (turnAttr.threadId !== payload.threadId) {
      return jsonResponse(403, {
        code: "forbidden",
        message: "Turn does not belong to the requested thread.",
      });
    }
    if (authorKind === "team_automation") {
      if (turnAttr.authorKind !== "team_automation") {
        return jsonResponse(403, {
          code: "forbidden",
          message: "Turn is not attributed to team automation.",
        });
      }
    } else if (turnAttr.authorKind !== "member" || turnAttr.authorMemberId !== auth.member.id) {
      return jsonResponse(403, {
        code: "forbidden",
        message: "Cannot request a GitHub turn lease for a turn attributed to another author.",
      });
    }
  }

  if (authorKind === "member" && Option.isSome(turnAttrOpt)) {
    const scheduled = yield* teamRepo
      .isScheduledMemberTurnActive({
        threadId: payload.threadId,
        turnId: turnAttrOpt.value.turnId,
        memberId: auth.member.id,
      })
      .pipe(Effect.result);
    if (scheduled._tag === "Failure") return jsonResponse(503, { code: "unavailable" });
    if (scheduled.success) {
      return jsonResponse(403, {
        code: "forbidden",
        message: "Use the attached runner credential for scheduled member turns.",
      });
    }
  }

  const issued = yield* broker.issueRemoteTurnLease({
    teamId: auth.team.id,
    environmentId: payload.environmentId,
    threadId: payload.threadId,
    turnId: payload.turnId,
    authorKind,
    authorMemberId: authorKind === "team_automation" ? null : auth.member.id,
    issuingSessionId: auth.sessionId,
  });
  return jsonResponse(200, issued);
});

const handleRunnerBinding = Effect.fn("TeamGitHubHttp.runnerBinding")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const forbidden = () => jsonResponse(403, { code: "forbidden" });
  if (request.headers.origin !== undefined) return forbidden();
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const caller = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (Option.isNone(caller) || !caller.value.peerLink || caller.value.access !== "full-access")
    return forbidden();
  const payload = RunnerBinding.decodeBindingRequest(
    yield* request.text.pipe(Effect.orElseSucceed(() => "")),
  );
  if (Option.isNone(payload)) return jsonResponse(400, { code: "invalid_request" });
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  if (Option.isNone(environment)) return jsonResponse(503, { code: "unavailable" });
  const here = yield* environment.value.getEnvironmentId.pipe(Effect.option);
  if (Option.isNone(here) || here.value !== payload.value.environmentId) return forbidden();
  const store = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  if (Option.isNone(store)) return jsonResponse(503, { code: "unavailable" });
  const sessions = yield* Effect.serviceOption(AuthSessions.AuthSessionRepository);
  const previousActive = (sessionId: string) =>
    Option.isNone(sessions)
      ? Effect.succeed(true)
      : Effect.gen(function* () {
          const old = yield* sessions.value.getById({ sessionId: AuthSessionId.make(sessionId) });
          const now = yield* DateTime.now;
          return (
            Option.isSome(old) &&
            old.value.revokedAt === null &&
            old.value.expiresAt.epochMilliseconds > now.epochMilliseconds
          );
        }).pipe(Effect.orElseSucceed(() => true));
  const stored = yield* RunnerBinding.writeRunnerBinding(
    store.value,
    payload.value,
    caller.value.sessionId,
    previousActive,
  ).pipe(Effect.result);
  return stored._tag === "Failure"
    ? jsonResponse(503, { code: "unavailable" })
    : stored.success
      ? HttpServerResponse.empty({ status: 204, headers: NO_STORE_HEADERS })
      : forbidden();
});

const decodeScheduledIssueRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(TeamGitHubScheduledLeaseIssueRequest),
);

const handleIssueScheduledLease = Effect.fn("TeamGitHubHttp.issueScheduled")(function* (
  links: PeerLinks["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = extractBearerToken(request);
  const unauthorized = () =>
    jsonResponse(403, {
      code: "forbidden",
      message: "The attached runner credential is required.",
    });
  if (request.headers.origin !== undefined || token === null) return unauthorized();
  const parsed = decodeScheduledIssueRequest(
    yield* request.text.pipe(Effect.orElseSucceed(() => "")),
  );
  if (Option.isNone(parsed))
    return jsonResponse(400, {
      code: "invalid_request",
      message: "Invalid scheduled GitHub lease request.",
    });
  const input = parsed.value;
  const repo = yield* TeamRepository.TeamRepository;
  const task = yield* repo
    .getScheduledTaskMeta(input.taskId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (
    Option.isNone(task) ||
    task.value.ownerKind !== "member" ||
    task.value.environmentId !== input.environmentId
  )
    return unauthorized();
  const runnerHash = yield* repo
    .getRunnerSecretHash({
      teamId: task.value.teamId,
      environmentId: input.environmentId,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (
    runnerHash === null ||
    !/^[a-f0-9]{64}$/.test(runnerHash) ||
    !NodeCrypto.timingSafeEqual(
      NodeCrypto.createHash("sha256").update(token).digest(),
      Buffer.from(runnerHash, "hex"),
    )
  )
    return unauthorized();
  const isRunnerBindingActive = RunnerScheduledTasks.checkBinding(links, task.value, runnerHash);
  if (!(yield* isRunnerBindingActive)) return unauthorized();

  const team = yield* TeamService.TeamService;
  const authorized = yield* Effect.result(team.authorizeScheduledMemberLease(input));
  if (authorized._tag === "Failure") {
    return jsonResponse(403, { code: "forbidden", message: authorized.failure.message });
  }
  const { teamId, memberId, leaseVersion } = authorized.success;
  const credentials = yield* Effect.serviceOption(TeamGitHubRepository.TeamGitHubRepository);
  if (Option.isNone(credentials)) return jsonResponse(503, { code: "unavailable" });
  const configured = yield* credentials.value.getMemberCredential(memberId).pipe(Effect.result);
  if (configured._tag === "Failure") return jsonResponse(503, { code: "unavailable" });
  const broker = yield* TeamGitHubBroker.TeamGitHubBroker;
  const issued = yield* broker.issueRemoteTurnLease({
    teamId,
    environmentId: input.environmentId,
    threadId: input.threadId,
    turnId: input.turnId,
    authorKind: "member",
    authorMemberId: memberId,
    scheduledMemberTask: { id: input.taskId, leaseVersion, isRunnerBindingActive },
  });
  if (!issued.hasCredential && Option.isSome(configured.success)) {
    return jsonResponse(403, { code: "forbidden", message: "GitHub reconnect required" });
  }
  return jsonResponse(200, issued);
});

const decodeRunnerPrepareRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(TeamRunnerScheduledTurnPrepareRequest),
);
const runnerProxySessionId = (input: TeamRunnerScheduledTurnPrepareRequest) =>
  ProviderSessionId.make(
    `runner-scheduled:${input.environmentId}:${input.threadId}:${input.turnId}`,
  );
const runnerTurnSecret = Effect.fn("TeamGitHubHttp.runnerTurnSecret")(function* (
  httpRequest: HttpServerRequest.HttpServerRequest,
  input: TeamRunnerScheduledTurnPrepareRequest,
  links: PeerLinks["Service"],
) {
  const token = extractBearerToken(httpRequest);
  if (httpRequest.headers.origin !== undefined || token === null) return null;
  const repo = yield* TeamRepository.TeamRepository;
  const task = yield* repo.getScheduledTaskMeta(input.taskId).pipe(Effect.option);
  const meta = Option.flatten(task);
  if (Option.isNone(meta) || meta.value.environmentId !== input.environmentId) return null;
  const hash = yield* repo.getRunnerSecretHash(meta.value).pipe(Effect.orElseSucceed(() => null));
  if (
    hash === null ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    !NodeCrypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(hashToken(token), "hex"))
  )
    return null;
  const isRunnerBindingActive = RunnerScheduledTasks.checkBinding(links, meta.value, hash);
  return { hash, meta: meta.value, isRunnerBindingActive };
});

const handleRunnerValidate = Effect.fn("TeamGitHubHttp.validateRunnerTurn")(function* (
  links: PeerLinks["Service"],
) {
  const httpRequest = yield* HttpServerRequest.HttpServerRequest;
  const parsed = RunnerBinding.decodeValidateRequest(
    yield* httpRequest.text.pipe(Effect.orElseSucceed(() => "")),
  );
  if (Option.isNone(parsed)) return jsonResponse(400, { code: "invalid_request" });
  const input = parsed.value;
  const auth = yield* runnerTurnSecret(httpRequest, input.request, links);
  const team = yield* TeamService.TeamService;
  const forbidden = () => jsonResponse(403, { code: "forbidden" });
  if (
    auth === null ||
    !(yield* auth.isRunnerBindingActive) ||
    !(yield* team.validateRunnerScheduledTurn(input.request, input.leaseVersion, auth.hash))
  )
    return forbidden();
  const operation = input.mcpOperation;
  if (operation !== undefined) {
    const { meta } = auth;
    if (operation._tag === "environment" && operation.environmentId !== meta.environmentId) {
      return forbidden();
    }
    if (operation._tag !== "environment" && operation._tag !== "readSnoozes") {
      const target = yield* team.getThreadAttribution(operation.threadId);
      if (
        Option.isNone(target) ||
        target.value.teamId !== meta.teamId ||
        target.value.executionEnvironmentId !== meta.environmentId
      )
        return forbidden();
    }
    const actor: TeamService.TeamActor =
      meta.ownerMemberId === null
        ? {
            kind: "team_automation",
            principal: {
              taskId: meta.taskId,
              teamId: meta.teamId,
              environmentId: meta.environmentId,
              projectId: input.request.projectId,
              viewId: meta.viewId,
              mcpAccessLevel: meta.mcpAccessLevel,
            },
          }
        : { kind: "member", memberId: meta.ownerMemberId };
    if (operation._tag === "readSnoozes") {
      return jsonResponse(
        200,
        (yield* team.listActorThreadSnoozes(actor, operation.threadIds)) ?? [],
      );
    }
    if (operation._tag === "setSnooze") {
      const update = yield* Effect.result(
        team.updateActorThreadSnooze({
          actor,
          threadId: operation.threadId,
          snoozedUntil: operation.snoozedUntil,
          expiredOnly: operation.expiredOnly,
        }),
      );
      return update._tag === "Success"
        ? HttpServerResponse.empty({ status: 204, headers: NO_STORE_HEADERS })
        : forbidden();
    }
    const check =
      operation._tag === "environment"
        ? team.assertActorCanAccessEnvironment(actor, operation.environmentId)
        : operation._tag === "postThread"
          ? team
              .assertActorCanPostInThread(actor, operation.threadId)
              .pipe(
                Effect.andThen(
                  team.assertActorCanExecuteOnThreadEnvironment(actor, operation.threadId),
                ),
              )
          : team.assertActorCanReadThread(actor, operation.threadId);
    if ((yield* Effect.result(check))._tag === "Failure") return forbidden();
  }
  if (input.runId !== undefined) {
    const attributed = yield* Effect.result(
      team.recordScheduledTurn({
        ...input.request,
        turnId: input.runId,
        memberId: auth.meta.ownerMemberId,
      }),
    );
    if (attributed._tag === "Failure") return forbidden();
    if (input.request.isNewThread) {
      yield* team.publishTeamAutomationThreadAttributed(input.request.threadId);
    }
  }
  return HttpServerResponse.empty({ status: 204, headers: NO_STORE_HEADERS });
});

const handleRunnerPrepare = Effect.fn("TeamGitHubHttp.prepareRunnerTurn")(function* (
  links: PeerLinks["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = extractBearerToken(request);
  const unauthorized = () =>
    jsonResponse(403, {
      code: "forbidden",
      message: "The attached runner credential is required.",
    });
  if (request.headers.origin !== undefined || token === null) return unauthorized();
  const parsed = decodeRunnerPrepareRequest(
    yield* request.text.pipe(Effect.orElseSucceed(() => "")),
  );
  if (Option.isNone(parsed)) return jsonResponse(400, { code: "invalid_request" });
  const input = parsed.value;
  const auth = yield* runnerTurnSecret(request, input, links);
  if (auth === null) return unauthorized();
  if (!(yield* auth.isRunnerBindingActive)) {
    return jsonResponse(403, {
      code: "forbidden",
      message: "The attached runner peer session is inactive.",
    });
  }
  const { hash, meta } = auth;
  const team = yield* TeamService.TeamService;
  const provider = yield* Effect.result(
    team.loadRunnerProvider(meta.teamId, input.providerInstanceId),
  );
  if (provider._tag === "Failure") {
    return jsonResponse(403, { code: "forbidden", message: provider.failure.message });
  }
  const prepared = yield* Effect.result(team.prepareRunnerScheduledTurn(input, hash));
  if (prepared._tag === "Failure") {
    return jsonResponse(403, {
      code:
        prepared.failure.requiredPermission === "team:scheduled_owner_inactive"
          ? "inactive_owner"
          : "forbidden",
      message: prepared.failure.message,
    });
  }
  const { teamId, memberId, leaseVersion, mcpAccessLevel } = prepared.success;
  const authorKind = memberId === null ? "team_automation" : "member";
  const credentials = yield* Effect.serviceOption(TeamGitHubRepository.TeamGitHubRepository);
  if (Option.isNone(credentials)) return jsonResponse(503, { code: "unavailable" });
  const configured =
    memberId === null
      ? false
      : yield* credentials.value.getMemberCredential(memberId).pipe(
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => true),
        );
  const broker = yield* TeamGitHubBroker.TeamGitHubBroker;
  const githubLease = yield* broker.issueRemoteTurnLease({
    teamId,
    environmentId: input.environmentId,
    threadId: input.threadId,
    turnId: input.turnId,
    authorKind,
    authorMemberId: memberId,
    runnerScheduledTurn: {
      request: input,
      leaseVersion,
      runnerHash: hash,
      isRunnerBindingActive: auth.isRunnerBindingActive,
    },
  });
  const rejectPreparedTurn = Effect.fn("TeamGitHubHttp.rejectPreparedTurn")(function* (
    message: string,
  ) {
    if (githubLease.leaseId !== null) {
      yield* broker.revokeRemoteTurnLease({ teamId, leaseId: githubLease.leaseId });
    }
    yield* team.rollbackRecordedTurnAttribution(input);
    if (input.isNewThread) yield* team.rollbackPreparedThreadAttribution(input.threadId);
    return jsonResponse(403, { code: "forbidden", message });
  });
  if (!(yield* team.validateRunnerScheduledTurn(input, leaseVersion, hash))) {
    return yield* rejectPreparedTurn("The runner is not authorized for this scheduled turn.");
  }
  if (configured && !githubLease.hasCredential) {
    return yield* rejectPreparedTurn("GitHub reconnect required");
  }
  const manager = Option.getOrUndefined(yield* Effect.serviceOption(TeamProviderManager));
  let providerLease: TeamProviderLeaseResponse | null = null;
  let providerProxyToken: string | null = null;
  const strategy = provider.success.provider.deliveryStrategy;
  if (manager !== undefined && strategy === "token-lease") {
    providerLease = yield* manager
      .getLeasedAccessToken(input.providerInstanceId, {
        actingMemberId: memberId,
      })
      .pipe(Effect.orElseSucceed(() => null));
  } else if (manager !== undefined && strategy === "proxy") {
    const expiresAt = (yield* Clock.currentTimeMillis) + 60 * 60 * 1000;
    const credentials = yield* manager.issueInternalProxySessionToken({
      virtualInstanceId: input.providerInstanceId,
      providerSessionId: runnerProxySessionId(input),
      memberId,
      runnerAuthorization: Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          now < expiresAt
            ? auth.isRunnerBindingActive.pipe(
                Effect.flatMap((active) =>
                  active
                    ? team.validateRunnerScheduledTurn(input, leaseVersion, hash)
                    : Effect.succeed(false),
                ),
              )
            : Effect.succeed(false),
        ),
      ),
    });
    providerProxyToken = credentials?.T3_TEAM_PROXY_TOKEN ?? null;
  }
  if (
    (strategy === "proxy" && providerProxyToken === null) ||
    (strategy === "token-lease" && providerLease === null)
  ) {
    return yield* rejectPreparedTurn("The team provider credential is unavailable.");
  }
  return jsonResponse(200, {
    authorKind,
    authorMemberId: memberId,
    mcpAccessLevel,
    viewId: meta.viewId,
    leaseVersion,
    provider: provider.success,
    providerLease,
    providerProxyToken,
    githubLease,
  });
});

const handleRunnerComplete = Effect.fn("TeamGitHubHttp.completeRunnerTurn")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = extractBearerToken(request);
  if (request.headers.origin !== undefined || token === null)
    return jsonResponse(403, { code: "forbidden" });
  const input = decodeRunnerPrepareRequest(
    yield* request.text.pipe(Effect.orElseSucceed(() => "")),
  );
  if (Option.isNone(input)) return jsonResponse(400, { code: "invalid_request" });
  const manager = Option.getOrUndefined(yield* Effect.serviceOption(TeamProviderManager));
  if (
    manager === undefined ||
    !(yield* manager.revokeRunnerProxyToken(token, runnerProxySessionId(input.value)))
  ) {
    return jsonResponse(403, { code: "forbidden" });
  }
  return HttpServerResponse.empty({ status: 204, headers: NO_STORE_HEADERS });
});

const handleResolveRemoteLease = Effect.fn("TeamGitHubHttp.resolve")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rawBody = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
  const parsed = decodeResolveRequest(rawBody);
  if (Option.isNone(parsed)) {
    return jsonResponse(400, {
      code: "invalid_input",
      message: "Invalid GitHub turn lease resolve request.",
    });
  }
  const broker = yield* TeamGitHubBroker.TeamGitHubBroker;
  const resolved = yield* broker.resolveRemoteTurnLease(parsed.value);
  if (resolved === null) {
    return jsonResponse(403, {
      code: "lease_revoked",
      message: "GitHub turn credential lease is invalid, expired, or has been revoked.",
    });
  }
  return jsonResponse(200, resolved);
});

const handleRenewRemoteLease = Effect.fn("TeamGitHubHttp.renew")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rawBody = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
  const parsed = decodeResolveRequest(rawBody);
  if (Option.isNone(parsed)) {
    return jsonResponse(400, {
      code: "invalid_input",
      message: "Invalid GitHub turn lease renew request.",
    });
  }
  const broker = yield* TeamGitHubBroker.TeamGitHubBroker;
  const renewed = yield* broker.renewRemoteTurnLease(parsed.value);
  if (renewed === null) {
    return jsonResponse(403, {
      code: "lease_revoked",
      message: "GitHub turn credential lease is invalid, expired, or has been revoked.",
    });
  }
  return jsonResponse(200, renewed);
});

const handleRevokeRemoteLease = Effect.fn("TeamGitHubHttp.revoke")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rawBody = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
  const parsed = decodeRevokeRequest(rawBody);
  if (Option.isNone(parsed)) {
    return jsonResponse(400, {
      code: "invalid_input",
      message: "Invalid GitHub turn lease revoke request.",
    });
  }
  const broker = yield* TeamGitHubBroker.TeamGitHubBroker;
  const payload = parsed.value;

  // Remote execution environments can revoke their own single-turn lease directly using the lease token.
  if (payload.leaseId !== undefined && payload.leaseToken !== undefined) {
    const revoked = yield* broker.revokeRemoteTurnLease({
      leaseId: payload.leaseId,
      leaseToken: payload.leaseToken,
      ...(payload.environmentId !== undefined ? { environmentId: payload.environmentId } : {}),
      ...(payload.threadId !== undefined ? { threadId: payload.threadId } : {}),
      ...(payload.turnId !== undefined ? { turnId: payload.turnId } : {}),
    });
    return jsonResponse(200, { revoked });
  }

  const auth = yield* authenticateLeaseCaller(request);
  if (!auth.ok) {
    return jsonResponse(auth.status, { code: auth.code, message: auth.message });
  }
  if (!auth.scopes.includes(AuthOrchestrationOperateScope)) {
    return jsonResponse(403, {
      code: "forbidden",
      message: "Session lacks orchestration:operate scope required to revoke GitHub turn leases.",
    });
  }
  const teamRepo = yield* TeamRepository.TeamRepository;
  const revoked = yield* broker.revokeRemoteTurnLease({
    teamId: auth.team.id,
    ...(payload.leaseId !== undefined ? { leaseId: payload.leaseId } : {}),
    ...(payload.environmentId !== undefined ? { environmentId: payload.environmentId } : {}),
    ...(payload.threadId !== undefined ? { threadId: payload.threadId } : {}),
    ...(payload.turnId !== undefined ? { turnId: payload.turnId } : {}),
    // Owner/admin may revoke any team turn lease; modo may revoke their own leases or leases on
    // unlocked readable threads they can interrupt; regular members may only revoke their own.
    ...(isTeamAdminRole(auth.member.role)
      ? {}
      : auth.member.role === "modo"
        ? {
            authorizeLease: Effect.fn("TeamGitHubHttp.authorizeModoLeaseRevoke")(function* (lease) {
              if (lease.authorKind === "member" && lease.authorMemberId === auth.member.id) {
                return true;
              }
              const environment = yield* teamRepo
                .getEnvironmentByEnvironmentId(lease)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (
                Option.isNone(environment) ||
                !canMemberAccessTeamEnvironment(auth.member, environment.value)
              )
                return false;
              const threadAttrOpt = yield* teamRepo
                .getThreadAttribution(lease.threadId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isNone(threadAttrOpt) || threadAttrOpt.value.teamId !== auth.team.id) {
                return false;
              }
              const viewOpt = yield* teamRepo
                .getViewById(threadAttrOpt.value.viewId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              const view =
                Option.isSome(viewOpt) && viewOpt.value.teamId === auth.team.id
                  ? viewOpt.value
                  : null;
              return canMemberInterruptTeamTurn({
                member: auth.member,
                attribution: threadAttrOpt.value,
                view,
                activeTurnAuthorMemberId: lease.authorMemberId,
              });
            }),
          }
        : { authorizedMemberId: auth.member.id }),
  });
  return jsonResponse(200, { revoked });
});

const handleGitHubOAuthCallback = Effect.fn("TeamGitHubHttp.oauthCallback")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const teamService = yield* TeamService.TeamService;
  const parsedUrl = new URL(request.url, "http://localhost");
  const code = parsedUrl.searchParams.get("code");
  const state = parsedUrl.searchParams.get("state");
  const error = parsedUrl.searchParams.get("error");
  const errorDescription = parsedUrl.searchParams.get("error_description");
  const callbackSession = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  const callbackSessionId = Option.isSome(callbackSession) ? callbackSession.value.sessionId : null;

  const result = yield* Effect.result(
    teamService.completeGitHubOAuthCallback({
      code,
      state,
      error,
      errorDescription,
      callbackSessionId,
    }),
  );

  if (result._tag === "Success") {
    const html =
      result.success.status === "connected"
        ? TeamGitHubOAuth.renderGitHubOAuthCallbackHtml({
            ok: true,
            githubLogin: result.success.identity.githubLogin,
            mode: result.success.mode,
          })
        : TeamGitHubOAuth.renderGitHubOAuthCallbackHtml({
            ok: "confirm",
            confirmationCode: result.success.confirmationCode,
          });
    return HttpServerResponse.text(html, {
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: OAUTH_HTML_HEADERS,
    });
  }

  const err = result.failure;
  const status =
    err.code === "forbidden"
      ? 403
      : err.code === "github_oauth_state_invalid" ||
          err.code === "invalid_input" ||
          err.code === "github_oauth_not_configured"
        ? 400
        : err.code === "github_oauth_failed" || err.code === "github_verification_failed"
          ? 502
          : 500;
  const html = TeamGitHubOAuth.renderGitHubOAuthCallbackHtml({
    ok: false,
    message: err.message,
  });
  return HttpServerResponse.text(html, {
    status,
    contentType: "text/html; charset=utf-8",
    headers: OAUTH_HTML_HEADERS,
  });
});

export const layer = Layer.mergeAll(
  HttpRouter.add("POST", GITHUB_LEASE_ISSUE_PATH, handleIssueRemoteLease()),
  HttpRouter.add("POST", GITHUB_LEASE_RESOLVE_PATH, handleResolveRemoteLease()),
  HttpRouter.add("POST", GITHUB_LEASE_RENEW_PATH, handleRenewRemoteLease()),
  HttpRouter.add("POST", GITHUB_LEASE_REVOKE_PATH, handleRevokeRemoteLease()),
  HttpRouter.add("GET", GITHUB_OAUTH_CALLBACK_PATH, handleGitHubOAuthCallback()),
);

export const runnerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const links = yield* PeerLinks;
    return Layer.mergeAll(
      HttpRouter.add("POST", RunnerBinding.RUNNER_BINDING_PATH, handleRunnerBinding()),
      HttpRouter.add("POST", "/api/team/runner/scheduled-turn/prepare", handleRunnerPrepare(links)),
      HttpRouter.add(
        "POST",
        "/api/team/runner/scheduled-turn/validate",
        handleRunnerValidate(links),
      ),
      HttpRouter.add("POST", "/api/team/runner/scheduled-turn/complete", handleRunnerComplete()),
      HttpRouter.add(
        "POST",
        "/api/team/github-lease/issue-scheduled",
        handleIssueScheduledLease(links),
      ),
    );
  }),
);
