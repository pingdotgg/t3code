import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { forceGatewayWeb, parseRoutes, selectBindingRoute } from "./config.ts";

it.effect.each([
  [undefined, false],
  ["0", false],
  ["1", true],
] as const)("reads Y3_CONNECT_FORCE_GATEWAY_WEB=%s", ([value, expected]) =>
  Effect.gen(function* () {
    const force = yield* forceGatewayWeb.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({
          env: value === undefined ? {} : { Y3_CONNECT_FORCE_GATEWAY_WEB: value },
        }),
      ),
    );
    expect(force).toBe(expected);
  }),
);

it.effect(
  "canonicalizes roots and scoped routes and requires an explicit selection for multiple hosts",
  () =>
    Effect.gen(function* () {
      const routes = yield* parseRoutes(
        JSON.stringify({
          "https://GATEWAY.example.com/": "root",
          "https://gateway.example.com/e/work/": "work",
          "https://gateway.example.com/e/home": "home",
        }),
      );
      expect([...routes.keys()]).toEqual([
        "https://gateway.example.com",
        "https://gateway.example.com/e/work",
        "https://gateway.example.com/e/home",
      ]);
      expect(
        yield* selectBindingRoute(routes, "https://gateway.example.com/e/work/"),
      ).toMatchObject({
        environmentId: "work",
        routeId: "work",
        publicBaseUrl: "https://gateway.example.com/e/work",
      });
      expect((yield* Effect.flip(selectBindingRoute(routes, undefined))).message).toContain(
        "--route",
      );
      expect(
        (yield* Effect.flip(selectBindingRoute(routes, "https://gateway.example.com/e/missing")))
          .message,
      ).toContain("configured");
      const root = yield* parseRoutes('{"https://gateway.example.com":"root"}');
      expect(yield* selectBindingRoute(root, undefined)).toMatchObject({ environmentId: "root" });
    }),
);

it.effect.each([
  [
    '{"https://gateway.example.com":"root","https://gateway.example.com":"other"}',
    "Duplicate public base URL",
  ],
  [
    '{"https://gateway.example.com":"root","https://gateway.example.com:8443/":"other"}',
    "Duplicate route",
  ],
  [
    '{"https://gateway.example.com/e/work":"work","https://GATEWAY.example.com/e/work/":"other"}',
    "Duplicate route",
  ],
  [
    '{"https://gateway.example.com/e/work":"same","https://gateway.example.com/e/home":"same"}',
    "Duplicate environment ID",
  ],
  ['{"https://gateway.example.com/e/UPPER":"other"}', "Invalid HTTPS base URL"],
  ['{"https://gateway.example.com/e/x/../y":"other"}', "Invalid HTTPS base URL"],
  ['{"http://localhost:3000":"other"}', "Invalid HTTPS base URL"],
] as const)("rejects invalid route configuration %s", ([raw, message]) =>
  Effect.gen(function* () {
    expect((yield* Effect.flip(parseRoutes(raw))).message).toContain(message);
  }),
);
