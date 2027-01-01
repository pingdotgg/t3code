import {
  CabriCodeAuthError,
  CabriCodeCloudApi,
  CabriCodeCloudAuth,
  CabriCodeForbiddenError,
  type CabriCodeInvitationPreview,
  CabriCodeNotFoundError,
  CabriCodePrincipal,
  CabriCodeRateLimitError,
  CabriCodeSessionAuth,
  CabriCodeValidationError,
  SHARED_THREAD_MAX_BYTES,
} from "@t3tools/contracts/cabricodeCloud";
import * as Context from "effect/Context";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as AccountService from "../account/AccountService.ts";
import * as OrgThemeService from "../admin/OrgThemeService.ts";
import * as BudgetService from "../analytics/BudgetService.ts";
import * as UsageIngestService from "../analytics/UsageIngestService.ts";
import * as AccountProviderCredentials from "../auth/AccountProviderCredentials.ts";
import { type AuditHeaders, requestHeaders } from "../auth/audit.ts";
import { findPendingInvitation } from "../auth/auth.ts";
import * as Bootstrap from "../auth/Bootstrap.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import { loadOrgSettings } from "../auth/orgSettings.ts";
import { listEnabledProviders } from "../auth/sso.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import * as IssueDispatchService from "../issues/IssueDispatchService.ts";
import * as Issues from "../issues/Issues.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import * as Handoffs from "../multiplayer/Handoffs.ts";
import * as PresenceHub from "../multiplayer/PresenceHub.ts";
import * as Sandboxes from "../sandboxes/Sandboxes.ts";
import * as SharedThreads from "../sharing/SharedThreads.ts";
import * as OrgSkills from "../skills/OrgSkills.ts";
import { neverCache } from "./relayApi.ts";

/** Resolves the caller's credential again: false once it stopped standing for them. */
class CredentialHolds extends Context.Reference<Effect.Effect<boolean, CloudDb.CloudDbError>>(
  "@cabricode/cloud/http/cloudApi/CredentialHolds",
  { defaultValue: () => Effect.succeed(false) },
) {}

/** The session behind the JWT, which only `CabriCodeSessionAuth` provides. */
export class SessionId extends Context.Reference<string>(
  "@cabricode/cloud/http/cloudApi/SessionId",
  {
    defaultValue: () => "",
  },
) {}

/**
 * Answers a declared 429 by itself, because an encoded error cannot carry the `Retry-After` header.
 */
export const answerRateLimit = <A, E, R>(
  effect: Effect.Effect<A, E | CabriCodeRateLimitError, R>,
): Effect.Effect<
  A | HttpServerResponse.HttpServerResponse,
  Exclude<E, CabriCodeRateLimitError>,
  R
> =>
  effect.pipe(
    Effect.catch((error) =>
      isRateLimited(error)
        ? Effect.succeed(
            HttpServerResponse.jsonUnsafe(encodeRateLimit(error), {
              status: 429,
              headers: { "retry-after": String(error.retryAfterSeconds) },
            }),
          )
        : Effect.fail(error as Exclude<E, CabriCodeRateLimitError>),
    ),
  );
const isRateLimited = Schema.is(CabriCodeRateLimitError);
const encodeRateLimit = Schema.encodeSync(CabriCodeRateLimitError);

const layerAuth = Layer.effect(
  CabriCodeCloudAuth,
  Effect.gen(function* () {
    const identity = yield* IdentityProvider.IdentityProvider;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const resolve = Effect.fn("CloudApi.resolvePrincipal")(function* (token: string) {
      if (token.startsWith("t3env_")) {
        const link = yield* links.authenticate(token);
        return link === null
          ? null
          : {
              userId: link.ownerUserId,
              environment: { environmentId: link.environmentId, orgId: link.orgId },
              viaApiKey: false,
              signIn: null,
            };
      }
      const caller = yield* identity.verifyCloudToken(token);
      if (Option.isNone(caller)) return null;
      const { userId, session, signIn } = caller.value;
      // `verifyCloudToken` takes nothing else that has no session.
      return { userId, environment: null, viaApiKey: session === null, signIn };
    });
    return {
      bearer: Effect.fn("CloudApi.bearer")(function* (httpEffect, { credential }) {
        const current = resolve(Redacted.value(credential).trimStart());
        const principal = yield* CloudDb.dieOnDatabaseError(current);
        if (principal === null) {
          return yield* new CabriCodeAuthError({ detail: "Sign in to continue." });
        }
        const holds = current.pipe(
          Effect.map(
            (now) =>
              now !== null &&
              now.userId === principal.userId &&
              now.environment?.orgId === principal.environment?.orgId,
          ),
        );
        return yield* httpEffect.pipe(
          Effect.provideService(CabriCodePrincipal, principal),
          Effect.provideService(CredentialHolds, holds),
        );
      }),
    };
  }),
);

