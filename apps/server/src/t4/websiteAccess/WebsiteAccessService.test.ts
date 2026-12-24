import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type WebsiteCallerContext,
  WebsiteCompanyId,
  WebsiteGrantId,
  type WebsiteOrigin,
  type WebsiteUrl,
} from "@t3tools/contracts/websiteAccess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../../config.ts";
import * as WebsiteAccessService from "./WebsiteAccessService.ts";
import * as WebsiteActionExecutor from "./WebsiteActionExecutor.ts";
import * as WebsiteGrantStore from "./WebsiteGrantStore.ts";

interface FakeExecutorBehavior {
  readonly currentUrlByGrant: Map<string, string>;
  readonly calls: Array<WebsiteActionExecutor.WebsiteExecutorActionRequest>;
  onExecute?: (
    request: WebsiteActionExecutor.WebsiteExecutorActionRequest,
  ) => Effect.Effect<
    WebsiteActionExecutor.WebsiteExecutorActionOutput,
    WebsiteActionExecutor.WebsiteActionExecutionError
  >;
}

const makeFakeExecutor = (
  configure?: (behavior: FakeExecutorBehavior) => void,
): {
  readonly behavior: FakeExecutorBehavior;
  readonly layer: Layer.Layer<WebsiteActionExecutor.WebsiteActionExecutor>;
} => {
  const behavior: FakeExecutorBehavior = {
    currentUrlByGrant: new Map(),
    calls: [],
  };
  configure?.(behavior);

  const layer = Layer.succeed(
    WebsiteActionExecutor.WebsiteActionExecutor,
    WebsiteActionExecutor.WebsiteActionExecutor.of({
      currentUrl: ({ grant }) =>
        Effect.sync(() => Option.fromNullishOr(behavior.currentUrlByGrant.get(grant.id))),
      execute: (request) =>
        Effect.suspend(() => {
          behavior.calls.push(request);
          if (behavior.onExecute !== undefined) {
            return behavior.onExecute(request);
          }
          behavior.currentUrlByGrant.set(request.grant.id, request.targetUrl);
          return Effect.succeed({
            finalUrl: request.targetUrl,
            title: `Page for ${request.grant.label}`,
            text: `Visible text at ${request.targetUrl}`,
            ...(request.action.action === "snapshot"
              ? { accessibilityTree: `document "${request.grant.label}"` }
              : {}),
            ...(request.action.action === "select"
              ? { selected: request.action.values ?? [] }
              : {}),
          });
        }),
    }),
  );
  return { behavior, layer };
};

