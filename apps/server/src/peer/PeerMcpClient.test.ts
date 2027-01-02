import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { expect, it } from "@effect/vitest";
import { spkiPin } from "@t3tools/shared/e2eeTunnel";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as E2eeTunnel from "../e2ee/E2eeTunnel.ts";
import * as TlsIdentity from "../e2ee/TlsIdentity.ts";
import { tunnelOrigin } from "../e2ee/tunnelConnections.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const Result = Schema.Struct({ modes: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns this request's mode limits.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("hold", {
    description: "Holds a tool request open.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

const hereDescriptor = descriptorOf("environment-a", "A");
const layerHere = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(hereDescriptor.environmentId),
    getDescriptor: Effect.succeed(hereDescriptor),
  }),
);

const layerFixedPeerLink = (
  box: ReturnType<typeof descriptorOf>,
  overrides: Partial<PeerLinks.PeerLinks["Service"]> = {},
) =>
  Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      link: () => Effect.die("unused"),
      linkUnlessLinked: () => Effect.die("unused"),
      list: Effect.succeed([]),
      summary: () => Effect.succeedNone,
      names: Effect.succeed([]),
      get: () => Effect.succeedNone,
      unlink: () => Effect.die("unused"),
      resolve: () =>
        Effect.succeed({
          link: {
            environmentId: box.environmentId,
            label: box.label,
            urls: ["https://peer.example"],
            access: "auto",
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe(1),
            lastReachedAt: null,
            lastError: null,
          },
          url: "https://peer.example",
          dialUrl: "https://peer.example",
          token: "fixture",
          capabilities: box.capabilities,
        }),
      recordOutcome: () => Effect.void,
      recordExpiry: () => Effect.void,
      ...overrides,
    }),
  );

/** One `probe` call to a linked peer at a remote address, answered by `http`. */
const probeThrough = Effect.fn(function* (
  http: HttpClient.HttpClient,
  links: Partial<PeerLinks.PeerLinks["Service"]> = {},
) {
  const box = descriptorOf("environment-box", "Box");
  const context = yield* Layer.build(
    PeerMcpClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          layerHere,
          layerFixedPeerLink(box, links),
        ),
      ),
    ),
  );
  return Context.get(context, PeerMcpClient.PeerMcpClient).call({
    environmentId: box.environmentId,
    tool: "probe",
    arguments: {},
    limits: { runtimeMode: "approval-required", interactionMode: "plan" },
    success: Result,
  });
});

const probeResult = JSON.stringify({
  result: { content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }] },
});