export const layerSessionAuth = Layer.effect(
  CabriCodeSessionAuth,
  Effect.gen(function* () {
    const identity = yield* IdentityProvider.IdentityProvider;
    return {
      bearer: Effect.fn("CloudApi.sessionBearer")(function* (httpEffect, { credential, endpoint }) {
        const caller = yield* CloudDb.dieOnDatabaseError(
          identity.verifySessionJwt(Redacted.value(credential).trimStart()),
        );
        const session = Option.getOrNull(caller)?.session;
        if (Option.isNone(caller) || !session) {
          return yield* new CabriCodeAuthError({ detail: "Sign in to continue." });
        }
        return yield* httpEffect.pipe(
          Effect.provideService(CabriCodePrincipal, {
            userId: caller.value.userId,
            environment: null,
            viaApiKey: false,
            signIn: caller.value.signIn,
          }),
          Effect.provideService(SessionId, session.id),
          // Here, where the caller is known: nobody else gets to send more than the default.
          endpoint.identifier === "create"
            ? Effect.provideService(
                HttpIncomingMessage.MaxBodySize,
                ByteSize.bytes(SHARED_THREAD_MAX_BYTES),
              )
            : (effect) => effect,
        );
      }),
    };
  }),
);

const layerBootstrap = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "bootstrap",
  Effect.fnUntraced(function* (handlers) {
    const bootstrap = yield* Bootstrap.Bootstrap;
    return handlers
      .handle("status", () =>
        bootstrap.setupRequired.pipe(
          Effect.map((setupRequired) => ({ setupRequired })),
          CloudDb.dieOnDatabaseError,
        ),
      )
      .handle(
        "setup",
        Effect.fn("CloudApi.bootstrapSetup")(
          function* ({ payload }) {
            return yield* bootstrap.setup(payload, yield* requestHeaders);
          },
          CloudDb.dieOnDatabaseError,
          answerRateLimit,
        ),
      );
  }),
);

const layerInvitations = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "invitations",
  Effect.fnUntraced(function* (handlers) {
    const db = yield* CloudDb.CloudDb;
    return handlers.handle(
      "preview",
      Effect.fn("CloudApi.previewInvitation")(function* ({ params }) {
        const invitation = yield* db.run("preview-invitation", (tx) =>
          findPendingInvitation(tx, params.id),
        );
        if (!invitation) {
          return yield* new CabriCodeNotFoundError({ detail: "Invitation not found." });
        }
        return {
          id: invitation.id,
          organizationName: invitation.organizationName,
          email: invitation.email,
          role: (invitation.role ?? "member") as CabriCodeInvitationPreview["role"],
          expiresAt: invitation.expiresAt.toISOString(),
        };
      }, CloudDb.dieOnDatabaseError),
    );
  }),
);

const layerOrgs = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "orgs",
  Effect.fnUntraced(function* (handlers) {
    const access = yield* IssueAccess.IssueAccess;
    return handlers.handle("list", () =>
      CabriCodePrincipal.pipe(
        Effect.flatMap(access.listOrgs),
        Effect.map((orgs) => ({ orgs: orgs.map(({ org }) => org) })),
        CloudDb.dieOnDatabaseError,
      ),
    );
  }),
);

