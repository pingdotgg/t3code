import {
  CabriCodeAuthError,
  CabriCodeCloudApi,
  CabriCodeCloudAuth,
  type CabriCodeInvitationPreview,
  CabriCodeNotFoundError,
  CabriCodePrincipal,
  CabriCodeSessionAuth,
} from "@t3tools/contracts/cabricodeCloud";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { type AuditHeaders, requestHeaders } from "../auth/audit.ts";
import { findPendingInvitation } from "../auth/auth.ts";
import * as Bootstrap from "../auth/Bootstrap.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import * as Issues from "../issues/Issues.ts";
import * as IssueStream from "../issues/IssueStream.ts";

/** Resolves the caller's credential again: false once it stopped standing for them. */
class CredentialHolds extends Context.Reference<Effect.Effect<boolean, CloudDb.CloudDbError>>(
  "@cabricode/cloud/http/cloudApi/CredentialHolds",
  { defaultValue: () => Effect.succeed(false) },
) {}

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
            };
      }
      const caller = yield* identity.verifyCloudToken(token);
      return Option.isNone(caller) ? null : { userId: caller.value.userId, environment: null };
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

const layerSessionAuth = Layer.effect(
  CabriCodeSessionAuth,
  Effect.gen(function* () {
    const identity = yield* IdentityProvider.IdentityProvider;
    return {
      bearer: Effect.fn("CloudApi.sessionBearer")(function* (httpEffect, { credential }) {
        const caller = yield* CloudDb.dieOnDatabaseError(
          identity.verifySessionJwt(Redacted.value(credential).trimStart()),
        );
        if (Option.isNone(caller)) {
          return yield* new CabriCodeAuthError({ detail: "Sign in to continue." });
        }
        return yield* httpEffect.pipe(
          Effect.provideService(CabriCodePrincipal, {
            userId: caller.value.userId,
            environment: null,
          }),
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
        Effect.fn("CloudApi.bootstrapSetup")(function* ({ payload }) {
          return yield* bootstrap.setup(payload, yield* requestHeaders);
        }, CloudDb.dieOnDatabaseError),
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

// shortcut: shared conversations answer 404 until their service exists, replace both groups then.
const sharingUnavailable = Effect.fail(
  new CabriCodeNotFoundError({ detail: "Shared conversations are not available yet." }),
);

const layerSharedThreads = HttpApiBuilder.group(CabriCodeCloudApi, "sharedThreads", (handlers) =>
  handlers
    .handle("create", () => sharingUnavailable)
    .handle("list", () => sharingUnavailable)
    .handle("revoke", () => sharingUnavailable),
);

const layerSharedThreadReader = HttpApiBuilder.group(
  CabriCodeCloudApi,
  "sharedThreadReader",
  (handlers) => handlers.handle("read", () => sharingUnavailable),
);

export const layer = HttpApiBuilder.layer(CabriCodeCloudApi).pipe(
  Layer.provide([
    layerBootstrap,
    layerInvitations,
    layerOrgs,
    layerIssueScopes,
    layerIssues,
    layerSharedThreads,
    layerSharedThreadReader,
  ]),
  Layer.provide([layerAuth, layerSessionAuth]),
);