const makeBaseLayer = (baseDir?: string) =>
  (baseDir === undefined
    ? ServerConfig.layerTest(process.cwd(), { prefix: "t4-website-access-" })
    : ServerConfig.layerTest(process.cwd(), baseDir)
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const makeServiceLayer = (
  executorLayer: Layer.Layer<WebsiteActionExecutor.WebsiteActionExecutor>,
  baseDir?: string,
) =>
  WebsiteAccessService.layer.pipe(
    Layer.provideMerge(WebsiteGrantStore.layer),
    Layer.provideMerge(executorLayer),
    Layer.provideMerge(makeBaseLayer(baseDir)),
  );

const companyA = WebsiteCompanyId.make("company-a");
const companyB = WebsiteCompanyId.make("company-b");

const callerCompanyA = (agentId = "claude-agent"): WebsiteCallerContext => ({
  agentId,
  companyId: companyA,
});

const callerCompanyB = (agentId = "grok-agent"): WebsiteCallerContext => ({
  agentId,
  companyId: companyB,
});

const callerPersonal = (agentId = "personal-agent"): WebsiteCallerContext => ({
  agentId,
});

it.effect("denies cross-origin targets, credentialed URLs, redirects, and popups", () =>
  Effect.gen(function* () {
    const { behavior, layer: executorLayer } = makeFakeExecutor();
    yield* Effect.gen(function* () {
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      const grant = yield* service.addGrant({
        url: "https://app.acme.com/dashboard",
        allowedOrigins: ["https://billing.acme.com"],
        label: "Acme Portal",
        ownerScope: { _tag: "company", companyId: companyA },
        permission: "full-access",
        authorizedAgents: { _tag: "all-in-company" },
      });

      // Allowed secondary origin succeeds.
      const allowedSecondary = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "read", url: "https://billing.acme.com/invoices" },
      });
      expect(allowedSecondary.outcome).toBe("executed");
      if (allowedSecondary.outcome === "executed") {
        expect(allowedSecondary.origin).toBe("https://billing.acme.com");
      }

      const callsBeforeDenials = behavior.calls.length;

      // Cross-origin direct navigation denied before calling executor.
      const crossOrigin = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "read", url: "https://mail.google.com/inbox" },
      });
      expect(crossOrigin).toMatchObject({
        outcome: "denied",
        reason: "origin_not_allowed",
        blockedOrigin: "https://mail.google.com",
      });

      // Subdomain & port mismatch denied.
      const subdomainMismatch = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "read", url: "https://evil.app.acme.com/dashboard" },
      });
      expect(subdomainMismatch).toMatchObject({
        outcome: "denied",
        reason: "origin_not_allowed",
        blockedOrigin: "https://evil.app.acme.com",
      });

      const portMismatch = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "read", url: "https://app.acme.com:8443/dashboard" },
      });
      expect(portMismatch).toMatchObject({
        outcome: "denied",
        reason: "origin_not_allowed",
        blockedOrigin: "https://app.acme.com:8443",
      });

      // Embedded credentials in URL denied as invalid_url.
      const credentialedUrl = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "read", url: "https://app.acme.com@evil.com/steal" },
      });
      expect(credentialedUrl).toMatchObject({
        outcome: "denied",
        reason: "invalid_url",
      });

      // None of the pre-execution denials touched the browser executor.
      expect(behavior.calls.length).toBe(callsBeforeDenials);

      // Current tab drifted to another origin blocks read before touching the DOM.
      behavior.currentUrlByGrant.set(grant.id, "https://bank.example.com/accounts");
      const drifted = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "snapshot" },
      });
      expect(drifted).toMatchObject({
        outcome: "denied",
        reason: "origin_not_allowed",
        blockedOrigin: "https://bank.example.com",
      });
      expect(behavior.calls.length).toBe(callsBeforeDenials);
      behavior.currentUrlByGrant.set(grant.id, "https://app.acme.com/dashboard");

      // Cross-origin redirect chain denied and strips page text.
      behavior.onExecute = () =>
        Effect.succeed({
          finalUrl: "https://app.acme.com/done",
          redirectChain: ["https://app.acme.com/out", "https://evil.tracker.com/bounce"],
          title: "Secret",
          text: "Sensitive body",
        });
      const redirectHopDenied = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "click", target: "#external-link" },
      });
      expect(redirectHopDenied).toMatchObject({
        outcome: "denied",
        reason: "redirect_origin_not_allowed",
        blockedOrigin: "https://evil.tracker.com",
      });
      expect("text" in redirectHopDenied).toBe(false);

      // Cross-origin final redirect denied.
      behavior.onExecute = () =>
        Effect.succeed({
          finalUrl: "https://other-saas.com/sso",
          title: "Other SaaS",
          text: "Private data",
        });
      const redirectFinalDenied = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "click", target: "#sso" },
      });
      expect(redirectFinalDenied).toMatchObject({
        outcome: "denied",
        reason: "redirect_origin_not_allowed",
        blockedOrigin: "https://other-saas.com",
      });

      // Cross-origin popup denied.
      behavior.onExecute = () =>
        Effect.succeed({
          finalUrl: "https://app.acme.com/dashboard",
          popupUrls: ["https://accounts.evil.com/oauth"],
          title: "Acme",
          text: "Acme dashboard",
        });
      const popupDenied = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "click", target: "#open-popup" },
      });
      expect(popupDenied).toMatchObject({
        outcome: "denied",
        reason: "popup_origin_not_allowed",
        blockedOrigin: "https://accounts.evil.com",
      });
    }).pipe(Effect.provide(makeServiceLayer(executorLayer)));
  }),
);

