import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as LabServantExec from "./LabServantExec.ts";

const withExec = <A, E>(
  layer: LabServantExec.FakeExec["layer"] | typeof LabServantExec.layer,
  use: (exec: LabServantExec.LabServantExec["Service"]) => Effect.Effect<A, E, Scope.Scope>,
) =>
  LabServantExec.LabServantExec.pipe(
    Effect.flatMap(use),
    Effect.scoped,
    Effect.provide(Layer.provide(layer, NodeServices.layer)),
  );

describe("LabServantExec conventions", () => {
  it("adds PHP's memory limit, keeps migrations from rewriting IDE helpers and labels without arguments", () => {
    expect(LabServantExec.prepareCommand(["php", "artisan", "migrate", "--force"])).toEqual({
      argv: ["php", "-d", "memory_limit=2048M", "artisan", "migrate", "--force"],
      env: { IDE_HELPER_POST_MIGRATE: "false" },
    });
    expect(
      LabServantExec.commandLabel(["php", "-d", "x", "artisan", "--env=testing", "migrate"]),
    ).toBe("artisan migrate");
    expect(LabServantExec.commandLabel(["/usr/bin/git", "status"])).toBe("git");
    expect(LabServantExec.toolPath("/usr/bin:/bin", "/home/me").split(":").slice(0, 2)).toEqual([
      "/home/me/Library/Application Support/Herd/bin",
      "/opt/homebrew/bin",
    ]);
  });
});

describe("LabServantExec fake", () => {
  it.effect("plays a scripted interactive MySQL session over spawn", () => {
    const fake = LabServantExec.makeFake({
      spawn: {
        mysql: ({ input, stdout }) =>
          input.pipe(
            Stream.splitLines,
            Stream.runForEach((line) =>
              line === "SELECT 1;" ? stdout("1\n") : stdout(`ERROR ${line}\n`),
            ),
            Effect.as(0),
          ),
      },
    });
    return withExec(fake.layer, (exec) =>
      Effect.gen(function* () {
        const session = yield* exec.spawn(["mysql", "--batch"], { cwd: "/" });
        yield* session.write("SELECT 1;\n");
        yield* session.write("SELECT 2;\n");
        yield* session.endInput;
        const output = yield* session.stdout.pipe(Stream.mkString);
        expect(output).toBe("1\nERROR SELECT 2;\n");
        expect(yield* session.wait).toBe(0);
        expect(fake.calls.map((call) => call.argv)).toEqual([["mysql", "--batch"]]);
      }),
    );
  });

  it.effect("starts a dev process and stops it when its scope closes or it is killed", () => {
    const fake = LabServantExec.makeFake({
      spawn: {
        "artisan dev": ({ stdout }) => stdout("VITE ready\n").pipe(Effect.andThen(Effect.never)),
      },
    });
    return Effect.gen(function* () {
      const first = yield* withExec(fake.layer, (exec) =>
        Effect.gen(function* () {
          const dev = yield* exec.spawn(["php", "artisan", "dev"], { cwd: "/checkout" });
          expect(yield* dev.stdout.pipe(Stream.take(1), Stream.mkString)).toBe("VITE ready\n");
          return dev.pid;
        }),
      );
      expect(fake.stopped).toEqual([first]);
      const second = yield* withExec(fake.layer, (exec) =>
        Effect.gen(function* () {
          const dev = yield* exec.spawn(["php", "artisan", "dev"], { cwd: "/checkout" });
          yield* dev.kill();
          expect(yield* dev.wait).toBe(143);
          return dev.pid;
        }),
      );
      expect(fake.stopped).toEqual([first, second]);
      expect(fake.calls[0]?.argv).toEqual(["php", "-d", "memory_limit=2048M", "artisan", "dev"]);
    });
  });

  it.effect("fails unscripted commands and redacts what a failure shows", () => {
    const fake = LabServantExec.makeFake({
      run: {
        composer: (_call, output) =>
          output("token hunter22-secret\n").pipe(Effect.as({ exitCode: 2 })),
      },
    });
    return withExec(fake.layer, (exec) =>
      Effect.gen(function* () {
        exec.redactor.add(["hunter22-secret"]);
        const missing = yield* exec.run(["herd", "links"], { cwd: "/" }).pipe(Effect.flip);
        expect([missing.command, missing.exitCode]).toEqual(["herd", 127]);
        const failed = yield* exec.run(["composer", "stan"], { cwd: "/" }).pipe(Effect.flip);
        expect(failed.message).toBe("composer failed (2)");
        expect(failed.output).toBe("token [redacted]");
      }),
    );
  });
});

describe("LabServantExec with real processes", () => {
  it.live("returns stdout, streams both outputs and fails with the redacted combined output", () =>
    withExec(LabServantExec.layer, (exec) =>
      Effect.gen(function* () {
        exec.redactor.add(["hunter22-secret"]);
        const chunks: string[] = [];
        const stdout = yield* exec.run(["sh", "-c", "echo out; echo err >&2"], {
          cwd: "/",
          onOutput: (chunk) => Effect.sync(() => chunks.push(chunk)),
        });
        expect(stdout).toBe("out\n");
        expect(chunks.join("")).toContain("err");
        const failed = yield* exec
          .run(["sh", "-c", "echo password hunter22-secret >&2; exit 3"], { cwd: "/" })
          .pipe(Effect.flip);
        expect([failed.command, failed.exitCode, failed.output]).toEqual([
          "sh",
          3,
          "password [redacted]",
        ]);
        expect(yield* exec.run(["cat"], { cwd: "/", input: "piped" })).toBe("piped");
      }),
    ),
  );

  it.live("talks to an interactive process and stops its whole process group", () =>
    withExec(LabServantExec.layer, (exec) =>
      Effect.gen(function* () {
        const cat = yield* exec.spawn(["cat"], { cwd: "/" });
        yield* cat.write("hello\n");
        expect(yield* cat.stdout.pipe(Stream.take(1), Stream.mkString)).toBe("hello\n");
        yield* cat.endInput;
        expect(yield* cat.wait).toBe(0);

        // A child that would outlive a plain kill of its parent.
        const tree = yield* exec.spawn(["sh", "-c", "sleep 30 & echo started; wait"], { cwd: "/" });
        expect(yield* tree.stdout.pipe(Stream.take(1), Stream.mkString)).toBe("started\n");
        yield* tree.kill();
        const exit = yield* Effect.exit(tree.wait);
        // Ended by the signal: no clean exit.
        expect(Exit.isSuccess(exit) && exit.value === 0).toBe(false);
      }),
    ),
  );
});