/** Runs `use` as the account signed in with the session. */
export const asAccount = <A, E>(
  use: (caller: AccountService.AccountCaller) => Effect.Effect<A, E>,
) =>
  Effect.all({
    principal: CabriCodePrincipal,
    sessionId: SessionId,
    headers: requestHeaders,
  }).pipe(
    Effect.flatMap(({ principal, ...rest }) => use({ userId: principal.userId, ...rest })),
    CloudDb.dieOnDatabaseError,
  );

const layerAccount = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "account",
  Effect.fnUntraced(function* (handlers) {
    const account = yield* AccountService.AccountService;
    const providerCredentials = yield* AccountProviderCredentials.AccountProviderCredentials;
    return handlers
      .handle("getActiveOrg", () => asAccount(account.getActiveOrg))
      .handle("setActiveOrg", ({ payload }) =>
        asAccount((caller) => account.setActiveOrg(caller, payload.organizationId)),
      )
      .handle("leaveOrg", ({ params }) =>
        asAccount((caller) => account.leaveOrg(caller, params.orgId)),
      )
      .handle("changePassword", ({ payload }) =>
        asAccount((caller) => account.changePassword(caller, payload)).pipe(answerRateLimit),
      )
      .handle("listSessions", () =>
        asAccount(account.listSessions).pipe(Effect.map((sessions) => ({ sessions }))),
      )
      .handle("revokeSession", ({ params }) =>
        asAccount((caller) => account.revokeSession(caller, params.sessionId)).pipe(
          Effect.as({ revoked: true as const }),
        ),
      )
      .handle("listProviderCredentials", () =>
        neverCache.pipe(
          Effect.andThen(asAccount(providerCredentials.list)),
          Effect.map((credentials) => ({ credentials })),
        ),
      )
      .handle("saveProviderCredential", ({ payload }) =>
        neverCache.pipe(
          Effect.andThen(asAccount((caller) => providerCredentials.save(caller, payload))),
        ),
      )
      .handle("deleteProviderCredential", ({ params }) =>
        neverCache.pipe(
          Effect.andThen(
            asAccount((caller) => providerCredentials.delete(caller, params.credentialId)),
          ),
        ),
      );
  }),
);

const layerSsoDiscovery = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "ssoDiscovery",
  Effect.fnUntraced(function* (handlers) {
    const db = yield* CloudDb.CloudDb;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    return handlers.handle("list", () =>
      db.run("list-enabled-sso-providers", listEnabledProviders).pipe(
        Effect.map((providers) => ({ providers, authOrigin: publicOrigin })),
        CloudDb.dieOnDatabaseError,
      ),
    );
  }),
);

/** Runs `use` as the caller. */
const asCaller = <A, E>(use: (principal: IssueAccess.Principal) => Effect.Effect<A, E>) =>
  CabriCodePrincipal.pipe(Effect.flatMap(use), CloudDb.dieOnDatabaseError);

/** Like `asCaller`, for a change that goes into the audit log. */
const asAuditedCaller = <A, E>(
  use: (principal: IssueAccess.Principal, headers: AuditHeaders) => Effect.Effect<A, E>,
) =>
  requestHeaders.pipe(
    Effect.flatMap((headers) => asCaller((principal) => use(principal, headers))),
  );

const layerIssueScopes = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "issueScopes",
  Effect.fnUntraced(function* (handlers) {
    const issues = yield* Issues.Issues;
    return handlers
      .handle("list", () => asCaller(issues.listScopes))
      .handle("create", ({ params, payload }) =>
        asAuditedCaller((caller, headers) =>
          issues.createScope(caller, params.orgId, payload, headers),
        ),
      )
      .handle("listRepoBindings", ({ params }) =>
        asCaller((caller) =>
          issues
            .listRepoBindings(caller, params.orgId)
            .pipe(Effect.map((bindings) => ({ bindings }))),
        ),
      )
      .handle("setRepoBinding", ({ params, payload }) =>
        asAuditedCaller((caller, headers) =>
          issues.setRepoBinding(caller, params.orgId, payload, headers),
        ),
      )
      .handle("removeRepoBinding", ({ params, query }) =>
        asAuditedCaller((caller, headers) =>
          issues.removeRepoBinding(caller, params.orgId, query.canonicalRepoKey, headers),
        ),
      );
  }),
);

