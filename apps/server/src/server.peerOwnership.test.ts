import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts/orchestrationV2";
import { PEER_LINK_THREAD_STREAM_ROUTE } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "./mcp/McpInvocationContext.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  liveThreadsLayer,
} from "./mcp/McpToolAccess.testkit.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerForwarding from "./peer/PeerForwarding.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import { descriptorOf, linkTo, servePeer } from "./peer/PeerLinks.testkit.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettings from "./serverSettings.ts";
import { layerPeerLinks } from "./server.ts";

const RELAY_URL = "https://relay.example.test/";
const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkThreadStream: true,
  linkClientPairing: true,
  linkPairingForLink: true,
});
const boxThread = ThreadId.make("thread:box");
const boxItem = TurnItemId.make("item:box");
const boxShell = { ...liveThreadShell(boxThread, { activeRunId: null }), title: "On the box" };
const boxProjection = idleThreadProjection(boxShell);

const encodeStreamItem = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);

type RelayOwnerState =
  | { readonly kind: "signed_in"; readonly personId: string }
  | { readonly kind: "signed_out" };

const serveBox = servePeer(
  box,
  Layer.empty,
  HttpRouter.add(
    "GET",
    PEER_LINK_THREAD_STREAM_ROUTE,
    Effect.succeed(
      HttpServerResponse.stream(
        Stream.make(
          `data: ${encodeStreamItem({ kind: "snapshot", snapshotSequence: 7, projection: boxProjection })}\n\n`,
        ).pipe(Stream.concat(Stream.never), Stream.encodeText),
        { contentType: "text/event-stream" },
      ),
    ),
  ),
);