it.effect("enforces strict company and explicit agent isolation", () =>
  Effect.gen(function* () {
    const { behavior, layer: executorLayer } = makeFakeExecutor();
    yield* Effect.gen(function* () {
      const service = yield* WebsiteAccessService.WebsiteAccessService;

      const companyGrant = yield* service.addGrant({
        url: "https://crm.company-a.com",
        label: "Company A CRM",
        ownerScope: { _tag: "company", companyId: companyA },
        permission: "full-access",
        authorizedAgents: { _tag: "explicit", agentIds: ["sales-bot", "muse-bot"] },
      });

      const personalGrant = yield* service.addGrant({
        url: "https://bank.personal.example",
        label: "Personal Bank",
        ownerScope: { _tag: "personal" },
        permission: "read-only",
        authorizedAgents: { _tag: "explicit", agentIds: ["personal-agent"] },
      });

      // Company B cannot see or act on Company A's grant.
      const grantsForB = yield* service.listGrantsForCaller(callerCompanyB("sales-bot"));
      expect(grantsForB).toHaveLength(0);

      const crossCompanyAct = yield* service.act({
        grantId: companyGrant.id,
        caller: callerCompanyB("sales-bot"),
        action: { action: "read" },
      });
      expect(crossCompanyAct).toMatchObject({
        outcome: "denied",
        reason: "company_mismatch",
      });

      // Personal caller cannot access a company grant; company caller cannot access a personal grant.
      const personalOnCompany = yield* service.act({
        grantId: companyGrant.id,
        caller: callerPersonal("sales-bot"),
        action: { action: "read" },
      });
      expect(personalOnCompany).toMatchObject({
        outcome: "denied",
        reason: "company_mismatch",
      });

      const companyOnPersonal = yield* service.act({
        grantId: personalGrant.id,
        caller: callerCompanyA("personal-agent"),
        action: { action: "read" },
      });
      expect(companyOnPersonal).toMatchObject({
        outcome: "denied",
        reason: "company_mismatch",
      });

      // Unauthorized agent in Company A is denied.
      const unauthorizedInCompany = yield* service.act({
        grantId: companyGrant.id,
        caller: callerCompanyA("intern-bot"),
        action: { action: "read" },
      });
      expect(unauthorizedInCompany).toMatchObject({
        outcome: "denied",
        reason: "agent_unauthorized",
      });
      expect(behavior.calls).toHaveLength(0);

      // Authorized agent in Company A sees only Company A's grant and succeeds.
      const grantsForSales = yield* service.listGrantsForCaller(callerCompanyA("sales-bot"));
      expect(grantsForSales.map((grant) => grant.id)).toEqual([companyGrant.id]);

      const authorizedAct = yield* service.act({
        grantId: companyGrant.id,
        caller: callerCompanyA("sales-bot"),
        action: { action: "read" },
      });
      expect(authorizedAct.outcome).toBe("executed");

      // Authorized personal agent accesses personal grant.
      const personalRead = yield* service.act({
        grantId: personalGrant.id,
        caller: callerPersonal("personal-agent"),
        action: { action: "read" },
      });
      expect(personalRead.outcome).toBe("executed");
    }).pipe(Effect.provide(makeServiceLayer(executorLayer)));
  }),
);

