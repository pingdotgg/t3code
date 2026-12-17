import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";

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
  const redirectUri = page.searchParams.get("redirect_uri");
  const [state, ...otherStates] = page.searchParams.getAll("state");
  if (
    (page.protocol !== "https:" && page.protocol !== "http:") ||
    redirectUri === null ||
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
    const status = Effect.suspend(() =>
      sessionId != null && controls.sessionId() === sessionId
        ? controls
            .status(server)
            .pipe(Effect.mapError(() => fail(`Copilot didn't say whether ${server} is connected.`)))
        : Effect.fail(
            fail("This thread's Copilot session has changed. Send a message, then sign in again."),
          ),
    );
    return { fail, runtime, controls, status };
  });

  return {
    start: Effect.fn("CopilotMcpSignIn.start")(function* ({ providerThread, server }) {
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      const { fail, runtime, controls, status } = yield* controlsFor(server, sessionId);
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
      const forget = Effect.sync(() => {
        if (pending.get(server) === signIn) pending.delete(server);
      });
      yield* Effect.gen(function* () {
        // A browser on this machine has already opened Copilot's callback page.
        if ((yield* status) === "connected") return;
        const delivered = yield* HttpClient.get(callback).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.timeout("10 seconds"),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (callback.searchParams.has("error")) {
          return yield* fail(`${server} didn't accept the sign-in. Start again.`);
        }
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
      }).pipe(Effect.ensuring(forget));
    }),
  };
}
