import { expect, it } from "@effect/vitest";
import { Y3_CONNECT_PATHS } from "@t3tools/contracts/y3Connect";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";

import { parseRoutes } from "./config.ts";
import * as HostBindings from "./HostBindings.ts";
import { routes } from "./http.ts";

it("requires an enrollment code to bind and accepts host tokens only in the authorization header", async () => {
  const app = HttpRouter.toWebHandler(
    routes([]).pipe(
      Layer.provide(HostBindings.layer),
      Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    ),
    { disableLogger: true },
  );
  await using _cleanup = { [Symbol.asyncDispose]: app.dispose };
  const hostToken = "a".repeat(64);
  const request = (path: string, input?: RequestInit) =>
    app.handler(new Request(new URL(path, "https://connect.example.test"), input));

  const invalid = await request(Y3_CONNECT_PATHS.bind, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      environmentId: "host",
      bindingCode: "b".repeat(32),
      hostToken,
    }),
  });
  expect(invalid.status).toBe(401);
  expect(await invalid.text()).toBe("");
  expect((await request(`${Y3_CONNECT_PATHS.host}?token=${hostToken}`)).status).toBe(401);

  const oversized = await request(Y3_CONNECT_PATHS.bind, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      environmentId: "a".repeat(8192),
      bindingCode: "b".repeat(32),
      hostToken,
    }),
  });
  expect(oversized.status).toBe(400);
});

it.live(
  "enrolls only the configured environment for a scoped code and returns the same route on retry",
  () =>
    Effect.gen(function* () {
      const publicRoutes = yield* parseRoutes(
        JSON.stringify({
          "https://connect.example.test/e/a": "host-a",
          "https://connect.example.test/e/b": "host-b",
        }),
      );
      const route = publicRoutes.get("https://connect.example.test/e/a")!;
      const bindings = yield* HostBindings.HostBindings;
      const code = yield* bindings.issueCode(route);
      const legacy = yield* bindings.issueCode();
      yield* Effect.promise(async () => {
        const app = HttpRouter.toWebHandler(
          routes(publicRoutes.values()).pipe(
            Layer.provide(Layer.succeed(HostBindings.HostBindings, bindings)),
          ),
          { disableLogger: true },
        );
        await using _cleanup = { [Symbol.asyncDispose]: app.dispose };
        const hostToken = "a".repeat(64);
        const expected = {
          environmentId: "host-a",
          routeId: "a",
          publicBaseUrl: route.publicBaseUrl,
        };
        const bind = (environmentId: string, bindingCode: string) =>
          app.handler(
            new Request(`https://connect.example.test${Y3_CONNECT_PATHS.bind}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ environmentId, bindingCode, hostToken }),
            }),
          );
        expect((await bind("host-b", code)).status).toBe(401);
        expect((await bind("host-a", legacy)).status).toBe(401);
        const enrolled = await bind("host-a", code);
        expect(enrolled.status).toBe(200);
        expect(await enrolled.json()).toEqual(expected);
        expect(await (await bind("host-a", code)).json()).toEqual(expected);
        const self = await app.handler(
          new Request(`https://connect.example.test${Y3_CONNECT_PATHS.host}`, {
            headers: { authorization: `Bearer ${hostToken}` },
          }),
        );
        expect(await self.json()).toEqual(expected);
        const directory = await app.handler(
          new Request("https://connect.example.test/v1/y3-connect/hosts"),
        );
        expect(directory.status).toBe(404);
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        HostBindings.layer.pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      ),
    ),
);