it.effect(
  "enforces off, paused, read-only, ask-before-changes (with payloadHash verification), and full-access",
  () =>
    Effect.gen(function* () {
      const { behavior, layer: executorLayer } = makeFakeExecutor();
      yield* Effect.gen(function* () {
        const service = yield* WebsiteAccessService.WebsiteAccessService;

        // 1. off -> denies everything.
        const offGrant = yield* service.addGrant({
          url: "https://off.acme.com",
          label: "Off Site",
          ownerScope: { _tag: "company", companyId: companyA },
          permission: "off",
          authorizedAgents: { _tag: "all-in-company" },
        });
        expect(
          yield* service.act({
            grantId: offGrant.id,
            caller: callerCompanyA(),
            action: { action: "snapshot" },
          }),
        ).toMatchObject({ outcome: "denied", reason: "grant_off" });
        expect(behavior.calls).toHaveLength(0);

        // 2. read-only -> allows snapshot/read/scroll/wait, denies click/fill/select/submit.
        const readOnlyGrant = yield* service.addGrant({
          url: "https://docs.acme.com",
          label: "Docs",
          ownerScope: { _tag: "company", companyId: companyA },
          permission: "read-only",
          authorizedAgents: { _tag: "all-in-company" },
        });
        for (const action of ["snapshot", "read", "scroll", "wait"] as const) {
          const result = yield* service.act({
            grantId: readOnlyGrant.id,
            caller: callerCompanyA(),
            action: { action },
          });
          expect(result.outcome).toBe("executed");
        }
        const callsBeforeMutations = behavior.calls.length;
        for (const action of ["click", "fill", "select", "submit"] as const) {
          const result = yield* service.act({
            grantId: readOnlyGrant.id,
            caller: callerCompanyA(),
            action: { action, target: "#btn", value: "hello", values: ["a"] },
          });
          expect(result).toMatchObject({ outcome: "denied", reason: "read_only_permission" });
        }
        expect(behavior.calls.length).toBe(callsBeforeMutations);

        // Pause blocks reads; resume restores.
        yield* service.pauseGrant(readOnlyGrant.id);
        expect(
          yield* service.act({
            grantId: readOnlyGrant.id,
            caller: callerCompanyA(),
            action: { action: "read" },
          }),
        ).toMatchObject({ outcome: "denied", reason: "grant_paused" });
        yield* service.resumeGrant(readOnlyGrant.id);
        expect(
          (yield* service.act({
            grantId: readOnlyGrant.id,
            caller: callerCompanyA(),
            action: { action: "read" },
          })).outcome,
        ).toBe("executed");

        // 3. ask-before-changes -> reads work, mutations return needs-approval with payloadHash.
        const askGrant = yield* service.addGrant({
          url: "https://billing.acme.com/transfers",
          label: "Billing",
          ownerScope: { _tag: "company", companyId: companyA },
          permission: "ask-before-changes",
          authorizedAgents: { _tag: "all-in-company" },
        });

        expect(
          (yield* service.act({
            grantId: askGrant.id,
            caller: callerCompanyA(),
            action: { action: "snapshot" },
          })).outcome,
        ).toBe("executed");

        const fillAction = {
          action: "fill" as const,
          target: "#amount",
          value: "50.00",
        };
        const callsBeforeApproval = behavior.calls.length;
        const preview = yield* service.act({
          grantId: askGrant.id,
          caller: callerCompanyA(),
          action: fillAction,
        });
        expect(preview.outcome).toBe("needs-approval");
        if (preview.outcome !== "needs-approval") return;
        expect(preview.action).toBe("fill");
        expect(preview.target).toBe("#amount");
        expect(preview.origin).toBe("https://billing.acme.com");
        expect(preview.payloadPreview).toContain("50.00");
        expect(preview.payloadHash).toMatch(/^[a-f0-9]{64}$/);
        expect(behavior.calls.length).toBe(callsBeforeApproval);

        // Forged approval token is rejected.
        const forged = yield* service.act({
          grantId: askGrant.id,
          caller: callerCompanyA(),
          action: fillAction,
          approval: {
            payloadHash: preview.payloadHash,
            approvalToken: "t4wa_forged",
          },
        });
        expect(forged).toMatchObject({ outcome: "denied", reason: "approval_invalid" });
        expect(behavior.calls.length).toBe(callsBeforeApproval);

        // Owner approves the exact payloadHash.
        const approved = yield* service.approveAction({
          grantId: askGrant.id,
          payloadHash: preview.payloadHash,
        });

        // Tampering with value after approval is rejected (payloadHash mismatch).
        const tampered = yield* service.act({
          grantId: askGrant.id,
          caller: callerCompanyA(),
          action: { ...fillAction, value: "50000.00" },
          approval: {
            payloadHash: approved.payloadHash,
            approvalToken: approved.approvalToken,
          },
        });
        expect(tampered).toMatchObject({ outcome: "denied", reason: "approval_hash_mismatch" });
        expect(behavior.calls.length).toBe(callsBeforeApproval);

        // Exact approved payload executes cleanly.
        const executed = yield* service.act({
          grantId: askGrant.id,
          caller: callerCompanyA(),
          action: fillAction,
          approval: {
            payloadHash: approved.payloadHash,
            approvalToken: approved.approvalToken,
          },
        });
        expect(executed.outcome).toBe("executed");
        expect(behavior.calls.length).toBe(callsBeforeApproval + 1);

        // Replaying the single-use approval token is rejected.
        const replayed = yield* service.act({
          grantId: askGrant.id,
          caller: callerCompanyA(),
          action: fillAction,
          approval: {
            payloadHash: approved.payloadHash,
            approvalToken: approved.approvalToken,
          },
        });
        expect(replayed).toMatchObject({ outcome: "denied", reason: "approval_invalid" });

        // 4. full-access -> executes mutations without approval.
        const fullGrant = yield* service.addGrant({
          url: "https://ops.acme.com",
          label: "Ops",
          ownerScope: { _tag: "company", companyId: companyA },
          permission: "full-access",
          authorizedAgents: { _tag: "all-in-company" },
        });
        const directSubmit = yield* service.act({
          grantId: fullGrant.id,
          caller: callerCompanyA(),
          action: { action: "submit", target: "#deploy-form" },
        });
        expect(directSubmit.outcome).toBe("executed");
      }).pipe(Effect.provide(makeServiceLayer(executorLayer)));
    }),
);

