// What an environment serves its linked environments for MCP login sync. Sealed bytes go in and
// out: no opened grant, bare sync key or private key is ever in an answer or a log.
import {
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpLoginSync from "./McpLoginSync.ts";
import * as McpLoginSyncPeer from "./McpLoginSyncPeer.ts";
import * as McpLoginSyncStore from "./McpLoginSyncStore.ts";

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/** Logs why, and tells the peer only that it failed. */
const internalError = (cause: unknown) =>
  Effect.logError("MCP login sync with a linked environment failed.", { cause }).pipe(
    Effect.andThen(
      Effect.fail(
        new EnvironmentHttpInternalServerError({ message: "The login could not be synced." }),
      ),
    ),
  );

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLoginSync",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const links = yield* PeerLinks.PeerLinks;
    const settings = yield* ServerSettings.ServerSettingsService;
    const store = yield* McpLoginSyncStore.McpLoginSyncStore;
    const sync = yield* McpLoginSync.McpLoginSync;
    const peer = yield* McpLoginSyncPeer.McpLoginSyncPeer;

    const refused = new EnvironmentHttpForbiddenError({
      message: "MCP logins are shared only over full-access links in both directions.",
    });

    /** Admits a full-access peer link's own session, where no policy switches this sync off. */
    const admitSession = Effect.fnUntraced(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* noStore;
      // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
      if (request.headers.origin !== undefined) return yield* refused;
      const caller = yield* auth.authenticateMcpClient(request).pipe(
        Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, internalError),
        Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
          Effect.fail(
            new EnvironmentHttpUnauthorizedError({
              message: "Only a linked environment's session is accepted here.",
            }),
          ),
        ),
      );
      if (
        !caller.peerLink ||
        caller.access !== "full-access" ||
        McpLoginSyncPeer.loginSyncOff(links, settings)
      ) {
        return yield* refused;
      }
    });

    /**
     * Also requires this environment's link back to the caller to work right now, so a one-way
     * link transfers nothing. The caller names itself: a session does not record which
     * environment holds it, and one with full access could run code here anyway.
     */
    const admit = Effect.fnUntraced(function* (environmentId: EnvironmentId | undefined) {
      yield* admitSession();
      if (environmentId === undefined) return yield* refused;
      // Not proven is refused, whether the link is missing, revoked there or not answering.
      const linkedBack = yield* peer
        .confirmLink(environmentId)
        .pipe(Effect.orElseSucceed(() => false));
      if (!linkedBack) return yield* refused;
      return environmentId;
    });

    const save = Effect.fnUntraced(function* (
      headers: { readonly "x-t3-environment-id"?: EnvironmentId | undefined },
      grant: {
        readonly serverKey: string;
        readonly version: number;
        readonly ciphertext: string;
      },
      revoked: boolean,
    ) {
      const updatedByEnvironmentId = yield* admit(headers["x-t3-environment-id"]);
      const result = yield* sync
        .receive({
          serverKey: grant.serverKey,
          version: grant.version,
          sealed: Result.getOrThrow(Base64.decode(grant.ciphertext)),
          revoked,
          updatedByEnvironmentId,
        })
        .pipe(Effect.catch(internalError));
      return { result };
    });

    return handlers
      .handle(
        "access",
        Effect.fn("environment.peerLoginSync.access")(function* () {
          yield* admitSession();
          return { ok: true as const };
        }),
      )
      .handle(
        "putGrant",
        Effect.fn("environment.peerLoginSync.putGrant")((args) =>
          save(args.headers, args.payload, false),
        ),
      )
      .handle(
        "revokeGrant",
        Effect.fn("environment.peerLoginSync.revokeGrant")((args) =>
          save(args.headers, args.payload, true),
        ),
      )
      .handle(
        "getGrant",
        Effect.fn("environment.peerLoginSync.getGrant")(function* (args) {
          yield* admit(args.headers["x-t3-environment-id"]);
          const held = yield* sync.offer(args.query.serverKey).pipe(Effect.catch(internalError));
          return {
            grant: Option.match(held, {
              onNone: () => null,
              onSome: ({ sealed, ...grant }) => ({ ...grant, ciphertext: Base64.encode(sealed) }),
            }),
          };
        }),
      )
      .handle(
        "wrapKey",
        Effect.fn("environment.peerLoginSync.wrapKey")(function* (args) {
          yield* admit(args.headers["x-t3-environment-id"]);
          const { publicKey } = yield* store.wrapKeyPair.pipe(Effect.catch(internalError));
          return { publicKey: Base64.encode(publicKey) };
        }),
      )
      .handle(
        "syncKey",
        Effect.fn("environment.peerLoginSync.syncKey")(function* (args) {
          const environmentId = yield* admit(args.headers["x-t3-environment-id"]);
          return yield* sync
            .answerKey(environmentId, args.payload.claim ?? undefined)
            .pipe(Effect.catch(internalError));
        }),
      );
  }),
);
