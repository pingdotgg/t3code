import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "@effect/vitest";

import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { createPreviewStreamAccessAtoms } from "./previewStreamAccess.ts";

const environmentId = EnvironmentId.make("env-stream-access");

function connection(httpBaseUrl: string): Option.Option<PreparedConnection> {
  return Option.some({
    environmentId,
    label: "Mac",
    httpBaseUrl,
    socketUrl: `${httpBaseUrl.replace(/^http/, "ws")}/ws`,
    httpAuthorization: null,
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