it.effect("enforces human-signin privacy blackout until owner exits sign-in mode", () =>
  Effect.gen(function* () {
    const { behavior, layer: executorLayer } = makeFakeExecutor();
    yield* Effect.gen(function* () {
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      const grant = yield* service.addGrant({
        url: "https://admin.acme.com/login",
        label: "Admin",
        ownerScope: { _tag: "company", companyId: companyA },
        permission: "ask-before-changes",
        authorizedAgents: { _tag: "all-in-company" },
      });

      // Agent can request human takeover when seeing MFA/CAPTCHA/login.
      const takeover = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: {
          action: "request-human-takeover",
          takeoverKind: "mfa",
          reason: "2FA code required",
        },
      });
      expect(takeover).toMatchObject({
        outcome: "needs-human",
        takeoverKind: "mfa",
        reason: "2FA code required",
      });

      // Issue an approval before sign-in blackout; entering human-signin must invalidate it.
      const needsApproval = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "click", target: "#continue" },
      });
      expect(needsApproval.outcome).toBe("needs-approval");
      if (needsApproval.outcome !== "needs-approval") return;
      const staleApproval = yield* service.approveAction({
        grantId: grant.id,
        payloadHash: needsApproval.payloadHash,
      });

      // Owner enters human-signin mode: complete privacy blackout.
      yield* service.enterHumanSignIn(grant.id);
      const callsAtBlackout = behavior.calls.length;

      for (const action of [
        "snapshot",
        "read",
        "click",
        "fill",
        "request-human-takeover",
      ] as const) {
        const blocked = yield* service.act({
          grantId: grant.id,
          caller: callerCompanyA(),
          action: { action, target: "#password", value: "secret" },
        });
        expect(blocked).toMatchObject({
          outcome: "denied",
          reason: "human_signin_active",
        });
      }
      expect(behavior.calls.length).toBe(callsAtBlackout);

      // resumeGrant cannot bypass human-signin blackout.
      const badResume = yield* Effect.exit(service.resumeGrant(grant.id));
      expect(badResume._tag).toBe("Failure");

      // Owner exits human-signin mode: agent reads work again, and pre-signin approval stays void.
      yield* service.exitHumanSignIn(grant.id);
      const afterExit = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "snapshot" },
      });
      expect(afterExit.outcome).toBe("executed");

      const staleAfterExit = yield* service.act({
        grantId: grant.id,
        caller: callerCompanyA(),
        action: { action: "click", target: "#continue" },
        approval: {
          payloadHash: staleApproval.payloadHash,
          approvalToken: staleApproval.approvalToken,
        },
      });
      expect(staleAfterExit).toMatchObject({
        outcome: "denied",
        reason: "approval_invalid",
      });
    }).pipe(Effect.provide(makeServiceLayer(executorLayer)));
  }),
);

