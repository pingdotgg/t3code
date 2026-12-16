import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as YourMachines from "./yourMachines.ts";

const here: ExecutionEnvironmentDescriptor = descriptorOf("environment-wrangler", "Wrangler", {
  threadPinning: true,
  issues: true,
});
const mini: ExecutionEnvironmentDescriptor = {
  ...descriptorOf("environment-mini", "Mini", { issues: true }),
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.40",
  build: { kind: "zone", commit: "3ab58d2623".padEnd(40, "0"), builtAt: "2026-12-13T01:02:03Z" },
  alwaysOn: true,
};
const laptop = descriptorOf("environment-laptop", "Laptop");

/** A peer on a socket of its own, so two can run at once. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(descriptor, Layer.empty).pipe(Effect.provideContext(server)),
    ),
  );

it.effect(
  "lists every linked machine, one that is off as unreachable with when it was last seen",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const links = yield* layerLinkingEnvironment(here).pipe(
          Layer.build,
          Effect.map((context) => Context.get(context, PeerLinks.PeerLinks)),
        );
        const onMini = yield* serveApart(mini);
        const onLaptop = yield* serveApart(laptop);
        yield* linkTo(links, onMini);
        const laptopLink = yield* linkTo(links, onLaptop);

        // The laptop is asleep: its descriptor never answers.
        yield* Ref.set(onLaptop.asleep, true);
        const listing = yield* YourMachines.list(links, here).pipe(Effect.forkScoped);
        yield* Queue.take(onLaptop.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        const listed = yield* Fiber.join(listing);
        const now = yield* DateTime.now;

        const route = { url: onMini.url, kind: "loopback" } as const;
        expect(listed).toEqual({
          enabled: true,
          machines: [
            {
              environmentId: laptop.environmentId,
              label: "Laptop",
              health: "unreachable",
              routes: [{ url: onLaptop.url, kind: "loopback" }],
              route: null,
              platform: null,
              serverVersion: null,
              alwaysOn: null,
              missingCapabilities: null,
              lastSeenAt: laptopLink.lastReachedAt,
              lastError: null,
            },
            {
              environmentId: mini.environmentId,
              label: "Mini",
              health: "reachable",
              routes: [route],
              route,
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "0.0.40",
              build: mini.build,
              alwaysOn: true,
              missingCapabilities: ["threadPinning"],
              lastSeenAt: now,
              lastError: null,
            },
          ],
        });
        expect(laptopLink.lastReachedAt).not.toBeNull();
      }),
    ),
);

it.effect("lists nothing and asks no machine while a managed policy switches links off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* layerLinkingEnvironment(here).pipe(Layer.build);
      const onMini = yield* serveApart(mini);
      yield* linkTo(Context.get(context, PeerLinks.PeerLinks), onMini);
      // The same links and secrets, on a server whose policy switches links off.
      const locked = yield* Layer.build(
        layerLinkingEnvironment(
          here,
          Layer.succeed(
            ServerSecretStore.ServerSecretStore,
            Context.get(context, ServerSecretStore.ServerSecretStore),
          ),
          Layer.succeed(SqlClient.SqlClient, Context.get(context, SqlClient.SqlClient)),
          ServerSettings.layerTest(
            {},
            {
              organization: "Example Corp",
              lockedSettings: [],
              limits: { linkedEnvironments: false },
            },
          ),
        ),
      );
      const links = Context.get(locked, PeerLinks.PeerLinks);
      expect(links.disabled).toBeDefined();
      const probed = yield* Ref.get(onMini.probes);

      expect(yield* YourMachines.list(links, here)).toEqual({ enabled: false, machines: [] });
      expect(yield* Ref.get(onMini.probes)).toBe(probed);
    }),
  ),
);

it("puts tailnet routes first and keeps the rest in the link's order", () => {
  expect(
    YourMachines.routesOf([
      "https://mini.example.com",
      "http://192.168.1.9:7480",
      "http://[fd7a:115c:a1e0::1]:7480",
      "https://mini.tail1234.ts.net",
      "http://127.0.0.1:7480",
    ]),
  ).toEqual([
    { url: "http://[fd7a:115c:a1e0::1]:7480", kind: "tailnet" },
    { url: "https://mini.tail1234.ts.net", kind: "tailnet" },
    { url: "https://mini.example.com", kind: "public" },
    { url: "http://192.168.1.9:7480", kind: "lan" },
    { url: "http://127.0.0.1:7480", kind: "loopback" },
  ]);
});
