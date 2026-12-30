import type { AuthAccessSnapshot, AuthAccessStreamSnapshotEvent } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpForbiddenError } from "@t3tools/contracts/environmentConnectHttp";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";

import { accessFailureMessage } from "../accessMatrix.ts";
import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { createdPairingLinkEnded } from "../environmentAccess.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import {
  applyAuthAccessStreamEvent,
  createAuthEnvironmentAtoms,
  EMPTY_AUTH_ACCESS_SNAPSHOT,
  rereadAuthAccess,
} from "./auth.ts";
import { createPeerPairingCodeCommand, PeerPairingCodeError } from "./peerPairingCode.ts";
import { runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";

describe("applyAuthAccessStreamEvent", () => {
  it("accumulates rapid pairing-link and client updates into one snapshot", () => {
    const pairingLink = {
      id: "pairing-link",
      scopes: ["orchestration:read"],
      subject: "subject",
      label: "Phone",
      createdAt: DateTime.makeUnsafe("2036-04-07T00:00:00.000Z"),
      expiresAt: DateTime.makeUnsafe("2036-04-07T00:05:00.000Z"),
    } as const;
    const clientSession = {
      sessionId: AuthSessionId.make("session-client"),
      subject: "subject",
      scopes: ["orchestration:read"],
      method: "browser-session-cookie",
      client: {
        label: "Phone",
        deviceType: "mobile",
      },
      issuedAt: DateTime.makeUnsafe("2036-04-07T00:00:00.000Z"),
      expiresAt: DateTime.makeUnsafe("2036-05-07T00:00:00.000Z"),
      lastConnectedAt: null,
      connected: true,
      current: false,
    } as const;

    const withPairingLink = applyAuthAccessStreamEvent(EMPTY_AUTH_ACCESS_SNAPSHOT, {
      version: 1,
      revision: 1,
      type: "pairingLinkUpserted",
      payload: pairingLink,
    });
    const withClient = applyAuthAccessStreamEvent(withPairingLink, {
      version: 1,
      revision: 2,
      type: "clientUpserted",
      payload: clientSession,
    });

    expect(withClient).toEqual({
      pairingLinks: [pairingLink],
      clientSessions: [clientSession],
    });
  });
});

describe("rereadAuthAccess", () => {
  it.effect("ends a link that was gone before any snapshot listed it, and not before", () =>
    Effect.gen(function* () {
      const answers = yield* Queue.unbounded<AuthAccessStreamSnapshotEvent>();
      const empty = (): AuthAccessStreamSnapshotEvent => ({
        version: 1,
        revision: 1,
        type: "snapshot",
        payload: { ...EMPTY_AUTH_ACCESS_SNAPSHOT },
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const atom = Atom.make(Stream.fromEffectRepeat(Queue.take(answers)));
      const seen = yield* Queue.unbounded<AuthAccessSnapshot>();
      registry.subscribe(atom, (result) => {
        if (result._tag === "Success") Queue.offerUnsafe(seen, result.value.payload);
      });
      yield* Queue.offer(answers, empty());
      yield* Queue.take(seen);

      const staleSnapshot = rereadAuthAccess(registry, atom);
      const created = { id: "link", expiresAt: "2999-01-01T00:00:00.000Z", staleSnapshot };
      expect(staleSnapshot).not.toBeNull();
      expect(createdPairingLinkEnded(created, staleSnapshot, 0)).toBe(false);

      // The answer looks the same as the snapshot from before the link.
      yield* Queue.offer(answers, empty());
      let latest = yield* Queue.take(seen);
      if (latest === staleSnapshot) latest = yield* Queue.take(seen);
      expect(createdPairingLinkEnded(created, latest, 0)).toBe(true);
    }),
  );
});

describe("pairing credential policy refusal", () => {
  it.effect(
    "preserves EnvironmentHttpForbiddenError for pairing link creation and marks peer pairing codes as not_allowed",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("env-policy");
        const prepared: PreparedConnection = {
          environmentId,
          label: "Work Mac",
          httpBaseUrl: "http://127.0.0.1:49477",
          socketUrl: "ws://127.0.0.1:49477/ws",
          httpAuthorization: { _tag: "Bearer", token: "tok" },
          target: new BearerConnectionTarget({
            environmentId,
            label: "Work Mac",
            connectionId: "conn-1",
          }),
          descriptor: {
            environmentId,
            label: "Work Mac",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: true, peerLinkPairingCodes: true },
          },
        };
        const supervisor = EnvironmentSupervisor.of({
          target: prepared.target,
          prepared: yield* SubscriptionRef.make(Option.some(prepared)),
        } as unknown as EnvironmentSupervisor["Service"]);
        const environmentRegistry = EnvironmentRegistry.of({
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        } as Pick<EnvironmentRegistry["Service"], "run"> as EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry, environmentRegistry),
            layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentHttpForbiddenError",
                    message: "Remote clients are disabled by policy.",
                  },
                  { status: 403 },
                ),
              ),
            ),
          ),
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const auth = createAuthEnvironmentAtoms(runtime);
        const createResult = yield* Effect.promise(() =>
          runAtomCommand(
            registry,
            auth.createPairingCredential,
            { environmentId, input: {} },
            { reportFailure: false },
          ),
        );
        expect(createResult._tag).toBe("Failure");
        if (createResult._tag !== "Failure") return;
        const failure = squashAtomCommandFailure(createResult);
        expect(failure).toBeInstanceOf(EnvironmentHttpForbiddenError);
        expect(accessFailureMessage(failure, "Work Mac", mSource)).toBe(
          "Remote clients are disabled by policy.",
        );

        const mintPeerCode = createPeerPairingCodeCommand(runtime);
        const peerResult = yield* Effect.promise(() =>
          runAtomCommand(
            registry,
            mintPeerCode,
            { environmentId, input: "full-access" },
            { reportFailure: false },
          ),
        );
        expect(peerResult._tag).toBe("Failure");
        if (peerResult._tag !== "Failure") return;
        const peerError = squashAtomCommandFailure(peerResult);
        expect(peerError).toBeInstanceOf(PeerPairingCodeError);
        expect((peerError as PeerPairingCodeError).reason).toBe("not_allowed");
      }).pipe(Effect.scoped),
  );
});