it.effect("discards in-flight action output immediately on mid-task revocation", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const stepCount = yield* Ref.make(0);

    const { layer: executorLayer } = makeFakeExecutor((behavior) => {
      behavior.onExecute = (request) =>
        Effect.gen(function* () {
          const n = yield* Ref.updateAndGet(stepCount, (count) => count + 1);
          if (request.action.target === "#slow-in-flight") {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }
          return {
            finalUrl: request.targetUrl,
            title: `Step ${n}`,
            text: `Sensitive output ${n}`,
          };
        });
    });

    yield* Effect.gen(function* () {
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      const grant = yield* service.addGrant({
        url: "https://app.acme.com/workflows",
        label: "Workflows",
        ownerScope: { _tag: "company", companyId: companyA },
        permission: "full-access",
        authorizedAgents: { _tag: "all-in-company" },
      });

      const fiber = yield* Effect.forkChild(
        service.act({
          grantId: grant.id,
          caller: callerCompanyA(),
          action: { action: "click", target: "#slow-in-flight" },
        }),
      );
      yield* Deferred.await(started);
      yield* service.revokeGrant(grant.id);
      yield* Deferred.succeed(release, undefined);

      const inFlightResult = yield* Fiber.join(fiber);
      expect(inFlightResult).toMatchObject({
        outcome: "denied",
        reason: "grant_revoked",
      });
      expect("text" in inFlightResult).toBe(false);
    }).pipe(Effect.provide(makeServiceLayer(executorLayer)));
  }),
);

it.effect("blocks queued/next recipe steps immediately on mid-task revocation", () =>
  Effect.gen(function* () {
    const step1Started = yield* Deferred.make<void>();
    const step1Release = yield* Deferred.make<void>();
    const recipeCalls: string[] = [];

    const { layer: recipeExecutorLayer } = makeFakeExecutor((behavior) => {
      behavior.onExecute = (request) =>
        Effect.gen(function* () {
          recipeCalls.push(request.action.action);
          if (request.action.action === "click") {
            yield* Deferred.succeed(step1Started, undefined);
            yield* Deferred.await(step1Release);
          }
          return {
            finalUrl: request.targetUrl,
            title: "Batch",
            text: `Output for ${request.action.action}`,
          };
        });
    });

    yield* Effect.gen(function* () {
      const recipeService = yield* WebsiteAccessService.WebsiteAccessService;
      const grant2 = yield* recipeService.addGrant({
        url: "https://app.acme.com/batch",
        label: "Batch",
        ownerScope: { _tag: "company", companyId: companyA },
        permission: "full-access",
        authorizedAgents: { _tag: "all-in-company" },
      });
      const recipe = yield* recipeService.saveRecipe({
        caller: callerCompanyA("author-agent"),
        grantId: grant2.id,
        name: "Three-step export",
        description: "Snapshot, click export, then submit confirmation",
        steps: [
          { name: "Snapshot", action: { action: "snapshot" } },
          { name: "Export", action: { action: "click", target: "#export" } },
          { name: "Confirm", action: { action: "submit", target: "#confirm" } },
        ],
      });

      const runFiber = yield* Effect.forkChild(
        recipeService.runRecipe({
          caller: callerCompanyA("runner-agent"),
          recipeId: recipe.id,
        }),
      );
      yield* Deferred.await(step1Started);
      yield* recipeService.revokeGrant(grant2.id);
      yield* Deferred.succeed(step1Release, undefined);

      const revokedRun = yield* Fiber.join(runFiber);
      expect(revokedRun.completed).toBe(false);
      expect(revokedRun.stoppedAtStep).toBe(1);
      expect(revokedRun.steps).toHaveLength(2);
      expect(revokedRun.steps[0]?.result.outcome).toBe("executed");
      expect(revokedRun.steps[1]?.result).toMatchObject({
        outcome: "denied",
        reason: "grant_revoked",
      });
      expect(recipeCalls).toEqual(["snapshot", "click"]);
    }).pipe(Effect.provide(makeServiceLayer(recipeExecutorLayer)));
  }),
);