const layerIssues = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "issues",
  Effect.fnUntraced(function* (handlers) {
    const issues = yield* Issues.Issues;
    const stream = yield* IssueStream.IssueStream;
    return handlers
      .handle("list", ({ params, query }) =>
        asCaller((caller) => issues.list(caller, params.scopeKey, query)),
      )
      .handle("create", ({ params, payload }) =>
        asCaller((caller) => issues.create(caller, params.scopeKey, payload)),
      )
      .handle("candidates", ({ params, query }) =>
        asCaller((caller) => issues.candidates(caller, params.scopeKey, query.query)),
      )
      .handle("templates", ({ params }) =>
        asCaller((caller) => issues.listTemplates(caller, params.scopeKey)),
      )
      .handle("get", ({ params }) => asCaller((caller) => issues.get(caller, params)))
      .handle("update", ({ params, payload }) =>
        asCaller((caller) => issues.update(caller, params, payload)),
      )
      .handle("setState", ({ params, payload }) =>
        asCaller((caller) => issues.setState(caller, params, payload.state)),
      )
      .handle("comments", ({ params, query }) =>
        asCaller((caller) => issues.comments(caller, params, query.cursor)),
      )
      .handle("comment", ({ params, payload }) =>
        asCaller((caller) => issues.comment(caller, params, payload.body)),
      )
      .handle("setReaction", ({ params, payload }) =>
        asCaller((caller) => issues.setReaction(caller, params, payload)),
      )
      .handle("threadLinks", ({ params }) =>
        asCaller((caller) =>
          issues.threadLinks(caller, params).pipe(Effect.map((links) => ({ links }))),
        ),
      )
      .handle("linkThread", ({ params, payload }) =>
        asCaller((caller) => issues.linkThread(caller, params, payload)),
      )
      .handle("unlinkThread", ({ params, query }) =>
        asCaller((caller) => issues.unlinkThread(caller, params, query)),
      )
      .handle("syncThreadLinks", ({ params, payload }) =>
        asCaller((caller) =>
          issues.syncThreadLinks(caller, params.orgId, params.environmentId, payload.links),
        ),
      )
      .handle("stream", ({ params }) =>
        Effect.flatMap(CredentialHolds, (holds) =>
          asCaller((caller) => stream.open(caller, params.orgId, holds)),
        ),
      );
  }),
);

const layerEnvironmentPosture = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "environmentPosture",
  Effect.fnUntraced(function* (handlers) {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    return handlers.handle(
      "report",
      Effect.fn("CloudApi.reportPosture")(function* ({ params, payload }) {
        const { userId, environment } = yield* CabriCodePrincipal;
        if (environment?.environmentId !== params.environmentId) {
          return yield* new CabriCodeForbiddenError({
            detail: "Only the machine itself can report its state.",
          });
        }
        yield* CloudDb.dieOnDatabaseError(links.recordPosture({ userId, ...environment }, payload));
      }),
    );
  }),
);

const layerIssueDispatchClient = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "issueDispatchClient",
  Effect.fnUntraced(function* (handlers) {
    const dispatches = yield* IssueDispatchService.IssueDispatchService;
    return handlers
      .handle("dispatch", ({ params, payload }) =>
        asAuditedCaller((caller, headers) => dispatches.dispatch(caller, params, payload, headers)),
      )
      .handle("listQueued", ({ params }) =>
        asCaller((caller) =>
          dispatches
            .listQueued(caller, params.environmentId)
            .pipe(Effect.map((queued) => ({ dispatches: queued }))),
        ),
      )
      .handle("claim", ({ params }) => asCaller((caller) => dispatches.claim(caller, params)))
      .handle("complete", ({ params, payload }) =>
        asAuditedCaller((caller, headers) => dispatches.complete(caller, params, payload, headers)),
      );
  }),
);

