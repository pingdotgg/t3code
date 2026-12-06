import {
  BearerConnectionCredential,
  ConnectionOnboarding,
  CredentialStore,
} from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { callScopedMcpApproval } from "@t3tools/client-runtime/state/connectMcpApproval";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ConnectionStorage from "./storage";

it.effect(
  "loads the exact scoped OAuth credential from IndexedDB without using the legacy root credential",
  () =>
    Effect.gen(function* () {
      const origin = "https://gateway.example.test";
      const first = EnvironmentId.make("storage-scoped-first");
      const second = EnvironmentId.make("storage-scoped-second");
      const office = { environmentId: first, label: "Office", httpBaseUrl: `${origin}/e/office` };
      const studio = { environmentId: second, label: "Studio", httpBaseUrl: `${origin}/e/studio` };
      const rootKey = `bearer:${first}:${origin}`;
      const officeKey = ConnectionOnboarding.bearerConnectionId(first, office.httpBaseUrl + "/");
      const studioKey = ConnectionOnboarding.bearerConnectionId(second, studio.httpBaseUrl);
      const stores = () =>
        Layer.build(Layer.fresh(ConnectionStorage.layer)).pipe(
          Effect.map((ctx) => Context.get(ctx, CredentialStore.ConnectionCredentialStore)),
        );
      const writer = yield* stores();
      for (const [key, token] of [
        [rootKey, "legacy"],
        [officeKey, "office"],
        [studioKey, "studio"],
      ] as const) {
        yield* writer.put(key, new BearerConnectionCredential({ token }));
      }
      const reader = yield* stores();
      expect(
        yield* reader.get(ConnectionOnboarding.bearerConnectionId(first, origin + "/")),
      ).toMatchObject({ value: { token: "legacy" } });

      const calls: Array<{ path: string; authorization: string | null }> = [];
      const http = layerRemoteHttpClient((input, init) => {
        const { pathname } = new URL(String(input));
        const host = pathname.startsWith("/e/office/") ? office : studio;
        expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
        if (pathname.endsWith("/.well-known/t3/environment")) {
          return Promise.resolve(
            Response.json({
              environmentId: host.environmentId,
              label: host.label,
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
          );
        }
        calls.push({
          path: pathname,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        return Promise.resolve(
          pathname.endsWith("/decision")
            ? Response.json({ redirectTo: "https://agent.example.test/callback?code=issued" })
            : Response.json({
                clientName: "Agent",
                redirectHost: "agent.example.test",
                environmentHost: "gateway.example.test",
              }),
        );
      });
      const request = { kind: "approval", payload: {} } as const;
      const approve = (host: typeof office, store = reader) =>
        callScopedMcpApproval({ host, call: request }).pipe(
          Effect.provideService(CredentialStore.ConnectionCredentialStore, store),
          Effect.provide(http),
        );
      yield* approve(office);
      yield* approve(studio);
      yield* callScopedMcpApproval({
        host: studio,
        call: {
          kind: "decision",
          payload: {
            authorization: {},
            decision: {
              _tag: "pairing-code",
              access: "read-only",
              code: "approval",
            },
          },
        },
      }).pipe(
        Effect.provideService(CredentialStore.ConnectionCredentialStore, reader),
        Effect.provide(http),
      );
      yield* writer.remove(officeKey);
      // The root token shares the first environment ID and origin. It is still never sent to /e/office.
      yield* approve(office, yield* stores());
      expect(calls).toEqual([
        { path: "/e/office/oauth/mcp/approval", authorization: "Bearer office" },
        { path: "/e/studio/oauth/mcp/approval", authorization: "Bearer studio" },
        { path: "/e/studio/oauth/mcp/decision", authorization: null },
        { path: "/e/office/oauth/mcp/approval", authorization: null },
      ]);
      yield* writer.remove(rootKey);
      yield* writer.remove(studioKey);
    }),
);

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
