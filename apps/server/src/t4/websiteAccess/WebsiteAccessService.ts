import {
  type BrowserProfileId,
  DEFAULT_BROWSER_PROFILE_ID,
} from "@t3tools/contracts/browserProfile";
import {
  type WebsiteAction,
  type WebsiteActionApproval,
  type WebsiteActionDeniedResult,
  type WebsiteActionResult,
  type WebsiteAuthorizedAgents,
  type WebsiteCallerContext,
  type WebsiteDenialReason,
  type WebsiteGrant,
  WebsiteGrantId,
  type WebsiteOrigin,
  type WebsiteOwnerScope,
  type WebsitePermission,
  type WebsiteRecipe,
  WebsiteRecipeId,
  type WebsiteRecipeRunResult,
  type WebsiteRecipeStep,
  type WebsiteRecipeStepOutcome,
} from "@t3tools/contracts/websiteAccess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  buildActionPayloadPreview,
  checkOriginAllowed,
  computeActionPayloadHash,
  isMutatingWebsiteAction,
  normalizeWebsiteOrigin,
  normalizeWebsiteUrl,
  renderRecipeAction,
  resolveActionTarget,
} from "./originLock.ts";
import * as WebsiteActionExecutor from "./WebsiteActionExecutor.ts";
import * as WebsiteGrantStore from "./WebsiteGrantStore.ts";