const layerUsageReports = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "usageReports",
  Effect.fnUntraced(function* (handlers) {
    const usage = yield* UsageIngestService.UsageIngestService;
    return handlers.handle("report", ({ payload }) =>
      asCaller((caller) => usage.report(caller, payload)).pipe(answerRateLimit),
    );
  }),
);

const layerBudgetStatus = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "budgetsClient",
  Effect.fnUntraced(function* (handlers) {
    const budgets = yield* BudgetService.BudgetService;
    return handlers.handle("status", ({ params }) =>
      asCaller((caller) =>
        budgets.status(caller, params.orgId).pipe(Effect.map((found) => ({ budgets: found }))),
      ),
    );
  }),
);

const layerOrgWorkspaceDefaults = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "orgWorkspaceDefaults",
  Effect.fnUntraced(function* (handlers) {
    const themes = yield* OrgThemeService.OrgThemeService;
    return handlers.handle("get", ({ params }) =>
      asCaller((caller) => themes.read(caller, params.orgId)),
    );
  }),
);

const layerOrgSkills = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "orgSkillsClient",
  Effect.fnUntraced(function* (handlers) {
    const orgSkills = yield* OrgSkills.OrgSkills;
    return handlers.handle("list", ({ params }) =>
      asCaller((caller) => orgSkills.listVisible(caller, params.orgId)),
    );
  }),
);

const layerSharedThreads = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "sharedThreads",
  Effect.fnUntraced(function* (handlers) {
    const sharing = yield* SharedThreads.SharedThreads;
    return handlers
      .handle("create", ({ params, payload }) =>
        neverCache.pipe(
          Effect.andThen(
            asAuditedCaller((caller, headers) =>
              sharing.create(caller, params.orgId, payload, headers),
            ),
          ),
          answerRateLimit,
        ),
      )
      .handle("list", ({ params, query }) =>
        asCaller((caller) => sharing.list(caller, params.orgId, query)),
      )
      .handle("revoke", ({ params }) =>
        asAuditedCaller((caller, headers) => sharing.revoke(caller, params, headers)),
      );
  }),
);

const layerSharedThreadReader = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "sharedThreadReader",
  Effect.fnUntraced(function* (handlers) {
    const sharing = yield* SharedThreads.SharedThreads;
    return handlers.handle("read", ({ params, headers }) =>
      neverCache.pipe(
        Effect.andThen(sharing.read(params.snapshotId, headers.authorization)),
        CloudDb.dieOnDatabaseError,
      ),
    );
  }),
);

const layerGuestPolicy = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "guestPolicy",
  Effect.fnUntraced(function* (handlers) {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    return handlers.handle("get", ({ params }) =>
      asCaller((caller) =>
        access.requireOrg(caller, params.orgId, "read").pipe(
          Effect.andThen(db.run("load-guest-policy", (tx) => loadOrgSettings(tx, params.orgId))),
          Effect.map(
            ({ allowGuestLinks, maxGuestLinksPerEnv, maxGuestLinkHours, maxGuestPermission }) => ({
              allowGuestLinks,
              maxGuestLinksPerEnv,
              maxGuestLinkHours,
              maxGuestPermission,
            }),
          ),
        ),
      ),
    );
  }),
);

const layerHandoffs = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "handoffsClient",
  Effect.fnUntraced(function* (handlers) {
    const handoffs = yield* Handoffs.Handoffs;
    return handlers
      .handle("send", ({ params, payload }) =>
        asAuditedCaller(({ userId, signIn }, headers) =>
          handoffs.send({ userId, signIn, headers }, params.orgId, payload),
        ).pipe(answerRateLimit),
      )
      .handle("list", ({ params, query }) =>
        asCaller((caller) => handoffs.list(caller, params.orgId, query)),
      )
      .handle("recipients", ({ params }) =>
        asCaller((caller) => handoffs.recipients(caller, params.orgId)),
      )
      .handle("update", ({ params, payload }) =>
        asAuditedCaller(({ userId, signIn }, headers) =>
          handoffs.setStatus({ userId, signIn, headers }, params, payload.status),
        ),
      )
      .handle("delete", ({ params }) =>
        asAuditedCaller(({ userId, signIn }, headers) =>
          handoffs.delete({ userId, signIn, headers }, params),
        ),
      );
  }),
);

