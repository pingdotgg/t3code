import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { copilotCall, type CopilotSessionHandle } from "./sdk.ts";

type PendingSignIns = Map<string, { readonly redirectUri: string; readonly state: string }>;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Copilot runs the sign-in and takes the browser's answer on a local port of its own machine. */
export function makeMcpSignIn(
  sessionFor: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<CopilotSessionHandle, ProviderAdapter.ProviderAdapterProtocolError>,
): ProviderAdapter.ProviderAdapterMcpSignIn {
  const sessions = new WeakMap<CopilotSessionHandle, PendingSignIns>();
  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });

  return {
    start: Effect.fn("CopilotMcpSignIn.start")(function* ({ providerThread, server }) {
      const session = yield* sessionFor(providerThread);
      const pending: PendingSignIns = sessions.get(session) ?? new Map();
      sessions.set(session, pending);
      pending.delete(server);
      const refused = () => fail(server, `GitHub Copilot couldn't start the sign-in to ${server}.`);
      const authorizationUrl = yield* copilotCall("mcp.oauth.login", () =>
        session.signInToMcp(server),
      ).pipe(Effect.mapError(refused));
      if (authorizationUrl === undefined) return { authorizationUrl: null };
      const { searchParams } = yield* Effect.try({
        try: () => new URL(authorizationUrl),
        catch: refused,
      });
      const redirectUri = searchParams.get("redirect_uri");
      const state = searchParams.get("state");
      if (redirectUri !== null && state !== null) pending.set(server, { redirectUri, state });
      return { authorizationUrl };
    }),
    repoint: Effect.fn("CopilotMcpSignIn.repoint")(function* ({ providerThread, server }) {
      const refused = () =>
        fail(
          server.name,
          `Signed in, but ${server.name} didn't reconnect. Restart the agent session to use it.`,
        );
      if (server.transport.type !== "http") return yield* refused();
      const { url, headers } = server.transport;
      const session = yield* sessionFor(providerThread);
      yield* copilotCall("mcp.restartServer", () =>
        session.restartMcpServer(server.name, { url, headers: mcpServerVariableRecord(headers) }),
      ).pipe(Effect.mapError(refused));
    }),
    complete: Effect.fn("CopilotMcpSignIn.complete")(function* ({
      providerThread,
      server,
      callbackUrl,
    }) {
      const session = yield* sessionFor(providerThread);
      const connected = copilotCall("mcp.list", () => session.mcpConnected(server)).pipe(
        Effect.orElseSucceed(() => false),
      );
      // A browser on this machine may already have reached Copilot's own page.
      const pending = sessions.get(session);
      const signIn = pending?.get(server);
      if (yield* connected) {
        if (pending?.get(server) === signIn) pending?.delete(server);
        return;
      }
      if (signIn === undefined) return yield* fail(server, `Start the sign-in to ${server} again.`);
      const callback = yield* Effect.try({
        try: () => oauthCallbackUrl(callbackUrl, signIn.redirectUri, signIn.state),
        catch: () =>
          fail(
            server,
            "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
          ),
      });
      if (!LOOPBACK_HOSTNAMES.has(callback.hostname)) {
        return yield* fail(
          server,
          `GitHub Copilot takes this sign-in at ${callback.host}. Finish it in a browser that can reach that address.`,
        );
      }
      yield* HttpClient.get(callback).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout("10 seconds"),
        Effect.ignore,
      );
      const signedIn = yield* connected.pipe(
        Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("500 millis") }),
        Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.succeed(false) }),
      );
      if (!signedIn) {
        return yield* fail(server, `${server} didn't accept the sign-in. Start again.`);
      }
      if (pending?.get(server) === signIn) pending?.delete(server);
    }),
  };
}
