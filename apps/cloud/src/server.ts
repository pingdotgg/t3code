// oxlint-disable effecttsgo/node-builtin-import -- owns the Node server, whose two hostnames must part before any router.
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { CABRICODE_TUNNEL_CONNECT_PATH } from "@t3tools/contracts/cabricodeTunnel";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { CLIENT_IP_HEADER, pruneAuditLogs } from "./auth/audit.ts";
import * as AccountService from "./account/AccountService.ts";
import * as AdminService from "./admin/AdminService.ts";
import * as AdminTokens from "./admin/AdminTokens.ts";
import * as AnalyticsAdminService from "./admin/AnalyticsAdminService.ts";
import * as AutomationAdminService from "./admin/AutomationAdminService.ts";
import * as InstanceKeysAdminService from "./admin/InstanceKeysAdminService.ts";
import * as IssueAdminService from "./admin/IssueAdminService.ts";
import * as McpCatalogService from "./admin/McpCatalogService.ts";
import * as OrgThemeService from "./admin/OrgThemeService.ts";
import * as PolicyAdminService from "./admin/PolicyAdminService.ts";
import * as ScimAdminService from "./admin/ScimAdminService.ts";
import * as SsoAdminService from "./admin/SsoAdminService.ts";
import * as TeamAdminService from "./admin/TeamAdminService.ts";
import * as WebhookService from "./admin/WebhookService.ts";
import * as BudgetService from "./analytics/BudgetService.ts";
import * as UsageIngestService from "./analytics/UsageIngestService.ts";
import * as AccountProviderCredentials from "./auth/AccountProviderCredentials.ts";
import * as AuthService from "./auth/AuthService.ts";
import * as Bootstrap from "./auth/Bootstrap.ts";
import * as CloudMintSigner from "./auth/CloudMintSigner.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as IdentityProvider from "./auth/IdentityProvider.ts";
import { pruneMfaChallenges } from "./auth/mfa.ts";
import * as MfaService from "./auth/MfaService.ts";
import * as RelayTokens from "./auth/RelayTokens.ts";
import * as SamlService from "./auth/SamlService.ts";
import { pruneSamlAssertions } from "./auth/samlSso.ts";
import * as CloudConfig from "./config.ts";
import * as CloudDb from "./db.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as EnvironmentGrants from "./environments/EnvironmentGrants.ts";
import * as EnvironmentLinker from "./environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as EnvironmentSessions from "./environments/EnvironmentSessions.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import { isTunnelHost } from "./environments/TunnelAllocations.ts";
import * as App from "./http/app.ts";
import * as ChatOps from "./issues/ChatOps.ts";
import { failAbandonedDispatches } from "./issues/dispatches.ts";
import * as IssueAccess from "./issues/IssueAccess.ts";
import * as IssueDispatchService from "./issues/IssueDispatchService.ts";
import * as Issues from "./issues/Issues.ts";
import * as IssueStream from "./issues/IssueStream.ts";
import * as Handoffs from "./multiplayer/Handoffs.ts";
import * as PresenceHub from "./multiplayer/PresenceHub.ts";
import { pruneRateLimits } from "./rateLimits.ts";
import * as Sandboxes from "./sandboxes/Sandboxes.ts";
import * as SandboxTemplates from "./sandboxes/SandboxTemplates.ts";
import * as ScimService from "./scim/ScimService.ts";
import * as SharedThreads from "./sharing/SharedThreads.ts";
import * as OrgSkills from "./skills/OrgSkills.ts";
import { refuseUpgrade } from "./tunnel/refuseUpgrade.ts";
import * as TunnelHttpClient from "./tunnel/TunnelHttpClient.ts";
import * as TunnelProxy from "./tunnel/TunnelProxy.ts";
import * as TunnelRegistry from "./tunnel/TunnelRegistry.ts";
import * as TunnelServer from "./tunnel/TunnelServer.ts";

const layerCrypto = Signature.layerWebCrypto.pipe(
  Layer.provideMerge(Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto)),
);

/** Everything above the database and the configuration. */
export const layerServices = Layer.mergeAll(
  EnvironmentConnector.layer,
  HostRequests.layer,
  Issues.layer,
  IssueDispatchService.layer,
  ChatOps.layer,
  Bootstrap.layer,
  AdminService.layer,
  IssueAdminService.layer,
  AutomationAdminService.layer,
  SsoAdminService.layer,
  PolicyAdminService.layer,
  McpCatalogService.layer,
  OrgThemeService.layer,
  WebhookService.layer,
  AdminTokens.layer,
  AnalyticsAdminService.layer,
  InstanceKeysAdminService.layer,
  UsageIngestService.layer,
  ScimAdminService.layer,
  TeamAdminService.layer,
  ScimService.layer,
  AccountService.layer,
  MfaService.layer,
  AccountProviderCredentials.layer,
  SamlService.layer,
  SharedThreads.layer,
  OrgSkills.layer,
  Handoffs.layer,
  PresenceHub.layer,
  Sandboxes.layer,
  SandboxTemplates.layer,
  TunnelServer.layer,
  TunnelProxy.layer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(EnvironmentLinker.layer, IssueStream.layer, BudgetService.layer),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      EnvironmentLinks.layer,
      EnvironmentGrants.layer,
      RelayTokens.layer,
      IdentityProvider.layer,
      IssueAccess.layer,
    ),
  ),
  Layer.provideMerge(EnvironmentSessions.layer),
  Layer.provideMerge(TunnelHttpClient.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      TunnelRegistry.layer,
      CloudMintSigner.layer,
      DpopProofs.layer,
      AuthService.layer,
    ),
  ),
  Layer.provideMerge(layerCrypto),
);