const layerPresence = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "presenceClient",
  Effect.fnUntraced(function* (handlers) {
    const presence = yield* PresenceHub.PresenceHub;
    const asPresent = <A, E>(use: (who: PresenceHub.Present) => Effect.Effect<A, E>) =>
      Effect.flatMap(SessionId, (sessionId) =>
        asCaller(({ userId, signIn }) => use({ userId, signIn, sessionId })),
      );
    return handlers
      .handle("locate", ({ params }) =>
        asPresent((who) => presence.locate(who, params.environmentId)),
      )
      .handle("heartbeat", ({ params, payload }) =>
        asPresent((who) => presence.heartbeat(who, params.orgId, payload)),
      )
      .handle("list", ({ params, query }) =>
        asPresent((who) => presence.list(who, params.orgId, query)),
      )
      .handle("leave", ({ params, query }) =>
        asPresent((who) => presence.leave(who, params.orgId, query)),
      );
  }),
);

/** A callback names a sandbox and an error, and anyone may send one. */
const CALLBACK_MAX_BYTES = 64 * 1024;

const layerSandboxes = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "sandboxesClient",
  Effect.fnUntraced(function* (handlers) {
    const sandboxes = yield* Sandboxes.Sandboxes;
    const asMember = <A, E>(
      use: (caller: Parameters<typeof sandboxes.launch>[0]) => Effect.Effect<A, E>,
    ) => asAuditedCaller(({ userId, signIn }, headers) => use({ userId, signIn, headers }));
    return handlers
      .handle("listTemplates", ({ params }) =>
        asMember((caller) =>
          sandboxes
            .listTemplates(caller, params.orgId)
            .pipe(Effect.map((templates) => ({ templates }))),
        ),
      )
      .handle("list", ({ params, query }) =>
        asMember((caller) =>
          sandboxes
            .list(caller, params.orgId, query.all === true)
            .pipe(Effect.map((found) => ({ sandboxes: found }))),
        ),
      )
      .handle("launch", ({ params, payload }) =>
        asMember((caller) => sandboxes.launch(caller, params.orgId, payload)),
      )
      .handle("heartbeat", ({ params }) =>
        asMember((caller) => sandboxes.heartbeat(caller, params)),
      )
      .handle("stop", ({ params }) => asMember((caller) => sandboxes.stop(caller, params)))
      .handleRaw(
        "callback",
        // Raw, because the signature is over the bytes that were sent.
        Effect.fn("CloudApi.sandboxCallback")(function* ({ params, request }) {
          const body = yield* request.text.pipe(
            Effect.provideService(
              HttpIncomingMessage.MaxBodySize,
              ByteSize.bytes(CALLBACK_MAX_BYTES),
            ),
            Effect.tapError((error) => Effect.logDebug("Reading a callback failed", error)),
            Effect.mapError(
              () => new CabriCodeValidationError({ detail: "The callback's body cannot be read." }),
            ),
          );
          yield* sandboxes.receiveCallback(params.instanceId, {
            timestamp: request.headers["x-cabricode-timestamp"],
            signature: request.headers["x-cabricode-signature-256"],
            body,
          });
        }, CloudDb.dieOnDatabaseError),
      );
  }),
);

export const layer = HttpApiBuilder.layer(CabriCodeCloudApi).pipe(
  Layer.provide([
    layerBootstrap,
    layerInvitations,
    layerOrgs,
    layerAccount,
    layerSsoDiscovery,
    layerIssueScopes,
    layerIssues,
    layerEnvironmentPosture,
    layerIssueDispatchClient,
    layerUsageReports,
    layerBudgetStatus,
    layerOrgWorkspaceDefaults,
    layerOrgSkills,
    layerSharedThreads,
    layerSharedThreadReader,
    layerGuestPolicy,
    layerHandoffs,
    layerPresence,
    layerSandboxes,
  ]),
  Layer.provide([layerAuth, layerSessionAuth]),
);
