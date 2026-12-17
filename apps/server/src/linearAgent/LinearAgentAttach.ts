/**
 * Attaches a J4 thread the agent did not start to a Linear session on its linked issue; the
 * mirror then posts the history. The `created` webhook of that session may beat the creating call,
 * so an intent saved first tells it to adopt the thread, not launch work.
 */
import { LinearAgentError } from "@t3tools/contracts";
import type {
  LinearAgentInstall,
  LinearAgentMirrorThreadInput,
  LinearAgentMirrorThreadResult,
  LinearAgentTeamRoute,
} from "@t3tools/contracts";
import {
  LinearAgentApi,
  type LinearAgentApiError,
  type LinearAgentIssue,
} from "@t3tools/issue-tracker-linear/server/LinearAgentApi";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { toLink } from "./LinearAgentService.ts";
import * as LinearAgentHost from "./LinearAgentHost.ts";
import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentSessions from "./LinearAgentSessions.ts";
import { LinearAgentStore } from "./LinearAgentStore.ts";

/** A crash between saving the intent and Linear's answer must not leave it adopting later work. */
const INTENT_TTL_MS = 5 * 60_000;
/** Links made before this moment are never attached by themselves; the explicit action covers them. */
const AUTO_ATTACH_SINCE_CONFIG = "attach_enabled_since";
const ENABLED_CONFIG = "enabled";
const AUTO_CONCURRENCY = 4;
/** Refusals that come from settings or the link itself; anything else may pass on a later event. */
const DECLINING_CODES = new Set<LinearAgentError["code"]>([
  "not-configured",
  "blocked-by-policy",
  "invalid-input",
  "not-found",
]);

