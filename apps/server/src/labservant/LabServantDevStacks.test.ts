import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type LabServantDevStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { layerRuntime, makeCheckouts } from "./LabServant.testkit.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantDevStacks from "./LabServantDevStacks.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantObservations from "./LabServantObservations.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { databaseName } from "./lib/names.ts";

const ID = "id-ghent";
const NAME = "labservant.ghent";

type Services =
  | LabServantDevStacks.LabServantDevStacks
  | LabServantObservations.LabServantObservations
  | LabServantStore.LabServantStore;

/** A ready environment `labservant.ghent` and dev stacks over the scripted commands. */
const withStacks = <A, E>(
  fake: LabServantExec.FakeExec,
  use: (context: {
    readonly stacks: LabServantDevStacks.LabServantDevStacks["Service"];
    readonly observations: LabServantObservations.LabServantObservations["Service"];
    readonly checkout: string;
    readonly sourcePath: string;
  }) => Effect.Effect<A, E, Services | FileSystem.FileSystem | Path.Path | Scope.Scope>,
  options: { readonly status?: LabServantStore.StoredEnvironmentStatus } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkouts = yield* makeCheckouts();
    const checkout = path.join(checkouts.root, NAME);
    yield* fileSystem.makeDirectory(checkout);
    yield* fileSystem.writeFileString(
      path.join(checkout, ".ls-manager.json"),
      JSON.stringify({ id: ID }),
    );
    const database = databaseName(NAME, ID);
    const env: LabServantStore.StoredEnvironment = {
      id: ID,
      name: NAME,
      path: checkout,
      client: "ACME",
      database,
      testDatabase: `${database}_test`,
      ownedDatabases: [database, `${database}_test`],
      status: options.status ?? "ready",
      createdAt: "2026-11-01T00:00:00.000Z",
      linked: false,
      sourceDatabase: "labservant_acme",
    };
    yield* fileSystem.makeDirectory(path.join(checkouts.stateDir, "labservant"));
    yield* fileSystem.writeFileString(
      path.join(checkouts.stateDir, "labservant", "state.json"),
      JSON.stringify({ version: 4, environments: [env], jobs: [] }),
    );
    return yield* Effect.gen(function* () {
      yield* (yield* LabServantCore.LabServantCore).activate({
        enabled: true,
        sourcePath: checkouts.sourcePath,
        root: checkouts.root,
        prefs: DEFAULT_SERVER_SETTINGS.labservant,
      });
      yield* (yield* LabServantStore.LabServantStore).acquire;
      return yield* use({
        stacks: yield* LabServantDevStacks.LabServantDevStacks,
        observations: yield* LabServantObservations.LabServantObservations,
        checkout,
        sourcePath: checkouts.sourcePath,
      });
    }).pipe(
      Effect.provide(
        LabServantDevStacks.layer.pipe(
          Layer.provideMerge(layerRuntime({ home: checkouts.home, exec: fake.layer })),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/** Waits until the stack's observed status is `status`. */
const statusReached = (
  observations: LabServantObservations.LabServantObservations["Service"],
  changes: Stream.Stream<ReadonlyArray<string>>,
  status: LabServantDevStatus,
) =>
  Stream.concat(Stream.make([ID]), changes).pipe(
    Stream.mapEffect(() => observations.get(ID)),
    Stream.filter((observation) => observation.dev?.status === status),
    Stream.runHead,
  );

const devCall = (fake: LabServantExec.FakeExec) =>
  fake.calls.find((call) => call.argv.includes("dev") && call.argv.includes("artisan"));

/** `artisan dev` that prints a little and runs until it is stopped. */
const longRunning: LabServantExec.FakeSession = ({ stdout, stderr }) =>
  stdout("VITE ready\n").pipe(
    Effect.andThen(stderr("reverb listening\n")),
    Effect.andThen(Effect.never),
  );

const replayOf = (stacks: LabServantDevStacks.LabServantDevStacks["Service"]) =>
  stacks.output(ID).pipe(
    Stream.runHead,
    Effect.map((event) => (event._tag === "Some" ? event.value : undefined)),
  );

describe("LabServantDevStacks", () => {
  it.effect("starts artisan dev on a free Reverb port and stop ends its process group", () => {
    const fake = LabServantExec.makeFake({
      run: { "artisan config:clear": () => Effect.succeed(""), ps: () => Effect.succeed("") },
      spawn: { "artisan dev": longRunning },
    });
    return withStacks(fake, ({ stacks, observations, checkout }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // A cached configuration would pin Reverb's port; it is cleared first.
        yield* fileSystem.makeDirectory(path.join(checkout, "bootstrap/cache"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(path.join(checkout, "bootstrap/cache/config.php"), "");
        const changes = yield* observations.subscribeChanges;

        yield* stacks.start(ID);
        const call = devCall(fake);
        assert(call !== undefined);
        expect(call.argv).toEqual([
          "php",
          "-d",
          "memory_limit=2048M",
          "artisan",
          "dev",
          "--no-interaction",
          "--inline",
        ]);
        expect(call.cwd).toBe(checkout);
        expect(call.env).toMatchObject({ APP_ENV: "local", REVERB_SERVER_HOST: "127.0.0.1" });
        expect(Number(call.env.REVERB_SERVER_PORT)).toBeGreaterThan(0);
        const labels = fake.calls.map((entry) => LabServantExec.commandLabel(entry.argv));
        expect(labels.indexOf("artisan config:clear")).toBeLessThan(labels.indexOf("artisan dev"));
        expect(yield* stacks.running(ID)).toBe(true);
        expect((yield* observations.get(ID)).dev?.status).toBe("starting");

        yield* TestClock.adjust("1500 millis");
        yield* statusReached(observations, changes, "running");
        // A second start while it runs is a no-op.
        yield* stacks.start(ID);
        expect(fake.calls.filter((entry) => entry === devCall(fake))).toHaveLength(1);

        yield* stacks.stop(ID);
        expect(fake.stopped).toEqual([4000]);
        expect(yield* stacks.running(ID)).toBe(false);
        expect((yield* observations.get(ID)).dev?.status).toBe("stopped");
        const replay = yield* replayOf(stacks);
        expect(replay?.text).toContain("$ php artisan dev");
        expect(replay?.text).toContain("VITE ready");
        expect(replay?.text).toContain("reverb listening");
      }),
    );
  });

  it.effect(
    "close ends every stack and refuses starts until open, as turning LabServant off does",
    () => {
      const fake = LabServantExec.makeFake({
        run: { ps: () => Effect.succeed("") },
        spawn: { "artisan dev": longRunning },
      });
      return withStacks(fake, ({ stacks, observations }) =>
        Effect.gen(function* () {
          const changes = yield* observations.subscribeChanges;
          yield* stacks.start(ID);
          yield* TestClock.adjust("1500 millis");
          yield* statusReached(observations, changes, "running");
          yield* stacks.close;
          expect(fake.stopped).toEqual([4000]);
          expect(yield* stacks.running(ID)).toBe(false);
          expect((yield* observations.get(ID)).dev?.status).toBe("stopped");
          // A start a finishing job scheduled meanwhile is refused, and nothing is spawned.
          const refused = yield* stacks.start(ID).pipe(Effect.flip);
          expect(refused._tag === "LabServantRefusal" && refused.reason).toBe("disabled");
          expect(yield* stacks.running(ID)).toBe(false);
          yield* stacks.open;
          yield* stacks.start(ID);
          expect(yield* stacks.running(ID)).toBe(true);
        }),
      );
    },
  );

  it.effect("a stack that exits on its own is failed and keeps its output", () => {
    const fake = LabServantExec.makeFake({
      run: { ps: () => Effect.succeed("") },
      spawn: {
        "artisan dev": ({ stderr }) => stderr("port in use\n").pipe(Effect.as(1)),
      },
    });
    return withStacks(fake, ({ stacks, observations }) =>
      Effect.gen(function* () {
        const changes = yield* observations.subscribeChanges;
        yield* stacks.start(ID);
        yield* statusReached(observations, changes, "failed");
        expect(yield* stacks.running(ID)).toBe(false);
        expect(fake.stopped).toEqual([]);
        const replay = yield* replayOf(stacks);
        expect(replay?.text).toContain("port in use");
        expect(replay?.text).toContain("artisan dev exited (1)");
      }),
    );
  });

  it.effect("keeps the last 60 KB of output and sends appends of at most 16 KB", () => {
    const chunk = "x".repeat(10_000);
    const fake = LabServantExec.makeFake({
      run: { ps: () => Effect.succeed("") },
      spawn: {
        "artisan dev": ({ stdout }) =>
          Effect.forEach(Array.from({ length: 7 }), () => stdout(chunk), { discard: true }).pipe(
            Effect.andThen(stdout("END")),
            Effect.as(0),
          ),
      },
    });
    return withStacks(fake, ({ stacks, observations }) =>
      Effect.gen(function* () {
        const changes = yield* observations.subscribeChanges;
        const live = yield* stacks.output(ID).pipe(
          Stream.takeUntil((event) => event.text.includes("END")),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* stacks.start(ID);
        yield* statusReached(observations, changes, "stopped");
        yield* TestClock.adjust("100 millis");
        const events = yield* Fiber.join(live);
        expect(events[0]).toEqual({ _tag: "replay", text: "" });
        const appends = events.slice(1);
        expect(appends.every((event) => event._tag === "append")).toBe(true);
        expect(Math.max(...appends.map((event) => event.text.length))).toBeLessThanOrEqual(
          16 * 1024,
        );
        expect(appends.map((event) => event.text).join("")).toContain(`${chunk}END`);

        const replay = yield* replayOf(stacks);
        expect(replay?.text.length).toBe(60_000);
        expect(replay?.text.endsWith("END")).toBe(true);
      }),
    );
  });

  it.effect(
    "lists processes started in a terminal, refuses to start beside them and stops only those",
    () => {
      let checkoutPath = "";
      let source = "";
      const fake = LabServantExec.makeFake({
        run: {
          ps: () =>
            Effect.succeed(
              [
                "  101     1 php artisan serve",
                "  102     1 /usr/bin/node /work/node_modules/.bin/vite",
                "  103     1 vim notes.txt",
                "  104     1 php artisan horizon",
                "  105     1 npm run dev",
                "  106     1 /Applications/PhpStorm.app/Contents/MacOS/php artisan",
              ].join("\n"),
            ),
          lsof: () =>
            Effect.succeed(
              `p101\nfcwd\nn${checkoutPath}\np102\nn${checkoutPath}/resources\np104\nn/tmp/elsewhere\np105\nn${source}\n`,
            ),
          kill: () => Effect.succeed(""),
        },
        spawn: { "artisan dev": longRunning },
      });
      return withStacks(fake, ({ stacks, checkout, sourcePath }) =>
        Effect.gen(function* () {
          checkoutPath = checkout;
          source = sourcePath;
          const found = yield* stacks.external;
          expect(found[ID]?.map((process) => process.pid)).toEqual([101, 102]);
          expect(found.source?.map((process) => process.pid)).toEqual([105]);

          const refused = yield* Effect.flip(stacks.start(ID));
          assert(refused._tag === "LabServantRefusal");
          expect(refused.reason).toBe("dev-running-elsewhere");
          expect(devCall(fake)).toBeUndefined();

          const elsewhere = yield* Effect.flip(stacks.stopExternal(ID, 104));
          assert(elsewhere._tag === "LabServantRefusal");
          expect(elsewhere.reason).toBe("not-found");
          yield* stacks.stopExternal(ID, 101);
          expect(
            fake.calls.filter((call) => call.argv[0] === "kill").map((call) => call.argv),
          ).toEqual([["kill", "-TERM", "101"]]);
        }),
      );
    },
  );

  it.effect("stops every outside process in a checkout and waits until they are gone", () => {
    let checkoutPath = "";
    const killed = new Set<string>();
    const fake = LabServantExec.makeFake({
      run: {
        ps: () =>
          Effect.succeed(
            [
              "  101     1 npm run dev",
              "  102     1 php artisan pail",
              "  104     1 php artisan serve",
            ]
              .filter((line) => !killed.has(line.trim().split(/\s+/)[0] ?? ""))
              .join("\n"),
          ),
        lsof: () =>
          Effect.succeed(
            `p101\nn${checkoutPath}\np102\nn${checkoutPath}/app\np104\nn/tmp/elsewhere\n`,
          ),
        kill: ({ argv }) =>
          Effect.sync(() => {
            for (const pid of argv.slice(2)) killed.add(pid);
            return "";
          }),
      },
    });
    return withStacks(fake, ({ stacks, checkout }) =>
      Effect.gen(function* () {
        checkoutPath = checkout;
        const stopped = yield* stacks.stopExternalIn(checkout);
        expect(stopped.map((process) => process.pid)).toEqual([101, 102]);
        expect(
          fake.calls.filter((call) => call.argv[0] === "kill").map((call) => call.argv),
        ).toEqual([["kill", "-TERM", "101", "102"]]);
        expect(yield* stacks.stopExternalIn(checkout)).toEqual([]);
      }),
    );
  });

  it.effect("children of a stack LabServant runs are not reported as external", () => {
    let checkoutPath = "";
    const fake: LabServantExec.FakeExec = LabServantExec.makeFake({
      run: {
        // Once the stack runs, its Vite child (parent pid 4000) works in the checkout.
        ps: () =>
          Effect.succeed(
            devCall(fake) === undefined
              ? ""
              : "  4001  4000 node /work/node_modules/.bin/vite\n  4002     1 npm run dev\n",
          ),
        lsof: () => Effect.succeed(`p4001\nn${checkoutPath}\np4002\nn${checkoutPath}\n`),
      },
      spawn: { "artisan dev": longRunning },
    });
    return withStacks(fake, ({ stacks, checkout }) =>
      Effect.gen(function* () {
        checkoutPath = checkout;
        yield* stacks.start(ID);
        const found = yield* stacks.external;
        expect(found[ID]?.map((process) => process.pid)).toEqual([4002]);
      }),
    );
  });

  it.effect("refuses an environment that isn't ready", () =>
    withStacks(
      LabServantExec.makeFake({ spawn: { "artisan dev": longRunning } }),
      ({ stacks }) =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(stacks.start(ID));
          assert(refused._tag === "LabServantRefusal");
          expect(refused.reason).toBe("not-ready");
        }),
      { status: "creating" },
    ),
  );

  it.effect("closing the service stops every running stack", () => {
    const fake = LabServantExec.makeFake({
      run: { ps: () => Effect.succeed("") },
      spawn: { "artisan dev": longRunning },
    });
    return withStacks(fake, ({ stacks, observations }) =>
      Effect.gen(function* () {
        const changes = yield* observations.subscribeChanges;
        yield* stacks.start(ID);
        yield* TestClock.adjust("1500 millis");
        yield* statusReached(observations, changes, "running");
        expect(fake.stopped).toEqual([]);
      }),
    ).pipe(Effect.andThen(Effect.sync(() => expect(fake.stopped).toEqual([4000]))));
  });
});