it.effect(
  "server layerPeerLinks wires TeamRelay and ManagedPolicy so WebSocket and non-MCP peer paths verify private machine ownership",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const policyDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-server-peer-policy-" });
        const policyPath = path.join(policyDir, "policy.json");
        yield* fs.writeFileString(
          policyPath,
          JSON.stringify({
            schemaVersion: 1,
            organization: "Acme",
            privateBotEnvironment: {
              environmentId: box.environmentId,
              ownerPersonId: "owner-1",
            },
          }),
        );

        const relayState = yield* Ref.make<RelayOwnerState>({
          kind: "signed_in",
          personId: "owner-1",
        });

        const layerRoutingHttp = Layer.effect(
          HttpClient.HttpClient,
          Effect.gen(function* () {
            const fetchClient = yield* HttpClient.HttpClient;
            return HttpClient.make((request) =>
              request.url === RELAY_URL
                ? Ref.get(relayState).pipe(
                    Effect.map((state) =>
                      state.kind === "signed_out"
                        ? HttpClientResponse.fromWeb(
                            request,
                            Response.json({ error: "signed out" }, { status: 403 }),
                          )
                        : HttpClientResponse.fromWeb(
                            request,
                            Response.json(
                              {
                                result: {
                                  personId: state.personId,
                                  email: "owner@example.com",
                                  displayName: "Owner",
                                  orgRole: "member",
                                },
                              },
                              { status: 200 },
                            ),
                          ),
                    ),
                  )
                : fetchClient.execute(request),
            );
          }),
        ).pipe(Layer.provide(FetchHttpClient.layer));

        const layerSettings = ServerSettings.layerTest({ teamRelayUrl: RELAY_URL });
        const layerBase = Layer.mergeAll(
          EnvironmentAuth.layer.pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(layerSettings),
            Layer.provide(Sqlite.layerMemory),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerEnvironment.layerIdentity),
          ),
          layerSettings,
          Sqlite.layerMemory,
          ServerSecretStore.layer,
          layerRoutingHttp,
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(laptop.environmentId),
            getDescriptor: Effect.succeed(laptop),
          }),
          Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost"),
          liveThreadsLayer,
        ).pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-peer-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.fresh,
        );

        const peerContext = yield* layerPeerLinks.pipe(
          Layer.provideMerge(layerBase),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
            ),
          ),
          Layer.fresh,
          Layer.build,
        );

        const links = Context.get(peerContext, PeerLinks.PeerLinks);
        const relay = Context.get(peerContext, PeerThreadRelay.PeerThreadRelay);
        const pairing = Context.get(peerContext, PeerClientPairing.PeerClientPairing);
        const forwarding = Context.get(peerContext, PeerForwarding.PeerForwarding);
        const auth = Context.get(peerContext, EnvironmentAuth.EnvironmentAuth);

        yield* linkTo(links, b, "full-access");
        const clientSession = yield* auth.issueSession({
          scopes: AuthStandardClientScopes,
          label: "Phone",
        });

        const botScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          issuedAt: 0,
          requestNamespace: "wiring-test",
          capabilities: new Set(["bot", "orchestration"] as const),
          linkedEnvironments: true,
          thread: {
            threadId: ThreadId.make("thread:bot-owner"),
            providerSessionId: "session:bot-owner",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
        };

        // Call every service without ManagedPolicy or TeamRelay in the call-time environment,
        // matching WebSocket and non-MCP callers in production.
        const initialSnapshot = yield* relay
          .subscribe({ environmentId: box.environmentId, threadId: boxThread })
          .pipe(Stream.runHead);
        expect(initialSnapshot._tag).toBe("Some");
        if (initialSnapshot._tag === "Some") {
          expect(initialSnapshot.value.kind).toBe("snapshot");
        }

        const paired = yield* pairing.request(
          { environmentId: box.environmentId },
          { sessionId: clientSession.sessionId, scopes: AuthStandardClientScopes },
        );
        expect(paired.type).toBe("credential");

        const listedWhileVerified = yield* forwarding.links(botScope);
        expect(listedWhileVerified.links).toMatchObject([
          { environmentId: box.environmentId, privateForOwner: true },
        ]);

        for (const nextState of [
          { kind: "signed_out" } as const,
          { kind: "signed_in", personId: "owner-2" } as const,
        ]) {
          yield* Ref.set(relayState, nextState);
          yield* Ref.set(b.bearers, []);

          const streamFailure = yield* relay
            .subscribe({ environmentId: box.environmentId, threadId: boxThread })
            .pipe(Stream.runHead, Effect.flip);
          expect(streamFailure).toMatchObject({ reason: "rejected", label: "Box" });
          expect(streamFailure.message).toContain(
            "Unable to verify the owner of this private machine",
          );

          const historyFailure = yield* relay
            .historyPage({
              environmentId: box.environmentId,
              threadId: boxThread,
              cursor: "cursor-1",
            })
            .pipe(Effect.flip);
          expect(historyFailure).toMatchObject({ reason: "rejected", label: "Box" });

          const itemFailure = yield* relay
            .item({ environmentId: box.environmentId, threadId: boxThread, itemId: boxItem })
            .pipe(Effect.flip);
          expect(itemFailure).toMatchObject({ reason: "rejected", label: "Box" });

          const pairingFailure = yield* pairing
            .request(
              { environmentId: box.environmentId },
              { sessionId: clientSession.sessionId, scopes: AuthStandardClientScopes },
            )
            .pipe(Effect.flip);
          expect(pairingFailure).toMatchObject({ reason: "pairing_rejected" });
          expect(pairingFailure.message).toContain(
            "Unable to verify the owner of this private machine",
          );

          const listedWhileDenied = yield* forwarding.links(botScope);
          expect(listedWhileDenied.links).toMatchObject([
            { environmentId: box.environmentId, privateForOwner: false },
          ]);

          const forwardFailure = yield* forwarding
            .readThread(botScope, box.environmentId, { threadId: boxThread })
            .pipe(Effect.flip);
          expect(forwardFailure).toMatchObject({ code: "capability_denied" });
          expect(forwardFailure.message).toContain(
            "Unable to verify the owner of this private machine",
          );

          // No bearer token ever leaves for the private VM once ownership verification fails.
          expect(yield* Ref.get(b.bearers)).toEqual([]);
        }
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);