export class LinearAgentAttach extends Context.Service<
  LinearAgentAttach,
  {
    /** Idempotent: a thread with a live session on the issue gets that session back. */
    readonly mirrorThread: (
      input: LinearAgentMirrorThreadInput,
    ) => Effect.Effect<LinearAgentMirrorThreadResult, LinearAgentError>;
    /** What the trigger does with one link event: attaches the links that are new and enabled. */
    readonly onLinks: (event: {
      readonly threadId: string;
      readonly links: ReadonlyArray<LinearAgentHost.HostIssueLink>;
    }) => Effect.Effect<void>;
    /** Forks the trigger that attaches a thread when it is linked to a Linear issue. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/linearAgent/LinearAgentAttach") {}

const fail = (code: LinearAgentError["code"], message: string) =>
  new LinearAgentError({ code, message });

const apiFailure = (error: LinearAgentApiError | LinearAgentError) =>
  error._tag === "LinearAgentError"
    ? error
    : fail(error.reason === "unauthenticated" ? "needs-reconnect" : "linear-failed", error.message);

/** `https://linear.app/<urlKey>/issue/ENG-1/...` names the workspace the link belongs to. */
const urlKeyOf = (url: string) => /^https?:\/\/linear\.app\/([^/]+)\/issue\//iu.exec(url)?.[1];

const sameKey = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

interface Resolved {
  readonly install: LinearAgentInstall;
  readonly issue: LinearAgentIssue;
  readonly route: LinearAgentTeamRoute;
}

const make = Effect.gen(function* () {
  const store = yield* LinearAgentStore;
  const oauth = yield* LinearAgentOAuth.LinearAgentOAuth;
  const api = yield* LinearAgentApi;
  const host = yield* LinearAgentHost.LinearAgentHost;
  const sessions = yield* LinearAgentSessions.LinearAgentSessions;
  const issueLocks = yield* KeyedLock.make<string>();

  const hostFailure = (error: LinearAgentHost.LinearAgentHostError) =>
    fail("unavailable", error.message);

  /** The switches that apply to every attach, however it started. */
  const requireAvailable = Effect.fn("LinearAgentAttach.requireAvailable")(function* () {
    const denied = yield* host.policyDenied;
    if (denied !== undefined) {
      return yield* fail("blocked-by-policy", `Blocked by ${denied} policy`);
    }
    if ((yield* store.getConfig(ENABLED_CONFIG)) !== "1") {
      return yield* fail("not-configured", "The Linear agent is switched off on this host.");
    }
  });

  /** The workspace the issue lives in, with its team's route. */
  const resolve = Effect.fn("LinearAgentAttach.resolve")(function* (link: {
    readonly key: string;
    readonly url: string;
  }) {
    const installs = yield* store.listInstalls;
    const connected = installs.filter((i) => i.status === "connected");
    if (connected.length === 0) {
      return yield* installs.some((i) => i.status === "needs-reconnect")
        ? fail("needs-reconnect", "Reconnect the Linear workspace in Settings.")
        : fail("not-configured", "No Linear workspace is connected.");
    }
    const urlKey = urlKeyOf(link.url);
    // Identifiers like ENG-12 repeat across workspaces: a link that names its workspace never
    // lands in another one whose URL key is known.
    const matched =
      urlKey === undefined
        ? []
        : connected.filter((install) => install.urlKey !== null && sameKey(install.urlKey, urlKey));
    const candidates =
      matched.length > 0
        ? matched
        : urlKey === undefined
          ? connected
          : connected.filter((install) => install.urlKey === null);
    if (candidates.length === 0) {
      // The URL key is read when a workspace connects; a renamed one is fixed by reconnecting.
      return yield* fail(
        "needs-reconnect",
        `No connected Linear workspace has the URL linear.app/${urlKey}. If the workspace URL changed, reconnect it in Settings.`,
      );
    }
    let firstError: LinearAgentError | null = null;
    let notEnabled: LinearAgentError | null = null;
    for (const install of candidates) {
      const found = yield* oauth
        .withAccessToken(install.organizationId, (token) => api.issue(token, link.key))
        .pipe(Effect.mapError(apiFailure), Effect.result);
      if (found._tag === "Failure") {
        firstError ??= found.failure;
        continue;
      }
      const issue = found.success;
      if (issue === null) continue;
      const route = yield* store.getRoute(install.organizationId, issue.team.id);
      if (route === null || !route.enabled || route.accessRemoved) {
        notEnabled ??= fail(
          "invalid-input",
          `Team ${issue.team.key} is not enabled for the agent.`,
        );
        continue;
      }
      return { install, issue, route } satisfies Resolved;
    }
    // A failed lookup may hold the issue: it wins over another workspace's disabled team.
    return yield* (
      firstError ??
      notEnabled ??
      fail("not-found", `Linear has no issue ${link.key} in a connected workspace.`)
    );
  });

  /** Makes the session, or returns the live one. `auto` also honours the team's switch. */
  const attachLink = Effect.fn("LinearAgentAttach.attachLink")(function* (
    threadId: string,
    link: LinearAgentHost.HostIssueLink,
    auto: boolean,
  ) {
    yield* requireAvailable();
    const live = yield* store.findLiveByThreadIssue(threadId, link.key);
    if (live !== null) return { session: live, alreadyMirrored: true };
    const { install, issue, route } = yield* resolve(link);
    if (auto && !route.mirrorLinkedThreads) return null;
    return yield* issueLocks.withLock(
      `${install.organizationId}:${issue.id}`,
      Effect.gen(function* () {
        const existing = yield* store.findLiveByThreadIssue(threadId, link.key);
        if (existing !== null) return { session: existing, alreadyMirrored: true };
        // The thread's own key, not Linear's current identifier: the link list, the unlink check
        // and the client all compare against it, even after the issue moved teams.
        const intent = {
          organizationId: install.organizationId,
          issueId: issue.id,
          issueIdentifier: link.key,
          threadId,
          linkedAt: link.linkedAt,
        };
        const now = yield* Clock.currentTimeMillis;
        yield* store.putAttachIntent(intent, now + INTENT_TTL_MS);
        // A failed call may still have made the session: the intent stays until it expires, so
        // that session's webhook adopts the thread instead of launching work.
        const sessionId = yield* oauth
          .withAccessToken(install.organizationId, (token) =>
            api.createSessionOnIssue(token, issue.id),
          )
          .pipe(Effect.mapError(apiFailure));
        // Under the session's lock, which the webhook handler holds too: it either adopted the
        // thread already or meets the row. A session the issue update causes finds no intent.
        const session = yield* sessions.withSessionLock(
          sessionId,
          store.takeAttachIntent(install.organizationId, issue.id, now).pipe(
            Effect.andThen(
              sessions.adoptThread({
                sessionId,
                intent,
                teamId: issue.team.id,
                issueUrl: issue.url,
                issue,
              }),
            ),
          ),
        );
        if (session === null) {
          return yield* fail("linear-failed", "Linear returned a session that is already in use.");
        }
        return { session, alreadyMirrored: false };
      }),
    );
  });

  const pick = Effect.fn("LinearAgentAttach.pick")(function* (
    links: ReadonlyArray<LinearAgentHost.HostIssueLink>,
    requested: string | undefined,
  ) {
    // A link the agent made belongs to work it already mirrors.
    const linear = links.filter(
      (link) => link.tracker === "linear" && link.source !== "linear-agent",
    );
    if (linear.length === 0) {
      return yield* fail("invalid-input", "This thread has no linked Linear issue.");
    }
    if (requested !== undefined && requested.trim() !== "") {
      const found = linear.find((link) => sameKey(link.key, requested));
      if (found === undefined) {
        return yield* fail("invalid-input", `This thread is not linked to ${requested.trim()}.`);
      }
      return found;
    }
    const [only, ...others] = linear;
    if (only !== undefined && others.length === 0) return only;
    return yield* fail(
      "invalid-input",
      `This thread links several Linear issues (${linear.map((link) => link.key).join(", ")}). Say which one.`,
    );
  });

  const mirrorThread: LinearAgentAttach["Service"]["mirrorThread"] = Effect.fn(
    "LinearAgentAttach.mirrorThread",
  )(function* (input) {
    yield* requireAvailable();
    const links = yield* host.threadLinks(input.threadId).pipe(Effect.mapError(hostFailure));
    if (links === null) return yield* fail("not-found", "That thread does not exist.");
    const link = yield* pick(links, input.issueIdentifier);
    const attached = yield* attachLink(input.threadId, link, false);
    // Only an automatic attach can decline.
    if (attached === null) return yield* fail("unavailable", "Nothing was attached.");
    return { session: toLink(attached.session), alreadyMirrored: attached.alreadyMirrored };
  });

  /** Attaches one new link, or records that settings declined it. */
  const decideLink = Effect.fn("LinearAgentAttach.decideLink")(function* (
    threadId: string,
    link: LinearAgentHost.HostIssueLink,
  ) {
    if (yield* store.isLinkAttached(threadId, link.key, link.linkedAt)) return;
    const attached = yield* attachLink(threadId, link, true).pipe(
      Effect.map((result) => result !== null),
      Effect.catch((error) =>
        DECLINING_CODES.has(error.code)
          ? Effect.succeed(false)
          : Effect.logWarning("Could not mirror the linked thread to Linear", {
              threadId,
              issue: link.key,
              cause: error.message,
            }).pipe(Effect.as(true)),
      ),
    );
    // Settings said no when the link was made: switching them on later does not reach back.
    if (!attached) {
      yield* store.claimAttachedLink({
        threadId,
        issueIdentifier: link.key,
        linkedAt: link.linkedAt,
        sessionId: null,
      });
    }
  });

  const autoAttach = Effect.fn("LinearAgentAttach.autoAttach")(function* (event: {
    readonly threadId: string;
    readonly links: ReadonlyArray<LinearAgentHost.HostIssueLink>;
  }) {
    const since = Date.parse((yield* store.getConfig(AUTO_ATTACH_SINCE_CONFIG)) ?? "");
    if (!Number.isFinite(since)) return;
    for (const link of event.links) {
      // The event carries every link, on link and on unlink alike: only a link of this kind that
      // is newer than the cut-off and has no session yet is news.
      if (link.tracker !== "linear" || link.source === "linear-agent") continue;
      if (Date.parse(link.linkedAt) < since) continue;
      yield* decideLink(event.threadId, link).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Linear agent auto-attach failed", { issue: link.key, cause }),
        ),
      );
    }
  });

  const onLinks = Effect.fn("LinearAgentAttach.onLinks")(function* (
    event: Parameters<typeof autoAttach>[0],
  ) {
    yield* autoAttach(event).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Linear agent auto-attach failed", { cause })),
    );
  });

  const start: LinearAgentAttach["Service"]["start"] = Effect.gen(function* () {
    if ((yield* store.getConfig(AUTO_ATTACH_SINCE_CONFIG)) === null) {
      const now = yield* Clock.currentTimeMillis;
      yield* store.setConfig(
        AUTO_ATTACH_SINCE_CONFIG,
        DateTime.formatIso(DateTime.makeUnsafe(now)),
      );
    }
    yield* host.events.pipe(
      // Links of other trackers and threads without any Linear link cost nothing.
      Stream.filter(
        (event): event is Extract<LinearAgentHost.HostEvent, { kind: "issue-synced" }> =>
          event.kind === "issue-synced" && event.links.some((link) => link.tracker === "linear"),
      ),
      Stream.mapEffect(onLinks, { concurrency: AUTO_CONCURRENCY }),
      Stream.runDrain,
      Effect.catchCause((cause) => Effect.logWarning("Linear agent link events ended", { cause })),
      Effect.forkScoped,
    );
  });

  return LinearAgentAttach.of({ mirrorThread, onLinks, start });
});

/** Needs LinearAgentStore, LinearAgentOAuth, LinearAgentApi, LinearAgentHost and LinearAgentSessions. */
export const layer = Layer.effect(LinearAgentAttach, make);

/** For hosts and tests that serve the RPC surface without the agent. */
const refuse = Effect.fn("LinearAgentAttach.disabled")(function* () {
  return yield* fail("unavailable", "The Linear agent is not running here.");
});

const ignoreLinks = Effect.fn("LinearAgentAttach.disabledLinks")(function* () {});

export const layerDisabled = Layer.succeed(
  LinearAgentAttach,
  LinearAgentAttach.of({ mirrorThread: refuse, onLinks: ignoreLinks, start: Effect.void }),
);
