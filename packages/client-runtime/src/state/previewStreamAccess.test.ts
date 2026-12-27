import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "@effect/vitest";

import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { createPreviewStreamAccessAtoms } from "./previewStreamAccess.ts";

const environmentId = EnvironmentId.make("env-stream-access");

function connection(
  httpBaseUrl: string,
  httpAuthorization: PreparedConnection["httpAuthorization"] = null,
): Option.Option<PreparedConnection> {
  return Option.some({
    environmentId,
    label: "Mac",
    httpBaseUrl,
    socketUrl: `${httpBaseUrl.replace(/^http/, "ws")}/ws`,
    httpAuthorization,
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Mac",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
    }),
  });
}

it.effect("keeps a browser stream's access, and so its control, when the app reconnects", () =>
  Effect.gen(function* () {
    const prepared = Atom.make(connection("http://mac.local:3773"));
    const { accessAtom, onReconnect } = createPreviewStreamAccessAtoms({
      runtime: Atom.runtime(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("cookie access makes no request")),
        ),
      ),
      preparedConnectionAtom: () => prepared,
    });
    const registry = AtomRegistry.make();
    const atom = accessAtom(environmentId);
    using _access = { [Symbol.dispose]: registry.mount(atom) };
    const settled = AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
    const current = () => Option.getOrNull(AsyncResult.value(registry.get(atom)));

    const opened = yield* settled;
    registry.set(prepared, Option.none());
    expect(current()).toBe(opened);
    registry.set(prepared, connection("http://mac.local:3773"));
    expect(yield* settled).toBe(opened);

    // A refused stream asks again, and waits for a connection that is still down.
    registry.set(prepared, Option.none());
    registry.refresh(atom);
    registry.set(prepared, connection("http://mac.local:3773"));
    const refreshed = yield* settled;
    expect(refreshed).not.toBe(opened);

    // A stream hears each new connection, not the drop before it, until it ends.
    let connections = 0;
    const stop = onReconnect(registry, environmentId, () => connections++);
    const reconnect = () => {
      registry.set(prepared, Option.none());
      registry.set(prepared, connection("http://mac.local:3773"));
    };
    reconnect();
    expect(connections).toBe(1);
    stop();
    reconnect();
    expect(connections).toBe(1);
    expect(yield* settled).toBe(refreshed);

    registry.set(prepared, connection("http://100.64.0.1:3773"));
    expect((yield* settled).httpBase).toContain("100.64.0.1");
  }),
);

it.effect("keeps one viewer's access while transfers and other viewers get new tickets", () =>
  Effect.gen(function* () {
    let tickets = 0;
    const prepared = Atom.make(
      connection("http://mac.local:3773", { _tag: "Bearer", token: "token" }),
    );
    const { viewerAccessAtom, renewViewerAccess, readFreshAccess } = createPreviewStreamAccessAtoms(
      {
        runtime: Atom.runtime(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() =>
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ticket: `t${++tickets}`, expiresAt: "2026-01-01T00:00:00.000Z" }),
                ),
              ),
            ),
          ),
        ),
        preparedConnectionAtom: () => prepared,
      },
    );
    const registry = AtomRegistry.make();
    const viewer = (id: string) => {
      const atom = viewerAccessAtom(environmentId)(id);
      return {
        [Symbol.dispose]: registry.mount(atom),
        settled: AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }),
      };
    };
    using controlling = viewer("controlling");
    const held = yield* controlling.settled;
    registry.set(prepared, Option.none());
    registry.set(prepared, connection("http://mac.local:3773", { _tag: "Bearer", token: "token" }));

    const fresh = () => Effect.promise(() => readFreshAccess(registry, environmentId));
    const first = yield* fresh();
    const second = yield* fresh();

    // A second stream opens after the shared ticket expired, so the server refuses it.
    using opened = viewer("opened");
    expect(yield* opened.settled).toBe(held);
    renewViewerAccess(registry, environmentId, "opened");
    const renewed = yield* opened.settled;
    const used = [held, first, second, renewed].map((access) => access.query["wsTicket"]);
    expect(new Set(used).size).toBe(4);
    expect(yield* controlling.settled).toBe(held);

    // Once refused itself, the first takes the access the second already has.
    renewViewerAccess(registry, environmentId, "controlling");
    expect(yield* controlling.settled).toBe(renewed);
  }),
);