const prune = Effect.gen(function* () {
  const db = yield* CloudDb.CloudDb;
  const { auditRetentionDays } = yield* CloudConfig.CloudConfig;
  const proofs = yield* DpopProofs.DpopProofs;
  const hostRequests = yield* HostRequests.HostRequests;
  const sharedThreads = yield* SharedThreads.SharedThreads;
  const jobs = [
    proofs.pruneExpired,
    hostRequests.pruneExpired,
    sharedThreads.pruneExpired,
    db.run("prune-audit-logs", (tx) => pruneAuditLogs(tx, auditRetentionDays)),
    db.run("prune-webhook-deliveries", (tx) =>
      WebhookService.pruneWebhookDeliveries(tx, auditRetentionDays),
    ),
    db.run("prune-rate-limits", pruneRateLimits),
    db.run("prune-mfa-challenges", pruneMfaChallenges),
    db.run("prune-saml-assertions", pruneSamlAssertions),
    db.run("prune-pending-revocations", EnvironmentSessions.pruneRevocations),
    db.run("fail-abandoned-dispatches", failAbandonedDispatches),
  ];
  yield* Effect.forEach(
    jobs,
    Effect.catch((error) => Effect.logWarning("Pruning expired rows failed", error)),
    { discard: true },
  ).pipe(Effect.repeat(Schedule.spaced("10 minutes")));
});

const sweepGrants = Effect.gen(function* () {
  const { sweepExpiredGrants } = yield* EnvironmentGrants.EnvironmentGrants;
  yield* sweepExpiredGrants.pipe(
    Effect.catch((error) => Effect.logWarning("Sweeping expired grants failed", error)),
    Effect.repeat(Schedule.spaced("60 seconds")),
  );
});

const sweepPresence = Effect.gen(function* () {
  const { sweep } = yield* PresenceHub.PresenceHub;
  yield* sweep.pipe(Effect.repeat(Schedule.spaced("30 seconds")));
});

const deliverWebhooks = WebhookService.deliverPendingWebhooks.pipe(
  Effect.catchCause((cause) => Effect.logWarning("Delivering webhooks failed", cause)),
  Effect.forkScoped,
  Effect.repeat(Schedule.spaced("5 seconds")),
);

const reapSandboxes = Sandboxes.reapExpiredSandboxes.pipe(
  Effect.catchCause((cause) => Effect.logWarning("Reaping expired sandboxes failed", cause)),
  Effect.repeat(Schedule.spaced("60 seconds")),
);

/** Listens until the scope closes. Resolves to the port, which the system picks when it is 0. */
export const serve = Effect.gen(function* () {
  const config = yield* CloudConfig.CloudConfig;
  const proxy = yield* TunnelProxy.TunnelProxy;
  const tunnels = yield* TunnelServer.TunnelServer;
  const app = yield* HttpRouter.toHttpEffect(App.layer);
  const handleApp = yield* NodeHttpServer.makeHandler(app, { scope: yield* Effect.scope });

  /** Overwrites the header, so nothing downstream can read an address the client made up. */
  const stampClientIp = (request: NodeHttp.IncomingMessage): string => {
    const forwarded = request.headers["x-forwarded-for"];
    const lastHop = [forwarded].flat().join(",").split(",").at(-1)?.trim();
    const clientIp = (config.trustProxy && lastHop) || request.socket.remoteAddress || "unknown";
    request.headers[CLIENT_IP_HEADER] = clientIp;
    return clientIp;
  };

  const server = NodeHttp.createServer((request, response) => {
    const clientIp = stampClientIp(request);
    if (isTunnelHost(config, request.headers.host)) proxy.request(request, response, clientIp);
    else handleApp(request, response);
  });
  // Node ends a request after five minutes otherwise, which cuts long uploads through a tunnel.
  server.requestTimeout = 0;
  server.on("upgrade", (request, socket: NodeStream.Duplex, head: Buffer) => {
    const clientIp = stampClientIp(request);
    if (isTunnelHost(config, request.headers.host)) proxy.upgrade(request, socket, head, clientIp);
    else if (request.url?.split("?")[0] === CABRICODE_TUNNEL_CONNECT_PATH) {
      tunnels.upgrade(request, socket, head);
    } else refuseUpgrade(socket, { status: 404, detail: "Not found." });
  });
  server.on("connection", (socket) => {
    // Notices a visitor or host that vanished without closing.
    socket.setKeepAlive(true, 30_000);
    socket.setNoDelay(true);
  });

  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(config.port, config.host, () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        // Not awaited: tunnels stay open until the registry, which outlives this scope, says goodbye.
        server.close();
        server.closeAllConnections();
      }),
  );
  yield* Effect.forkScoped(prune);
  yield* Effect.forkScoped(sweepGrants);
  yield* Effect.forkScoped(sweepPresence);
  yield* Effect.forkScoped(deliverWebhooks);
  yield* Effect.forkScoped(reapSandboxes);
  const address = server.address();
  return typeof address === "object" && address ? address.port : config.port;
});
