// oxlint-disable-next-line effecttsgo/node-builtin-import -- The sign-in code may not go through a proxy, which `fetch` can be set to use.
import * as NodeHttp from "node:http";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { ProviderMcpSignInError } from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";

import { copilotSdkMcpServerControls } from "./copilotSdkRuntime.ts";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Copilot's listener is gone by then, and another program may hold its port. */
const SIGN_IN_LIFETIME_MS = 10 * 60_000;

interface PendingSignIn {
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly sessionId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly expiresAt: number;
}

/** Where Copilot waits for the browser, or undefined for a sign-in T3 Code could not finish. */
function callbackTarget(authorizationUrl: string) {
  if (!URL.canParse(authorizationUrl)) return undefined;
  const page = new URL(authorizationUrl);
  // A server could add its own address beside Copilot's, so neither may repeat.
  const [redirectUri, ...otherRedirects] = page.searchParams.getAll("redirect_uri");
  const [state, ...otherStates] = page.searchParams.getAll("state");
  if (
    (page.protocol !== "https:" && page.protocol !== "http:") ||
    !redirectUri ||
    otherRedirects.length > 0 ||
    !URL.canParse(redirectUri) ||
    !state ||
    otherStates.length > 0
  ) {
    return undefined;
  }
  const redirect = new URL(redirectUri);
  return redirect.protocol === "http:" &&
    LOOPBACK_HOSTNAMES.has(redirect.hostname) &&
    redirect.port !== "" &&
    redirect.username === "" &&
    redirect.password === ""
    ? { redirectUri, state }
    : undefined;
}

/**
 * Opens the pasted address as the browser would have. The address carries the sign-in code, so it
 * skips what `fetch` brings along: the proxy of NODE_USE_ENV_PROXY, redirects and traces.
 */
const deliver = (callback: URL) =>
  Effect.callback<boolean>((resume) => {
    const request = NodeHttp.get(callback, { agent: new NodeHttp.Agent() }, (response) => {
      response.resume();
      resume(Effect.succeed(true));
    });
    request.on("error", () => resume(Effect.succeed(false)));
    return Effect.sync(() => request.destroy());
  }).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(false) }));

/**
 * Signs a server of the open session in. Copilot runs the flow, stores the credentials and
 * reconnects the server; its listener may sit on another machine than the user's browser.
 */
export function makeCopilotMcpSignIn(
  currentRuntime: () => AcpSessionRuntime.AcpSessionRuntime["Service"],
): ProviderAdapter.ProviderAdapterV2McpSignIn {
  const pending = new Map<string, PendingSignIn>();

  const controlsFor = Effect.fnUntraced(function* (
    server: string,
    sessionId: string | null | undefined,
  ) {
    const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
    const runtime = currentRuntime();
    const controls = yield* copilotSdkMcpServerControls(runtime).pipe(
      Effect.mapError(() => fail("Send a message in this thread, then sign in again.")),
    );
    const sameSession = Effect.suspend(() =>
      sessionId != null && currentRuntime() === runtime && controls.sessionId() === sessionId
        ? Effect.void
        : Effect.fail(
            fail("This thread's Copilot session has changed. Send a message, then sign in again."),
          ),
    );
    const status = sameSession.pipe(
      Effect.andThen(
        controls
          .status(server)
          .pipe(Effect.mapError(() => fail(`Copilot didn't say whether ${server} is connected.`))),
      ),
      Effect.tap(() => sameSession),
    );
    return { fail, runtime, controls, sameSession, status };
  });

  return {
    start: Effect.fn("CopilotMcpSignIn.start")(function* ({ providerThread, server }) {
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      const { fail, runtime, controls, sameSession, status } = yield* controlsFor(
        server,
        sessionId,
      );
      pending.delete(server);
      const before = yield* status;
      // A notice can outlive its problem, as when the user signed in from a terminal.
      if (before === "connected") return { authorizationUrl: null };
      if (before === undefined || before === "disabled") {
        return yield* fail(`Copilot does not load ${server} in this thread.`);
      }
      const authorizationUrl = yield* controls
        .signIn(server)
        .pipe(Effect.mapError(() => fail(`Copilot couldn't start the sign-in to ${server}.`)));
      if (authorizationUrl === undefined) {
        if ((yield* status) === "connected") return { authorizationUrl: null };
        return yield* fail(`Copilot couldn't connect ${server}.`);
      }
      yield* sameSession;
      const target = callbackTarget(authorizationUrl);
      if (target === undefined || sessionId == null) {
        return yield* fail(
          `T3 Code can't finish this sign-in. Run \`copilot\` in a terminal and use \`/mcp auth\`.`,
        );
      }
      pending.set(server, {
        ...target,
        runtime,
        sessionId,
        expiresAt: (yield* Clock.currentTimeMillis) + SIGN_IN_LIFETIME_MS,
      });
      return { authorizationUrl };
    }),
    complete: Effect.fn("CopilotMcpSignIn.complete")(function* ({
      providerThread,
      server,
      callbackUrl,
    }) {
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      const { fail, runtime, status } = yield* controlsFor(server, sessionId);
      const signIn = pending.get(server);
      if (
        signIn === undefined ||
        signIn.runtime !== runtime ||
        signIn.sessionId !== sessionId ||
        signIn.expiresAt <= (yield* Clock.currentTimeMillis)
      ) {
        pending.delete(server);
        return yield* fail(`Start the sign-in to ${server} again.`);
      }
      const callback = yield* Effect.try({
        try: () => oauthCallbackUrl(callbackUrl, signIn.redirectUri, signIn.state),
        catch: () =>
          fail(
            "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
          ),
      });
      // The address works once, so a second submit must not send it again.
      if (pending.get(server) !== signIn) {
        return yield* fail(`Start the sign-in to ${server} again.`);
      }
      pending.delete(server);
      const denied = callback.searchParams.has("error");
      // A browser on this machine has already opened Copilot's callback page.
      if ((yield* status) === "connected" && !denied) return;
      const delivered = yield* deliver(callback);
      if (denied) return yield* fail(`${server} didn't accept the sign-in. Start again.`);
      const connected = Effect.gen(function* () {
        while ((yield* status) !== "connected") yield* Effect.sleep("500 millis");
      });
      yield* connected.pipe(
        Effect.timeoutOrElse({
          duration: delivered ? "30 seconds" : "2 seconds",
          orElse: () =>
            Effect.fail(fail(`Copilot didn't finish the sign-in to ${server}. Start again.`)),
        }),
      );
    }),
  };
}
