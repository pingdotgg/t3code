import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AmbientConnections from "./AmbientConnections.ts";
import { descriptorOf } from "./PeerLinks.testkit.ts";

const here = EnvironmentId.make("environment-here");
const box = EnvironmentId.make("environment-box");
const other = EnvironmentId.make("environment-other");

const layerHere = AmbientConnections.layer.pipe(
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(here),
      getDescriptor: Effect.succeed(descriptorOf(here, "Here")),
    }),
  ),
);

it.effect("lends offered environments while the serve stream is open, then withdraws them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ambient = yield* AmbientConnections.AmbientConnections;
      const ready = yield* Deferred.make<void>();
      const serving = yield* ambient
        .serve([
          { environmentId: here, label: "Here", url: "http://127.0.0.1:1", token: "self" },
          { environmentId: box, label: "Box", url: "http://127.0.0.1:2/", token: "box-token" },
          { environmentId: box, label: "Box again", url: "http://127.0.0.1:3", token: "dup" },
          { environmentId: other, label: "Other", url: "ftp://elsewhere", token: "bad-url" },
          {
            environmentId: other,
            label: "Other",
            url: "https://other.example/base/",
            token: "other",
          },
        ])
        .pipe(
          Stream.tap(() => Deferred.succeed(ready, undefined)),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* Deferred.await(ready);

      expect(yield* ambient.list).toEqual([
        { environmentId: box, label: "Box", access: "read-only" },
        { environmentId: other, label: "Other", access: "read-only" },
      ]);
      expect(yield* ambient.resolve(box)).toEqual(
        Option.some({
          environmentId: box,
          label: "Box",
          url: "http://127.0.0.1:2",
          token: "box-token",
        }),
      );
      expect(yield* ambient.resolve(other)).toEqual(
        Option.some({
          environmentId: other,
          label: "Other",
          url: "https://other.example/base",
          token: "other",
        }),
      );
      expect(yield* ambient.resolve(here)).toEqual(Option.none());

      yield* Fiber.interrupt(serving);
      expect(yield* ambient.list).toEqual([]);
      expect(yield* ambient.resolve(box)).toEqual(Option.none());
    }),
  ).pipe(Effect.provide(layerHere)),
);

it.effect("keeps an offer from another app connection when one withdraws", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ambient = yield* AmbientConnections.AmbientConnections;
      const open = (token: string) =>
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const fiber = yield* ambient
            .serve([{ environmentId: box, label: "Box", url: "http://127.0.0.1:2", token }])
            .pipe(
              Stream.tap(() => Deferred.succeed(ready, undefined)),
              Stream.runDrain,
              Effect.forkScoped,
            );
          yield* Deferred.await(ready);
          return fiber;
        });
      const first = yield* open("first");
      const second = yield* open("second");

      expect(yield* ambient.resolve(box)).toEqual(
        Option.some({
          environmentId: box,
          label: "Box",
          url: "http://127.0.0.1:2",
          token: "second",
        }),
      );

      yield* Fiber.interrupt(second);
      expect(yield* ambient.resolve(box)).toEqual(
        Option.some({
          environmentId: box,
          label: "Box",
          url: "http://127.0.0.1:2",
          token: "first",
        }),
      );

      yield* Fiber.interrupt(first);
      expect(yield* ambient.list).toEqual([]);
    }),
  ).pipe(Effect.provide(layerHere)),
);
