import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerLinkWake from "./PeerLinkWake.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
// A stopped machine's address answers as nothing this link knows.
const stopped = descriptorOf("environment-other", "Other");

const output = (code: number, stdout = "", stderr = ""): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr,
  code: code as ProcessRunner.ProcessRunOutput["code"],
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

/** A, holding the link to B, with `run` standing in for the shell its wake command runs in. */
const setup = (run: (script: string) => Effect.Effect<ProcessRunner.ProcessRunOutput>) =>
  Effect.gen(function* () {
    const b = yield* servePeer(box, Layer.empty);
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const ran = yield* Ref.make<ReadonlyArray<string>>([]);
    const waking = yield* PeerLinkWake.layer.pipe(
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Ref.update(ran, (scripts) => [...scripts, input.args.at(-1) ?? ""]).pipe(
              Effect.andThen(run(input.args.at(-1) ?? "")),
            ),
        }),
      ),
      Layer.build,
    );
    const links = Context.get(linking, PeerLinks.PeerLinks);
    yield* linkTo(links, b);
    return {
      b,
      sql: Context.get(linking, SqlClient.SqlClient),
      links,
      ran,
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      wake: Context.get(waking, PeerLinkWake.PeerLinkWake).wake(box.environmentId),
    };
  });

it.effect("runs nothing for a linked environment that answers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* setup(() => Effect.succeed(output(0)));
      yield* a.links.setWakeCommand(box.environmentId, "fleetctl resume box");
      expect(yield* a.wake).toEqual({ type: "answering" });
      expect(yield* Ref.get(a.ran)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("says a stopped linked environment has no wake command", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* setup(() => Effect.succeed(output(0)));
      yield* Ref.set(a.b.descriptor, stopped);
      expect(yield* a.wake).toEqual({ type: "no_wake_command" });
      expect(yield* Ref.get(a.ran)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs the link's wake command once for readers who open together", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let b: { readonly descriptor: Ref.Ref<typeof box> } | undefined;
      const a = yield* setup(() =>
        // The command returns once the machine is up, as a resume does.
        Effect.suspend(() => Ref.set(b!.descriptor, box)).pipe(Effect.as(output(0))),
      );
      b = a.b;
      yield* a.links.setWakeCommand(box.environmentId, "fleetctl resume box");
      yield* Ref.set(a.b.descriptor, stopped);

      const results = yield* Effect.all([a.wake, a.wake], { concurrency: "unbounded" });
      expect(results.map((result) => result.type)).toEqual(["woken", "woken"]);
      expect(yield* Ref.get(a.ran)).toEqual(["fleetctl resume box"]);
      // A wake adds no address: only those the link was made at are asked afterwards.
      expect((yield* a.links.list).map((link) => link.urls)).toEqual([[a.b.url]]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// regression: #47265 a resumed machine comes back at a new address
it.effect("finds a woken machine at the new address its wake command printed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // The same machine after a resume: its identity kept, on another socket.
      const resumed = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
        Effect.flatMap((server) =>
          servePeer(stopped, Layer.empty).pipe(Effect.provideContext(server)),
        ),
      );
      const a = yield* setup(() =>
        Ref.set(resumed.descriptor, box).pipe(
          Effect.as(output(0, `resumed box\naddress: ${resumed.url}\n`)),
        ),
      );
      yield* a.links.setWakeCommand(box.environmentId, "fleetctl resume box");
      // Nothing answers as the box at the address it was linked at, before or after the wake.
      yield* Ref.set(a.b.descriptor, stopped);

      expect(yield* a.wake).toEqual({ type: "woken" });
      expect((yield* a.links.list).map((link) => link.urls)).toEqual([[a.b.url, resumed.url]]);
      // The next read goes to the new address, with the link's own token.
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(resumed.url);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a reported address only when it answers as the linked machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const other = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
        Effect.flatMap((server) =>
          servePeer(stopped, Layer.empty).pipe(Effect.provideContext(server)),
        ),
      );
      const a = yield* setup(() => Effect.succeed(output(0)));
      // Another environment's address, and words that are no address at all.
      expect(
        yield* a.links.addRoutes(box.environmentId, [other.url, "ftp://box", "not an address"]),
      ).toEqual([]);
      expect((yield* a.links.list).map((link) => link.urls)).toEqual([[a.b.url]]);

      // A link paired over https never gains a plain http address, even one that answers as it.
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${'["https://box.invalid"]'}`;
      yield* Ref.set(other.descriptor, box);
      expect(yield* a.links.addRoutes(box.environmentId, [other.url])).toEqual([]);
      expect((yield* a.links.get(box.environmentId)).pipe(Option.map((link) => link.urls))).toEqual(
        Option.some(["https://box.invalid"]),
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports a failed wake command with its last line", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* setup(() =>
        Effect.succeed(output(3, "resuming box\n", "daily start limit reached\n\n")),
      );
      yield* a.links.setWakeCommand(box.environmentId, "fleetctl resume box");
      yield* Ref.set(a.b.descriptor, stopped);
      expect(yield* a.wake).toEqual({
        type: "failed",
        message: "The wake command for Box failed (exit 3): daily start limit reached",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("readers who open together share one failed wake, and asking again runs it again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* setup(() => Effect.succeed(output(1, "", "daily start limit reached\n")));
      yield* a.links.setWakeCommand(box.environmentId, "fleetctl resume box");
      yield* Ref.set(a.b.descriptor, stopped);

      const results = yield* Effect.all([a.wake, a.wake], { concurrency: "unbounded" });
      expect(results.map((result) => result.type)).toEqual(["failed", "failed"]);
      expect((yield* Ref.get(a.ran)).length).toBe(1);
      yield* a.wake;
      expect((yield* Ref.get(a.ran)).length).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a reader who leaves mid-wake neither stops it nor ends it for the others", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let b: { readonly descriptor: Ref.Ref<typeof box> } | undefined;
      const a = yield* setup(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.andThen(Effect.suspend(() => Ref.set(b!.descriptor, box))),
          Effect.as(output(0)),
        ),
      );
      b = a.b;
      yield* a.links.setWakeCommand(box.environmentId, "fleetctl resume box");
      yield* Ref.set(a.b.descriptor, stopped);

      const first = yield* a.wake.pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const second = yield* a.wake.pipe(Effect.forkScoped);
      yield* Fiber.interrupt(first);
      yield* Deferred.succeed(finish, undefined);
      expect(yield* Fiber.join(second)).toEqual({ type: "woken" });
      expect((yield* Ref.get(a.ran)).length).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses an environment this one holds no link to", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* setup(() => Effect.succeed(output(0)));
      yield* a.links.unlink(box.environmentId);
      expect((yield* a.wake.pipe(Effect.flip)).reason).toBe("unknown_link");
      expect(yield* Ref.get(a.ran)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("wakes nothing while Linked environments is off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* setup(() => Effect.succeed(output(0)));
      yield* a.links.setWakeCommand(box.environmentId, "fleetctl resume box");
      yield* Ref.set(a.b.descriptor, stopped);
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect((yield* a.wake.pipe(Effect.flip)).reason).toBe("disabled");
      expect(yield* Ref.get(a.ran)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
