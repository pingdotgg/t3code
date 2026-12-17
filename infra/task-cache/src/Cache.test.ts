import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import * as Admission from "./Admission.ts";
import * as Cache from "./Cache.ts";
import * as Savings from "./Savings.ts";

vi.mock("../vendor/vite-plus-remote-cache-cloudflare/src/database.ts", () => ({
  getScope: async () => ({}),
  selectBlob: async () => ({ blob_object: "artifact", blob_size: 4 }),
  cleanup: async () => {},
}));

it.effect("keeps artifacts private and limits CI reader credentials to reads", () =>
  Effect.gen(function* () {
    const cache = yield* Cache.Cache;
    const context = { waitUntil: () => {} };
    const blob = "https://cache.example/projects/t3code/blob/12345678-1234-1234-1234-123456789abc";
    for (const url of [blob, "https://cache.example/projects/t3code/fetch"]) {
      const method = url === blob ? "GET" : "POST";
      expect((yield* cache.handle(new Request(url, { method }), context)).status).toBe(401);
      expect(
        (yield* cache.handle(
          new Request(url, {
            method,
            headers: { authorization: `Basic ${btoa("ci-reader:wrong")}` },
          }),
          context,
        )).status,
      ).toBe(403);
    }
    const headers = {
      authorization: `Basic ${btoa("ci-reader:fixture-token-012345678901234567890123456789")}`,
    };
    expect((yield* cache.handle(new Request(blob, { headers }), context)).status).toBe(200);
    expect(
      (yield* cache.handle(
        new Request("https://cache.example/projects/t3code/store", { method: "POST", headers }),
        context,
      )).status,
    ).toBe(403);
  }).pipe(
    Effect.provide(
      Cache.layer.pipe(
        Layer.provide([
          Layer.succeed(Cache.Bindings, {
            credentials: {
              get: async (key: string) =>
                key === "reader/ci-reader"
                  ? "210eb3d2c67a7207923e1999751300a87a2dd22839b258b80c3d805a6fe64984"
                  : null,
            },
            ARTIFACTS: { get: vi.fn(async () => ({ size: 4, body: new Blob(["data"]).stream() })) },
            readLimit: { limit: async () => ({ success: true }) },
            storeLimit: { limit: async () => ({ success: true }) },
          } as unknown as Cache.Bindings["Service"]),
          Admission.layer,
          Layer.succeed(Savings.Savings, {
            record: () => Effect.void,
            emitTotals: () => Effect.void,
            cleanup: Effect.void,
          }),
        ]),
      ),
    ),
  ),
);

it.effect("rejects anonymous and invalid Basic requests before admission", () =>
  Effect.gen(function* () {
    const cache = yield* Cache.Cache;
    for (const operation of ["store", "telemetry", "fetch"]) {
      for (const authorization of [undefined, `Basic ${btoa("attacker:invalid")}`]) {
        const response = yield* cache.handle(
          new Request(`https://cache.example/projects/t3code/${operation}`, {
            method: "POST",
            headers: authorization ? { authorization } : {},
          }),
          { waitUntil: () => {} },
        );
        expect(response.status).toBe(authorization ? 403 : 401);
      }
    }
  }).pipe(
    Effect.provide(
      Cache.layer.pipe(
        Layer.provide([
          Layer.succeed(Cache.Bindings, {
            credentials: { get: async () => null },
          } as unknown as Cache.Bindings["Service"]),
          Layer.succeed(Admission.Admission, {
            withPermit: () => Effect.die("Unauthenticated request reached admission"),
          }),
          Layer.succeed(Savings.Savings, {
            record: () => Effect.void,
            emitTotals: () => Effect.void,
            cleanup: Effect.void,
          }),
        ]),
      ),
    ),
  ),
);