export class WebsiteAccessError extends Schema.TaggedError<WebsiteAccessError>()(
  "WebsiteAccessError",
  {
    reason: Schema.Literals([
      "invalid_url",
      "invalid_origin",
      "grant_not_found",
      "recipe_not_found",
      "invalid_state",
      "unauthorized",
      "storage_error",
      "execution_error",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface AddWebsiteGrantInput {
  readonly id?: WebsiteGrantId | undefined;
  readonly url: string;
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
  readonly label: string;
  readonly ownerScope: WebsiteOwnerScope;
  readonly browserProfileId?: BrowserProfileId | undefined;
  readonly permission: WebsitePermission;
  readonly authorizedAgents: WebsiteAuthorizedAgents;
}

export interface UpdateWebsiteGrantInput {
  readonly grantId: WebsiteGrantId;
  readonly label?: string | undefined;
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
  readonly permission?: WebsitePermission | undefined;
  readonly authorizedAgents?: WebsiteAuthorizedAgents | undefined;
  readonly browserProfileId?: BrowserProfileId | undefined;
}

export interface ApproveWebsiteActionResult {
  readonly grantId: WebsiteGrantId;
  readonly payloadHash: string;
  readonly approvalToken: string;
}

export interface SaveWebsiteRecipeInput {
  readonly caller: WebsiteCallerContext;
  readonly recipeId?: WebsiteRecipeId | undefined;
  readonly grantId: WebsiteGrantId;
  readonly name: string;
  readonly description: string;
  readonly steps: ReadonlyArray<WebsiteRecipeStep>;
}

export interface RunWebsiteRecipeInput {
  readonly caller: WebsiteCallerContext;
  readonly recipeId: WebsiteRecipeId;
  readonly variables?: Readonly<Record<string, string>> | undefined;
  readonly approvals?: Readonly<Record<number, WebsiteActionApproval>> | undefined;
}

interface StoredApproval {
  readonly grantId: WebsiteGrantId;
  readonly payloadHash: string;
  readonly createdAtMs: number;
}

const APPROVAL_TTL_MS = 10 * 60 * 1_000;

const slugify = (value: string, fallback: string): string => {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : fallback;
};

const denied = (
  grantId: WebsiteGrantId | null,
  reason: WebsiteDenialReason,
  message: string,
  blockedOrigin?: string,
): WebsiteActionDeniedResult => ({
  outcome: "denied",
  grantId,
  reason,
  message,
  ...(blockedOrigin === undefined ? {} : { blockedOrigin }),
});

const mapStoreError = (cause: WebsiteGrantStore.WebsiteGrantStoreError): WebsiteAccessError =>
  new WebsiteAccessError({
    reason: "storage_error",
    message: cause.message,
    cause,
  });

const normalizeAllowedOrigins = Effect.fn("WebsiteAccessService.normalizeAllowedOrigins")(
  function* (primaryOrigin: WebsiteOrigin, extraOrigins: ReadonlyArray<string> | undefined) {
    const origins: WebsiteOrigin[] = [primaryOrigin];
    const seen = new Set<string>([primaryOrigin]);
    for (const raw of extraOrigins ?? []) {
      const normalized = normalizeWebsiteOrigin(raw);
      if (normalized === undefined) {
        return yield* new WebsiteAccessError({
          reason: "invalid_origin",
          message: `Allowed origin "${raw}" is not a valid http(s) origin.`,
        });
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        origins.push(normalized);
      }
    }
    return origins;
  },
);

const checkCallerAuthorized = (
  grant: WebsiteGrant,
  caller: WebsiteCallerContext,
): WebsiteActionDeniedResult | undefined => {
  if (grant.ownerScope._tag === "company") {
    if (caller.companyId === undefined || caller.companyId !== grant.ownerScope.companyId) {
      return denied(
        grant.id,
        "company_mismatch",
        "Caller does not belong to the company that owns this website grant.",
      );
    }
  } else if (caller.companyId !== undefined) {
    return denied(
      grant.id,
      "company_mismatch",
      "Company-scoped callers cannot access a personal website grant.",
    );
  }

  if (grant.authorizedAgents._tag === "explicit") {
    if (!grant.authorizedAgents.agentIds.includes(caller.agentId)) {
      return denied(
        grant.id,
        "agent_unauthorized",
        `Agent "${caller.agentId}" is not authorized for website grant "${grant.id}".`,
      );
    }
  }
  return undefined;
};

const checkGrantStatusAndPermission = (
  grant: WebsiteGrant,
): WebsiteActionDeniedResult | undefined => {
  if (grant.status === "revoked") {
    return denied(grant.id, "grant_revoked", "Website grant has been revoked.");
  }
  if (grant.status === "human-signin") {
    return denied(
      grant.id,
      "human_signin_active",
      "Website grant is in private human sign-in mode; agent snapshots and actions are blocked.",
    );
  }
  if (grant.status === "paused") {
    return denied(grant.id, "grant_paused", "Website grant is currently paused.");
  }
  if (grant.permission === "off") {
    return denied(grant.id, "grant_off", "Website grant permission is turned off.");
  }
  return undefined;
};

export class WebsiteAccessService extends Context.Service<
  WebsiteAccessService,
  {
    readonly addGrant: (
      input: AddWebsiteGrantInput,
    ) => Effect.Effect<WebsiteGrant, WebsiteAccessError>;
    readonly updateGrant: (
      input: UpdateWebsiteGrantInput,
    ) => Effect.Effect<WebsiteGrant, WebsiteAccessError>;
    readonly pauseGrant: (
      grantId: WebsiteGrantId,
    ) => Effect.Effect<WebsiteGrant, WebsiteAccessError>;
    readonly resumeGrant: (
      grantId: WebsiteGrantId,
    ) => Effect.Effect<WebsiteGrant, WebsiteAccessError>;
    readonly enterHumanSignIn: (
      grantId: WebsiteGrantId,
    ) => Effect.Effect<WebsiteGrant, WebsiteAccessError>;
    readonly exitHumanSignIn: (
      grantId: WebsiteGrantId,
    ) => Effect.Effect<WebsiteGrant, WebsiteAccessError>;
    readonly revokeGrant: (
      grantId: WebsiteGrantId,
    ) => Effect.Effect<WebsiteGrant, WebsiteAccessError>;
    readonly getGrant: (
      grantId: WebsiteGrantId,
    ) => Effect.Effect<Option.Option<WebsiteGrant>, WebsiteAccessError>;
    readonly listAllGrants: Effect.Effect<ReadonlyArray<WebsiteGrant>, WebsiteAccessError>;
    readonly listGrantsForCaller: (
      caller: WebsiteCallerContext,
      options?: { readonly includeRevoked?: boolean },
    ) => Effect.Effect<ReadonlyArray<WebsiteGrant>, WebsiteAccessError>;
    readonly approveAction: (input: {
      readonly grantId: WebsiteGrantId;
      readonly payloadHash: string;
    }) => Effect.Effect<ApproveWebsiteActionResult, WebsiteAccessError>;
    readonly act: (input: {
      readonly grantId: WebsiteGrantId;
      readonly caller: WebsiteCallerContext;
      readonly action: WebsiteAction;
      readonly approval?: WebsiteActionApproval | undefined;
    }) => Effect.Effect<WebsiteActionResult, WebsiteAccessError>;
    readonly saveRecipe: (
      input: SaveWebsiteRecipeInput,
    ) => Effect.Effect<WebsiteRecipe, WebsiteAccessError>;
    readonly listAllRecipes: (
      grantId?: WebsiteGrantId,
    ) => Effect.Effect<ReadonlyArray<WebsiteRecipe>, WebsiteAccessError>;
    readonly listRecipes: (input: {
      readonly caller: WebsiteCallerContext;
      readonly grantId?: WebsiteGrantId | undefined;
      readonly origin?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<WebsiteRecipe>, WebsiteAccessError>;
    readonly getRecipe: (input: {
      readonly caller: WebsiteCallerContext;
      readonly recipeId: WebsiteRecipeId;
    }) => Effect.Effect<WebsiteRecipe, WebsiteAccessError>;
    readonly deleteRecipe: (input: {
      readonly caller: WebsiteCallerContext;
      readonly recipeId: WebsiteRecipeId;
    }) => Effect.Effect<boolean, WebsiteAccessError>;
    readonly runRecipe: (
      input: RunWebsiteRecipeInput,
    ) => Effect.Effect<WebsiteRecipeRunResult, WebsiteAccessError>;
  }
>()("t3/t4/websiteAccess/WebsiteAccessService") {}

const make = Effect.gen(function* () {
  const store = yield* WebsiteGrantStore.WebsiteGrantStore;
  const executor = yield* WebsiteActionExecutor.WebsiteActionExecutor;
  const random = yield* SecureRandom.SecureRandom;
  const approvalLock = yield* Semaphore.make(1);
  const approvals = yield* Ref.make(new Map<string, StoredApproval>());

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const clearApprovalsForGrant = (grantId: WebsiteGrantId) =>
    approvalLock.withPermits(1)(
      Ref.update(approvals, (current) => {
        const next = new Map(current);
        for (const [token, entry] of next) {
          if (entry.grantId === grantId) next.delete(token);
        }
        return next;
      }),
    );

  const requireGrant = Effect.fn("WebsiteAccessService.requireGrant")(function* (
    grantId: WebsiteGrantId,
  ) {
    const existing = yield* store.getGrant(grantId).pipe(Effect.mapError(mapStoreError));
    if (Option.isNone(existing)) {
      return yield* new WebsiteAccessError({
        reason: "grant_not_found",
        message: `Website grant "${grantId}" was not found.`,
      });
    }
    return existing.value;
  });

  const addGrant: WebsiteAccessService["Service"]["addGrant"] = Effect.fn(
    "WebsiteAccessService.addGrant",
  )(function* (input) {
    const url = normalizeWebsiteUrl(input.url);
    const origin = normalizeWebsiteOrigin(input.url);
    if (url === undefined || origin === undefined) {
      return yield* new WebsiteAccessError({
        reason: "invalid_url",
        message: "Website grant URL must be a valid http(s) URL without embedded credentials.",
      });
    }
    const allowedOrigins = yield* normalizeAllowedOrigins(origin, input.allowedOrigins);
    const now = yield* nowIso;
    const shortSuffix = (yield* random.uuidV4()).slice(0, 8);
    const id = input.id ?? WebsiteGrantId.make(`${slugify(input.label, "site")}-${shortSuffix}`);
    const grant: WebsiteGrant = {
      id,
      url,
      origin,
      allowedOrigins,
      label: input.label.trim(),
      ownerScope: input.ownerScope,
      browserProfileId: input.browserProfileId ?? DEFAULT_BROWSER_PROFILE_ID,
      permission: input.permission,
      authorizedAgents: input.authorizedAgents,
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
    };
    return yield* store.upsertGrant(grant).pipe(Effect.mapError(mapStoreError));
  });

  const updateGrant: WebsiteAccessService["Service"]["updateGrant"] = Effect.fn(
    "WebsiteAccessService.updateGrant",
  )(function* (input) {
    const existing = yield* requireGrant(input.grantId);
    if (existing.status === "revoked") {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: `Website grant "${input.grantId}" is revoked and cannot be modified.`,
      });
    }
    const allowedOrigins =
      input.allowedOrigins === undefined
        ? existing.allowedOrigins
        : yield* normalizeAllowedOrigins(existing.origin, input.allowedOrigins);
    const now = yield* nowIso;
    const updated: WebsiteGrant = {
      ...existing,
      ...(input.label === undefined ? {} : { label: input.label.trim() }),
      allowedOrigins,
      ...(input.permission === undefined ? {} : { permission: input.permission }),
      ...(input.authorizedAgents === undefined ? {} : { authorizedAgents: input.authorizedAgents }),
      ...(input.browserProfileId === undefined ? {} : { browserProfileId: input.browserProfileId }),
      updatedAt: now,
    };
    return yield* store.upsertGrant(updated).pipe(Effect.mapError(mapStoreError));
  });

  const pauseGrant: WebsiteAccessService["Service"]["pauseGrant"] = Effect.fn(
    "WebsiteAccessService.pauseGrant",
  )(function* (grantId) {
    const existing = yield* requireGrant(grantId);
    if (existing.status === "revoked") {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: `Website grant "${grantId}" is revoked and cannot be paused.`,
      });
    }
    const updated: WebsiteGrant = {
      ...existing,
      status: "paused",
      updatedAt: yield* nowIso,
    };
    return yield* store.upsertGrant(updated).pipe(Effect.mapError(mapStoreError));
  });

  const resumeGrant: WebsiteAccessService["Service"]["resumeGrant"] = Effect.fn(
    "WebsiteAccessService.resumeGrant",
  )(function* (grantId) {
    const existing = yield* requireGrant(grantId);
    if (existing.status === "revoked") {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: `Website grant "${grantId}" is revoked and cannot be resumed.`,
      });
    }
    if (existing.status === "human-signin") {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: `Website grant "${grantId}" is in human sign-in mode; exit sign-in mode explicitly.`,
      });
    }
    const updated: WebsiteGrant = {
      ...existing,
      status: "active",
      updatedAt: yield* nowIso,
    };
    return yield* store.upsertGrant(updated).pipe(Effect.mapError(mapStoreError));
  });

  const enterHumanSignIn: WebsiteAccessService["Service"]["enterHumanSignIn"] = Effect.fn(
    "WebsiteAccessService.enterHumanSignIn",
  )(function* (grantId) {
    const existing = yield* requireGrant(grantId);
    if (existing.status === "revoked") {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: `Website grant "${grantId}" is revoked.`,
      });
    }
    yield* clearApprovalsForGrant(grantId);
    const updated: WebsiteGrant = {
      ...existing,
      status: "human-signin",
      updatedAt: yield* nowIso,
    };
    return yield* store.upsertGrant(updated).pipe(Effect.mapError(mapStoreError));
  });

  const exitHumanSignIn: WebsiteAccessService["Service"]["exitHumanSignIn"] = Effect.fn(
    "WebsiteAccessService.exitHumanSignIn",
  )(function* (grantId) {
    const existing = yield* requireGrant(grantId);
    if (existing.status === "revoked") {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: `Website grant "${grantId}" is revoked.`,
      });
    }
    if (existing.status !== "human-signin") {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: `Website grant "${grantId}" is not in human sign-in mode.`,
      });
    }
    const updated: WebsiteGrant = {
      ...existing,
      status: "active",
      updatedAt: yield* nowIso,
    };
    return yield* store.upsertGrant(updated).pipe(Effect.mapError(mapStoreError));
  });

  const revokeGrant: WebsiteAccessService["Service"]["revokeGrant"] = Effect.fn(
    "WebsiteAccessService.revokeGrant",
  )(function* (grantId) {
    const existing = yield* requireGrant(grantId);
    yield* clearApprovalsForGrant(grantId);
    const updated: WebsiteGrant = {
      ...existing,
      status: "revoked",
      updatedAt: yield* nowIso,
    };
    return yield* store.upsertGrant(updated).pipe(Effect.mapError(mapStoreError));
  });

  const getGrant: WebsiteAccessService["Service"]["getGrant"] = Effect.fn(
    "WebsiteAccessService.getGrant",
  )(function* (grantId) {
    return yield* store.getGrant(grantId).pipe(Effect.mapError(mapStoreError));
  });

  const listAllGrants: WebsiteAccessService["Service"]["listAllGrants"] = store.listGrants.pipe(
    Effect.mapError(mapStoreError),
    Effect.withSpan("WebsiteAccessService.listAllGrants"),
  );

  const listGrantsForCaller: WebsiteAccessService["Service"]["listGrantsForCaller"] = Effect.fn(
    "WebsiteAccessService.listGrantsForCaller",
  )(function* (caller, options) {
    const grants = yield* store.listGrants.pipe(Effect.mapError(mapStoreError));
    return grants.filter(
      (grant) =>
        (options?.includeRevoked === true || grant.status !== "revoked") &&
        checkCallerAuthorized(grant, caller) === undefined,
    );
  });

  const approveAction: WebsiteAccessService["Service"]["approveAction"] = Effect.fn(
    "WebsiteAccessService.approveAction",
  )(function* ({ grantId, payloadHash }) {
    const grant = yield* requireGrant(grantId);
    const statusFailure = checkGrantStatusAndPermission(grant);
    if (statusFailure !== undefined) {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: statusFailure.message,
      });
    }
    const approvalToken = `t4wa_${yield* random.uuidV4()}`;
    const createdAtMs = yield* Clock.currentTimeMillis;
    yield* approvalLock.withPermits(1)(
      Ref.update(approvals, (current) => {
        const next = new Map(current);
        next.set(approvalToken, { grantId, payloadHash, createdAtMs });
        return next;
      }),
    );
    return { grantId, payloadHash, approvalToken };
  });

  const consumeApproval = Effect.fn("WebsiteAccessService.consumeApproval")(function* (input: {
    readonly grantId: WebsiteGrantId;
    readonly expectedHash: string;
    readonly approval: WebsiteActionApproval;
  }): Effect.fn.Return<WebsiteActionDeniedResult | undefined> {
    if (input.approval.payloadHash !== input.expectedHash) {
      return denied(
        input.grantId,
        "approval_hash_mismatch",
        "Supplied approval payload hash does not match the requested action payload.",
      );
    }
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* approvalLock.withPermits(1)(
      Ref.modify(approvals, (current) => {
        const entry = current.get(input.approval.approvalToken);
        if (entry === undefined) {
          return [
            denied(
              input.grantId,
              "approval_invalid",
              "Approval token is invalid, expired, or has already been used.",
            ),
            current,
          ] as const;
        }
        const next = new Map(current);
        if (nowMs - entry.createdAtMs > APPROVAL_TTL_MS) {
          next.delete(input.approval.approvalToken);
          return [
            denied(input.grantId, "approval_invalid", "Approval token has expired."),
            next,
          ] as const;
        }
        if (entry.grantId !== input.grantId) {
          return [
            denied(
              input.grantId,
              "approval_invalid",
              "Approval token was issued for a different website grant.",
            ),
            current,
          ] as const;
        }
        if (entry.payloadHash !== input.expectedHash) {
          return [
            denied(
              input.grantId,
              "approval_hash_mismatch",
              "Approved payload hash does not match the requested action payload.",
            ),
            current,
          ] as const;
        }
        next.delete(input.approval.approvalToken);
        return [undefined, next] as const;
      }),
    );
  });

  const act: WebsiteAccessService["Service"]["act"] = Effect.fn("WebsiteAccessService.act")(
    function* (input) {
      const grantOption = yield* store.getGrant(input.grantId).pipe(Effect.mapError(mapStoreError));
      if (Option.isNone(grantOption)) {
        return denied(
          input.grantId,
          "grant_not_found",
          `Website grant "${input.grantId}" was not found.`,
        );
      }
      const grant = grantOption.value;

      const authDenial = checkCallerAuthorized(grant, input.caller);
      if (authDenial !== undefined) return authDenial;

      const statusDenial = checkGrantStatusAndPermission(grant);
      if (statusDenial !== undefined) return statusDenial;

      // Origin lock before any browser interaction: check explicit action URL or current tab URL.
      let targetUrl = grant.url;
      let targetOrigin = grant.origin;

      if (input.action.url !== undefined) {
        const urlCheck = checkOriginAllowed(input.action.url, grant.allowedOrigins);
        if (!urlCheck.ok) {
          return denied(
            grant.id,
            urlCheck.reason,
            urlCheck.reason === "invalid_url"
              ? "Target URL is not a valid http(s) URL."
              : `Target origin "${urlCheck.origin}" is outside the grant's allowed origins.`,
            urlCheck.origin,
          );
        }
        targetUrl = urlCheck.url;
        targetOrigin = urlCheck.origin;
      } else {
        const activeUrl = yield* executor.currentUrl({ grant, caller: input.caller }).pipe(
          Effect.mapError(
            (cause) =>
              new WebsiteAccessError({
                reason: "execution_error",
                message: cause.message,
                cause,
              }),
          ),
        );
        if (Option.isSome(activeUrl)) {
          const activeCheck = checkOriginAllowed(activeUrl.value, grant.allowedOrigins);
          if (!activeCheck.ok) {
            return denied(
              grant.id,
              activeCheck.reason,
              activeCheck.reason === "invalid_url"
                ? "Current page URL is not a valid http(s) URL."
                : `Current page origin "${activeCheck.origin}" is outside the grant's allowed origins.`,
              activeCheck.origin,
            );
          }
          targetUrl = activeCheck.url;
          targetOrigin = activeCheck.origin;
        }
      }

      if (input.action.action === "request-human-takeover") {
        return {
          outcome: "needs-human" as const,
          grantId: grant.id,
          origin: targetOrigin,
          url: targetUrl,
          takeoverKind: input.action.takeoverKind ?? "signin",
          reason: input.action.reason ?? "Human sign-in, MFA, or verification is required.",
        };
      }

      if (isMutatingWebsiteAction(input.action.action)) {
        if (grant.permission === "read-only") {
          return denied(
            grant.id,
            "read_only_permission",
            `Action "${input.action.action}" is denied because grant "${grant.id}" is read-only.`,
          );
        }
        if (grant.permission === "ask-before-changes") {
          const payloadHash = computeActionPayloadHash({
            grantId: grant.id,
            origin: targetOrigin,
            url: targetUrl,
            action: input.action,
          });
          if (input.approval === undefined) {
            return {
              outcome: "needs-approval" as const,
              grantId: grant.id,
              action: input.action.action,
              target: resolveActionTarget(input.action),
              origin: targetOrigin,
              payloadPreview: buildActionPayloadPreview(input.action, targetOrigin),
              payloadHash,
            };
          }
          const approvalDenial = yield* consumeApproval({
            grantId: grant.id,
            expectedHash: payloadHash,
            approval: input.approval,
          });
          if (approvalDenial !== undefined) return approvalDenial;
        }
      }

      const execution = yield* executor
        .execute({
          grant,
          caller: input.caller,
          action: input.action,
          targetUrl,
          allowedOrigins: grant.allowedOrigins,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new WebsiteAccessError({
                reason: "execution_error",
                message: cause.message,
                cause,
              }),
          ),
        );

      // Re-check live grant status after execution so mid-flight revocation or human-signin
      // never leaks page content back to the agent.
      const latestGrantOption = yield* store
        .getGrant(grant.id)
        .pipe(Effect.mapError(mapStoreError));
      if (Option.isNone(latestGrantOption)) {
        return denied(grant.id, "grant_not_found", `Website grant "${grant.id}" was removed.`);
      }
      const postStatusDenial = checkGrantStatusAndPermission(latestGrantOption.value);
      if (postStatusDenial !== undefined) return postStatusDenial;
      const latestGrant = latestGrantOption.value;

      // Verify redirect chain, final URL, and any popups against the strict origin allowlist.
      for (const hopUrl of execution.redirectChain ?? []) {
        const hopCheck = checkOriginAllowed(hopUrl, latestGrant.allowedOrigins);
        if (!hopCheck.ok) {
          return denied(
            latestGrant.id,
            "redirect_origin_not_allowed",
            `Navigation redirected through disallowed origin "${hopCheck.origin ?? hopUrl}".`,
            hopCheck.origin,
          );
        }
      }

      const finalCheck = checkOriginAllowed(execution.finalUrl, latestGrant.allowedOrigins);
      if (!finalCheck.ok) {
        return denied(
          latestGrant.id,
          "redirect_origin_not_allowed",
          `Navigation ended on disallowed origin "${finalCheck.origin ?? execution.finalUrl}".`,
          finalCheck.origin,
        );
      }

      for (const popupUrl of execution.popupUrls ?? []) {
        const popupCheck = checkOriginAllowed(popupUrl, latestGrant.allowedOrigins);
        if (!popupCheck.ok) {
          return denied(
            latestGrant.id,
            "popup_origin_not_allowed",
            `Action opened a popup to disallowed origin "${popupCheck.origin ?? popupUrl}".`,
            popupCheck.origin,
          );
        }
      }

      if (execution.humanTakeoverDetected !== undefined) {
        return {
          outcome: "needs-human" as const,
          grantId: latestGrant.id,
          origin: finalCheck.origin,
          url: finalCheck.url,
          takeoverKind: execution.humanTakeoverDetected.kind,
          reason: execution.humanTakeoverDetected.reason,
        };
      }

      const usedAt = yield* nowIso;
      yield* store.touchGrantLastUsed(latestGrant.id, usedAt).pipe(Effect.mapError(mapStoreError));

      return {
        outcome: "executed" as const,
        grantId: latestGrant.id,
        action: input.action.action,
        url: finalCheck.url,
        origin: finalCheck.origin,
        title: execution.title,
        ...(execution.text === undefined ? {} : { text: execution.text }),
        ...(execution.accessibilityTree === undefined
          ? {}
          : { accessibilityTree: execution.accessibilityTree }),
        ...(execution.selected === undefined ? {} : { selected: execution.selected }),
        ...(execution.data === undefined ? {} : { data: execution.data }),
      };
    },
  );

  const saveRecipe: WebsiteAccessService["Service"]["saveRecipe"] = Effect.fn(
    "WebsiteAccessService.saveRecipe",
  )(function* (input) {
    const grant = yield* requireGrant(input.grantId);
    const authDenial = checkCallerAuthorized(grant, input.caller);
    if (authDenial !== undefined) {
      return yield* new WebsiteAccessError({
        reason: "unauthorized",
        message: authDenial.message,
      });
    }
    if (grant.status === "revoked") {
      return yield* new WebsiteAccessError({
        reason: "invalid_state",
        message: `Website grant "${grant.id}" is revoked.`,
      });
    }
    for (const step of input.steps) {
      if (step.action.url !== undefined) {
        const probeUrl = step.action.url.replace(/\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g, "placeholder");
        const check = checkOriginAllowed(probeUrl, grant.allowedOrigins);
        if (!check.ok) {
          return yield* new WebsiteAccessError({
            reason: "invalid_origin",
            message: `Recipe step URL "${step.action.url}" is outside grant "${grant.id}" allowed origins.`,
          });
        }
      }
    }
    const existing =
      input.recipeId === undefined
        ? Option.none()
        : yield* store.getRecipe(input.recipeId).pipe(Effect.mapError(mapStoreError));
    if (Option.isSome(existing) && existing.value.grantId !== grant.id) {
      return yield* new WebsiteAccessError({
        reason: "unauthorized",
        message: `Recipe "${input.recipeId}" belongs to a different website grant.`,
      });
    }
    const now = yield* nowIso;
    const shortSuffix = (yield* random.uuidV4()).slice(0, 8);
    const id =
      input.recipeId ?? WebsiteRecipeId.make(`${slugify(input.name, "recipe")}-${shortSuffix}`);
    const recipe: WebsiteRecipe = {
      id,
      grantId: grant.id,
      origin: grant.origin,
      name: input.name.trim(),
      description: input.description,
      steps: input.steps,
      createdByAgent: input.caller.agentId,
      createdAt: Option.isSome(existing) ? existing.value.createdAt : now,
      updatedAt: now,
    };
    return yield* store.upsertRecipe(recipe).pipe(Effect.mapError(mapStoreError));
  });

  const listAllRecipes: WebsiteAccessService["Service"]["listAllRecipes"] = Effect.fn(
    "WebsiteAccessService.listAllRecipes",
  )(function* (grantId) {
    const recipes = yield* store.listRecipes.pipe(Effect.mapError(mapStoreError));
    return grantId === undefined ? recipes : recipes.filter((recipe) => recipe.grantId === grantId);
  });

  const listRecipes: WebsiteAccessService["Service"]["listRecipes"] = Effect.fn(
    "WebsiteAccessService.listRecipes",
  )(function* ({ caller, grantId, origin }) {
    const visibleGrants = yield* listGrantsForCaller(caller, { includeRevoked: true });
    const visibleGrantIds = new Set(visibleGrants.map((grant) => grant.id));
    const normalizedOrigin = origin === undefined ? undefined : normalizeWebsiteOrigin(origin);
    const recipes = yield* store.listRecipes.pipe(Effect.mapError(mapStoreError));
    return recipes.filter(
      (recipe) =>
        visibleGrantIds.has(recipe.grantId) &&
        (grantId === undefined || recipe.grantId === grantId) &&
        (normalizedOrigin === undefined || recipe.origin === normalizedOrigin),
    );
  });

  const getRecipe: WebsiteAccessService["Service"]["getRecipe"] = Effect.fn(
    "WebsiteAccessService.getRecipe",
  )(function* ({ caller, recipeId }) {
    const existing = yield* store.getRecipe(recipeId).pipe(Effect.mapError(mapStoreError));
    if (Option.isNone(existing)) {
      return yield* new WebsiteAccessError({
        reason: "recipe_not_found",
        message: `Website recipe "${recipeId}" was not found.`,
      });
    }
    const grant = yield* requireGrant(existing.value.grantId);
    const authDenial = checkCallerAuthorized(grant, caller);
    if (authDenial !== undefined) {
      return yield* new WebsiteAccessError({
        reason: "unauthorized",
        message: authDenial.message,
      });
    }
    return existing.value;
  });

  const deleteRecipe: WebsiteAccessService["Service"]["deleteRecipe"] = Effect.fn(
    "WebsiteAccessService.deleteRecipe",
  )(function* ({ caller, recipeId }) {
    yield* getRecipe({ caller, recipeId });
    return yield* store.deleteRecipe(recipeId).pipe(Effect.mapError(mapStoreError));
  });

  const runRecipe: WebsiteAccessService["Service"]["runRecipe"] = Effect.fn(
    "WebsiteAccessService.runRecipe",
  )(function* ({ caller, recipeId, variables, approvals: stepApprovals }) {
    const recipe = yield* getRecipe({ caller, recipeId });
    const outcomes: WebsiteRecipeStepOutcome[] = [];
    for (let index = 0; index < recipe.steps.length; index += 1) {
      const step = recipe.steps[index]!;
      const renderedAction = renderRecipeAction(step.action, variables);
      const result = yield* act({
        grantId: recipe.grantId,
        caller,
        action: renderedAction,
        approval: stepApprovals?.[index],
      });
      outcomes.push({
        stepIndex: index,
        stepName: step.name ?? null,
        result,
      });
      if (result.outcome !== "executed") {
        return {
          recipeId: recipe.id,
          grantId: recipe.grantId,
          completed: false,
          stoppedAtStep: index,
          steps: outcomes,
        };
      }
    }
    return {
      recipeId: recipe.id,
      grantId: recipe.grantId,
      completed: true,
      stoppedAtStep: null,
      steps: outcomes,
    };
  });

  return WebsiteAccessService.of({
    addGrant,
    updateGrant,
    pauseGrant,
    resumeGrant,
    enterHumanSignIn,
    exitHumanSignIn,
    revokeGrant,
    getGrant,
    listAllGrants,
    listGrantsForCaller,
    approveAction,
    act,
    saveRecipe,
    listAllRecipes,
    listRecipes,
    getRecipe,
    deleteRecipe,
    runRecipe,
  });
});

export const layer = Layer.effect(WebsiteAccessService, make);