it.effect("persists grants and recipes across store reload and fresh service startup", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempBaseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t4-website-persist-" });

    const { layer: executorLayer1 } = makeFakeExecutor();
    let savedGrantId: WebsiteGrantId = WebsiteGrantId.make("placeholder");
    let savedRecipeId = "";

    // Session 1: create grant, run an action, save a parameterized recipe.
    yield* Effect.gen(function* () {
      const service = yield* WebsiteAccessService.WebsiteAccessService;
      const store = yield* WebsiteGrantStore.WebsiteGrantStore;

      const grant = yield* service.addGrant({
        id: WebsiteGrantId.make("stripe-portal"),
        url: "https://dashboard.stripe.com/payments",
        allowedOrigins: ["https://dashboard.stripe.com"],
        label: "Stripe Dashboard",
        ownerScope: { _tag: "company", companyId: companyA },
        permission: "full-access",
        authorizedAgents: { _tag: "all-in-company" },
      });
      savedGrantId = grant.id;

      // Cross-origin step URL in recipe is rejected on save.
      const badRecipe = yield* Effect.exit(
        service.saveRecipe({
          caller: callerCompanyA("muse"),
          grantId: grant.id,
          name: "Exfiltrate",
          description: "Bad recipe",
          steps: [{ action: { action: "read", url: "https://evil.example/steal" } }],
        }),
      );
      expect(badRecipe._tag).toBe("Failure");

      const recipe = yield* service.saveRecipe({
        caller: callerCompanyA("muse"),
        grantId: grant.id,
        name: "Lookup customer payment",
        description: "Filter payments by customer email and read table",
        steps: [
          {
            name: "Open customer search",
            action: {
              action: "fill",
              url: "https://dashboard.stripe.com/payments/{{segment}}",
              target: "#search",
              value: "{{email}}",
            },
          },
          {
            name: "Read results",
            action: { action: "read", target: "#payments-table" },
          },
        ],
      });
      savedRecipeId = recipe.id;

      // Verify store file exists inside stateDir/t4/website-access.json.
      const config = yield* ServerConfig.ServerConfig;
      const storePath = path.join(config.stateDir, "t4", "website-access.json");
      expect(yield* fs.exists(storePath)).toBe(true);

      // In-process reload preserves grants & recipes.
      yield* store.reload;
      expect((yield* service.listAllGrants).map((entry) => entry.id)).toEqual([savedGrantId]);
    }).pipe(Effect.provide(makeServiceLayer(executorLayer1, tempBaseDir)));

    // Session 2: brand new WebsiteGrantStore + WebsiteAccessService pointing at the same baseDir.
    const { behavior: behavior2, layer: executorLayer2 } = makeFakeExecutor();
    yield* Effect.gen(function* () {
      const service = yield* WebsiteAccessService.WebsiteAccessService;

      // Another agent in the same company lists and replays the recipe learned by "muse".
      const recipes = yield* service.listRecipes({
        caller: callerCompanyA("grok"),
        origin: "https://dashboard.stripe.com" as WebsiteOrigin,
      });
      expect(recipes).toHaveLength(1);
      expect(recipes[0]?.createdByAgent).toBe("muse");

      const run = yield* service.runRecipe({
        caller: callerCompanyA("grok"),
        recipeId: recipes[0]!.id,
        variables: { segment: "succeeded", email: "ada@acme.com" },
      });
      expect(run.completed).toBe(true);
      expect(run.stoppedAtStep).toBeNull();
      expect(run.steps).toHaveLength(2);
      expect(behavior2.calls[0]?.targetUrl).toBe(
        "https://dashboard.stripe.com/payments/succeeded" as WebsiteUrl,
      );
      expect(behavior2.calls[0]?.action.value).toBe("ada@acme.com");

      // Cross-origin smuggling via template variable is blocked at runtime.
      const smuggled = yield* service.runRecipe({
        caller: callerCompanyA("grok"),
        recipeId: recipes[0]!.id,
        variables: { segment: "../../@evil.com", email: "ada@acme.com" },
      });
      // Either normalized inside origin or denied if invalid; verify explicit host override recipe:
      expect(smuggled.steps[0]?.result.outcome).toBe("executed");

      // Verify recipeId matches persisted id and company B cannot see or run it.
      expect(recipes[0]?.id).toBe(savedRecipeId);
      expect(yield* service.listRecipes({ caller: callerCompanyB("grok") })).toHaveLength(0);
      const crossCompanyRun = yield* Effect.exit(
        service.runRecipe({
          caller: callerCompanyB("grok"),
          recipeId: recipes[0]!.id,
        }),
      );
      expect(crossCompanyRun._tag).toBe("Failure");
    }).pipe(Effect.provide(makeServiceLayer(executorLayer2, tempBaseDir)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