it.effect("reuses an initialized session before its first call finishes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const modes = McpInvocationContext.McpInvocationContext.pipe(
        Effect.map((scope) => {
          const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
          return { modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` };
        }),
      );
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => modes),
        hold: McpToolAccess.reads(() =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(modes),
          ),
        ),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const held = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "hold",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const before = (yield* Ref.get(b.bearers)).length;
      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        }),
      ).toEqual({ modes: "approval-required/plan" });
      // One tool POST; no second initialize or initialized notification.
      expect((yield* Ref.get(b.bearers)).length - before).toBe(1);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(held)).toEqual({ modes: "auto/default" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the expiry the peer answers with, so a used link outlives its first 30 days", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const linked = yield* linkTo(links, b);
      const day = 24 * 60 * 60 * 1000;
      const call = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Result,
      });
      const storedExpiry = links
        .get(box.environmentId)
        .pipe(
          Effect.map((link) => (Option.isSome(link) ? link.value.expiresAt.epochMilliseconds : 0)),
        );
      const expiryThere = b.linkedSessions.pipe(
        Effect.map((sessions) => sessions[0]?.expiresAt.epochMilliseconds),
      );
      const linkedAt = linked.linkedAt.epochMilliseconds;
      expect(yield* storedExpiry).toBe(linkedAt + 30 * day);

      yield* TestClock.adjust("20 days");
      yield* call;
      expect(yield* expiryThere).toBe(linkedAt + 50 * day);
      expect(yield* storedExpiry).toBe(linkedAt + 50 * day);

      yield* TestClock.adjust("20 days");
      expect(yield* call).toEqual({ modes: "" });
      expect(yield* storedExpiry).toBe(linkedAt + 70 * day);

      // Idle for the whole window, the link expires on both sides.
      yield* TestClock.adjust("30 days");
      expect((yield* call.pipe(Effect.flip)).code).toBe("capability_denied");
      expect((yield* links.list)[0]?.status).toBe("expired");
      expect(yield* b.linkedSessions).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("renews a missing peer session once and reuses its replacement", () =>
  Effect.gen(function* () {
    const sessionHeaders: Array<string | undefined> = [];
    const statuses = [200, 202, 404, 200, 202, 200, 200, 200];
    const outcomes: Array<string | null> = [];
    const expiries: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const index = sessionHeaders.length;
        sessionHeaders.push(request.headers["mcp-session-id"]);
        const status = statuses[index];
        if (status === undefined) throw new Error("Unexpected retry");
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            index === 7
              ? "{}"
              : index >= 5
                ? JSON.stringify({
                    result: {
                      content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }],
                    },
                  })
                : "",
            {
              status,
              headers:
                index === 0
                  ? {
                      "mcp-session-id": "old",
                      [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: "1970-01-02T00:00:00.000Z",
                    }
                  : index === 3
                    ? { "mcp-session-id": "renewed" }
                    : {},
            },
          ),
        );
      }),
    );
    const probe = yield* probeThrough(http, {
      recordOutcome: (_, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
      recordExpiry: (_, expiresAt) =>
        Effect.sync(() => expiries.push(DateTime.formatIso(expiresAt))),
    });
    for (let call = 0; call < 2; call++) {
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
    }
    // An answer with neither a result nor an error is the link's problem, not the call's.
    const empty = yield* probe.pipe(Effect.flip);
    expect(outcomes).toEqual([null, null, empty.message]);
    // Only the handshake answered with an expiry, and it is kept.
    expect(expiries).toEqual(["1970-01-02T00:00:00.000Z"]);
    expect(sessionHeaders).toEqual([
      undefined,
      "old",
      "old",
      undefined,
      "renewed",
      "renewed",
      "renewed",
      "renewed",
    ]);
  }),
);

it.effect("bounds the session handshake, not a tool call that waits longer", () =>
  Effect.gen(function* () {
    const arrived = yield* Queue.unbounded<number>();
    const answer = yield* Deferred.make<void>();
    let requests = 0;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = requests++;
        yield* Queue.offer(arrived, index);
        // The first initialize, then the next initialized notification, never answer;
        // the third session's tool call answers late.
        if (index === 0 || index === 2) return yield* Effect.never;
        if (index === 5) yield* Deferred.await(answer);
        return HttpClientResponse.fromWeb(
          request,
          new Response(index === 5 ? probeResult : "", {
            status: index === 4 ? 202 : 200,
            headers: { "mcp-session-id": "session" },
          }),
        );
      }),
    );
    const probe = yield* probeThrough(http);

    for (const requestsBeforeStall of [1, 2]) {
      const stalled = yield* probe.pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.takeN(arrived, requestsBeforeStall);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(stalled)).toMatchObject({
        code: "orchestration_error",
        message: expect.stringMatching(/did not start a session.*Retry once in a moment/),
      });
    }

    const waiting = yield* Effect.forkScoped(probe);
    yield* Queue.takeN(arrived, 3);
    yield* TestClock.adjust(Duration.minutes(1));
    yield* Deferred.succeed(answer, undefined);
    expect(yield* Fiber.join(waiting)).toEqual({ modes: "approval-required/plan" });
  }),
);

/** Answers each request in order with a status, or drops the connection for "drop". */
const answering = (answers: ReadonlyArray<number | "drop">) => {
  let requests = 0;
  return HttpClient.make((request) => {
    const answer = answers[requests++];
    if (answer === undefined) return Effect.die("Unexpected retry");
    return answer === "drop"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "ECONNRESET" }),
          }),
        )
      : Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("", { status: answer, headers: { "mcp-session-id": "session" } }),
          ),
        );
  });
};

it.effect.each([
  {
    name: "a peer no address answers as",
    answers: [],
    silent: true,
    says: [
      /^Box did not answer at https:\/\/peer\.example, https:\/\/box\.example\. /,
      /the call did not run there/,
      /Retrying right away rarely helps/,
    ],
  },
  {
    name: "a session that never starts",
    answers: ["drop"],
    says: [/did not start a session/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a gateway error before the session starts",
    answers: [502],
    says: [/answered HTTP 502 instead of T3 Code/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a reply lost after the tool request left",
    answers: [200, 202, "drop"],
    says: [/dropped before its reply arrived/, /may still have run there/, /Retry a read once/],
  },
  {
    name: "a tunnel timeout on the tool request",
    answers: [200, 202, 524],
    says: [/answered HTTP 524 instead of T3 Code/, /may still have run there/, /Retry a read once/],
  },
] as const)("tells the agent what failed and whether to retry: $name", (failure) =>
  Effect.gen(function* () {
    const outcomes: Array<string | null> = [];
    const probe = yield* probeThrough(answering(failure.answers), {
      recordOutcome: (_environmentId, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
      ...("silent" in failure
        ? {
            resolve: () =>
              Effect.fail(
                PeerLinks.LinkedPeerSilent.at({
                  label: "Box",
                  urls: ["https://peer.example", "https://box.example"],
                }),
              ),
          }
        : {}),
    });
    const failed = yield* Effect.flip(probe);
    // Still the code RemoteDelegation follows again, unlike a revoked or expired link.
    expect(failed.code).toBe("orchestration_error");
    for (const said of failure.says) expect(failed.message).toMatch(said);
    // A user is shown the same failure without the last pattern, the advice to the agent.
    const diagnosis = PeerMcpClient.isPeerTransportFailure(failed) ? failed.diagnosis : "";
    for (const said of failure.says.slice(0, -1)) expect(diagnosis).toMatch(said);
    expect(diagnosis).not.toMatch(failure.says.at(-1)!);
    // A lost transport says nothing lasting about the link, so the listing stays clean.
    expect(outcomes).toEqual([]);
  }),
);

/** A peer whose tunnel holds a real key while its descriptor advertises another one. */
const serveTunnelledPeer = Effect.gen(function* () {
  const handlers = McpToolAccess.toLayer(toolkit, {
    probe: McpToolAccess.reads(() => Effect.succeed({ modes: "tunnelled" })),
    hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
  });
  const signature = yield* Signature.Signature;
  const { privateKey } = yield* signature.generateKeyPair(Signature.mlDsa65);
  const otherPin = spkiPin(new Uint8Array(32));
  const box = descriptorOf("environment-box", "Box");
  const identity = yield* TlsIdentity.fromPrivateKey(privateKey);
  const serveHostKey = HttpRouter.middleware<{ provides: TlsIdentity.TlsIdentity }>()(
    Effect.succeed((httpEffect) =>
      Effect.provideService(httpEffect, TlsIdentity.TlsIdentity, identity),
    ),
  ).layer;
  const plain: Array<string> = [];
  /** Runs while the peer holds back its answer to the next request for `path`. */
  const meanwhile = { path: "", run: Effect.void };
  const recordPlain = HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const socket = NodeHttpServerRequest.toIncomingMessage(request).socket;
        if (tunnelOrigin(socket) === undefined) plain.push(request.url);
        if (request.url.startsWith(meanwhile.path)) {
          const { run } = meanwhile;
          meanwhile.run = Effect.void;
          yield* run;
        }
        return yield* httpEffect;
      }),
    { global: true },
  );
  const b = yield* servePeer(
    { ...box, e2eeTunnelPin: otherPin },
    McpHttpServer.toolkitRegistration(toolkit, handlers),
    E2eeTunnel.routeLayer.pipe(Layer.provide(serveHostKey), Layer.provide(recordPlain)),
  );
  const context = yield* Layer.build(layerLinkingEnvironment(descriptorOf("environment-a", "A")));
  const links = Context.get(context, PeerLinks.PeerLinks);
  const client = Context.get(context, PeerMcpClient.PeerMcpClient);
  const isPublic = (url: string) =>
    url.startsWith("/.well-known/t3/environment") || url.startsWith("/api/e2e/tunnel");
  return {
    meanwhile,
    b,
    box,
    hostPin: identity.pin,
    otherPin,
    plain,
    links,
    client,
    isPublic,
  };
}).pipe(Effect.provide(NodeCrypto.layer));

it.effect(
  "reaches a peer that has a tunnel key only through its tunnel, and never past a wrong key",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { b, box, hostPin, otherPin, plain, links, client, isPublic } =
          yield* serveTunnelledPeer;
        // The tunnel answers with a key other than the advertised one: no pairing code leaves.
        const refusedLink = yield* linkTo(links, b).pipe(Effect.flip);
        expect(refusedLink.message).toContain("not the one pinned");
        expect(plain.filter((url) => !isPublic(url))).toEqual([]);

        yield* Ref.update(b.descriptor, (current) => ({
          ...current,
          e2eeTunnelPin: hostPin,
        }));
        yield* linkTo(links, b);
        const answered = yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        });
        expect(answered).toEqual({ modes: "tunnelled" });
        expect(plain.filter((url) => !isPublic(url))).toEqual([]);

        // Later advertising another key is refused before the token is sent anywhere.
        const bearersBefore = (yield* Ref.get(b.bearers)).length;
        yield* Ref.update(b.descriptor, (current) => ({ ...current, e2eeTunnelPin: otherPin }));
        const refusedCall = yield* client
          .call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: Result,
          })
          .pipe(Effect.flip);
        expect(refusedCall.message).toContain("different encryption key");
        expect((yield* Ref.get(b.bearers)).length).toBe(bearersBefore);
        const link = yield* links.get(box.environmentId);
        expect(link._tag === "Some" ? link.value.lastError : null).toContain(
          "different encryption key",
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reaches a peer without a key directly until it offers one, and never again after", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { b, box, hostPin, plain, links, client, isPublic, meanwhile } =
        yield* serveTunnelledPeer;
      const offer = (e2eeTunnelPin?: string) =>
        Ref.update(b.descriptor, ({ e2eeTunnelPin: _, ...rest }) => ({
          ...rest,
          ...(e2eeTunnelPin === undefined ? {} : { e2eeTunnelPin }),
        }));
      const sentInPlain = () => plain.filter((url) => !isPublic(url)).length;
      const probe = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Result,
      });

      yield* offer();
      yield* linkTo(links, b);
      yield* probe;
      const before = sentInPlain();
      expect(before).toBeGreaterThan(0);

      // A call that is not shown the key sends nothing once another call pinned it meanwhile.
      meanwhile.path = "/.well-known/t3/environment";
      meanwhile.run = offer(hostPin).pipe(
        Effect.andThen(links.resolve(box.environmentId)),
        Effect.andThen(offer()),
        Effect.orDie,
      );
      const overtaken = yield* Effect.flip(links.resolve(box.environmentId));
      expect(overtaken.message).toContain("just pinned for this link");

      // The peer updates. The same link moves into its tunnel.
      yield* offer(hostPin);
      expect(yield* probe).toEqual({ modes: "tunnelled" });
      expect(sentInPlain()).toBe(before);

      yield* offer();
      const bearersBefore = (yield* Ref.get(b.bearers)).length;
      const refused = yield* Effect.flip(probe);
      expect(refused.message).toContain("did not offer its encryption key");
      expect(sentInPlain()).toBe(before);
      expect((yield* Ref.get(b.bearers)).length).toBe(bearersBefore);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a link that signed in without the key never replaces one that pinned it meanwhile", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { b, box, hostPin, links, meanwhile } = yield* serveTunnelledPeer;
      const offered = yield* Ref.get(b.descriptor);
      const { e2eeTunnelPin: _, ...keyless } = offered;
      yield* Ref.set(b.descriptor, keyless);
      meanwhile.path = "/oauth/mcp/token";
      meanwhile.run = Ref.set(b.descriptor, { ...keyless, e2eeTunnelPin: hostPin }).pipe(
        Effect.andThen(linkTo(links, b)),
        Effect.orDie,
      );
      const overtaken = yield* Effect.flip(linkTo(links, b));
      expect(overtaken.message).toContain("with another encryption key");
      // The pinned link still opens the tunnel that only its key can.
      const resolved = yield* links.resolve(box.environmentId);
      expect(resolved.dialUrl).not.toBe(resolved.url);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("links with the host key the user's client trusts over the one the peer advertises", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { b, box, hostPin, otherPin, plain, links, isPublic } = yield* serveTunnelledPeer;
      const linkWithPin = (e2eeTunnelPin: string) =>
        b.auth.issuePairingCredential().pipe(
          Effect.flatMap((pairing) =>
            links.link({
              url: b.url,
              pairingCode: pairing.credential,
              access: "auto",
              e2eeTunnelPin,
            }),
          ),
        );

      // A wrong trusted key is refused at the tunnel, whatever the descriptor says.
      yield* Ref.update(b.descriptor, (current) => ({
        ...current,
        e2eeTunnelPin: hostPin,
      }));
      const refused = yield* linkWithPin(otherPin).pipe(Effect.flip);
      expect(refused.message).toContain("not the one pinned");
      expect(plain.filter((url) => !isPublic(url))).toEqual([]);
      expect((yield* links.get(box.environmentId))._tag).toBe("None");

      // The trusted key reaches the real tunnel although the descriptor advertises another.
      yield* Ref.update(b.descriptor, (current) => ({ ...current, e2eeTunnelPin: otherPin }));
      yield* linkWithPin(hostPin);
      expect(plain.filter((url) => !isPublic(url))).toEqual([]);

      // Once linked, a different trusted key is refused before anything is sent.
      const bearersBefore = (yield* Ref.get(b.bearers)).length;
      const changed = yield* linkWithPin(otherPin).pipe(Effect.flip);
      expect(changed.message).toContain("not the one pinned when it was linked");
      expect((yield* Ref.get(b.bearers)).length).toBe(bearersBefore);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
