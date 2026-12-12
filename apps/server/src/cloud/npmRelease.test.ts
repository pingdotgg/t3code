import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as NpmRelease from "./npmRelease.ts";

const version = "0.1.5-nightly.20261030.1";
const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const noPublicRegistry = HttpClient.make(() =>
  Effect.die("a configured npm lookup must not fall back to public npm"),
);
// A fake npm on PATH decides whether npm counts as installed.
const makeService = Effect.fnUntraced(function* (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  publicRegistry: HttpClient.HttpClient = noPublicRegistry,
  npmInstalled = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const npmBin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-npm-release-" });
  for (const name of ["npm", "npm.cmd"]) {
    yield* fs.writeFileString(path.join(npmBin, name), "", { mode: 0o755 });
  }
  return yield* NpmRelease.make().pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, { run }),
    Effect.provideService(HttpClient.HttpClient, publicRegistry),
    Effect.provideService(HostProcess.Environment, {
      PATH: npmInstalled ? npmBin : "",
      PATHEXT: ".CMD",
    }),
  );
}, Effect.provide(NodeServices.layer));

it.effect.each([
  {
    spec: version,
    stdout: JSON.stringify({ version, t3code: { databaseMigration: 42 } }),
    migration: 42,
  },
  {
    spec: "nightly",
    stdout: JSON.stringify([{ version, t3code: { databaseMigration: 42 } }]),
    migration: 42,
  },
  { spec: "latest", stdout: JSON.stringify(version), migration: undefined },
])("reads $spec through npm and retains migration compatibility metadata", (fixture) =>
  Effect.gen(function* () {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    const service = yield* makeService((input) => {
      calls.push(input);
      return Effect.succeed(output(fixture.stdout));
    });
    const expected = {
      version,
      ...(fixture.migration === undefined ? {} : { databaseMigration: fixture.migration }),
    };
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: expect.stringMatching(/[/\\]npm(?:\.cmd)?$/i),
      args: ["view", "--global", "--json", `t3@${fixture.spec}`, "version", "t3code"],
      maxOutputBytes: 256 * 1024,
    });
    yield* TestClock.adjust("1 minute");
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(calls).toHaveLength(2);
  }),
);

it.effect("treats a registry 404 as unpublished without trying another registry", () =>
  Effect.gen(function* () {
    const service = yield* makeService(() =>
      Effect.succeed(output('{"error":{"code":"E404"}}', 1)),
    );
    expect(yield* service.get({ spec: version })).toBeNull();
  }),
);

const spawnFailure = () =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: "npm",
      argumentCount: 6,
      cause: new Error("EACCES"),
    }),
  );

it.effect.each([
  output('{"error":{"code":"E401","detail":"sensitive"}}', 1),
  "spawn failure",
] as const)("reports an unavailable lookup rather than an unpublished release: %j", (result) =>
  Effect.gen(function* () {
    const service = yield* makeService(() =>
      result === "spawn failure" ? spawnFailure() : Effect.succeed(result),
    );
    const found = yield* service.get({ spec: version }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    if (Result.isFailure(found)) {
      expect(found.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(found.failure.message).not.toContain("sensitive");
    }
  }),
);

it.effect("falls back to public npm only when npm is not installed", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService(
      () => Effect.die("npm is not installed"),
      HttpClient.make((request) => {
        urls.push(request.url);
        const response = request.url.endsWith("/nightly")
          ? new Response(JSON.stringify({ version, t3code: { databaseMigration: 42 } }))
          : request.url.endsWith("/latest")
            ? new Response(new ReadableStream())
            : new Response("{}", { status: 404 });
        return Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
      false,
    );
    expect(yield* service.get({ spec: "nightly" })).toEqual({ version, databaseMigration: 42 });
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
    const stalled = yield* service.get({ spec: "latest" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(Result.isFailure(yield* Fiber.join(stalled))).toBe(true);
    expect(urls).toEqual([
      "https://registry.npmjs.org/t3/nightly",
      "https://registry.npmjs.org/t3/9.9.9",
      "https://registry.npmjs.org/t3/latest",
    ]);
  }),
);

it.effect("retries a failed lookup instead of caching the failure", () =>
  Effect.gen(function* () {
    let calls = 0;
    const service = yield* makeService(() => {
      calls += 1;
      return calls === 1
        ? Effect.succeed({ ...output(""), timedOut: true })
        : Effect.succeed(output(JSON.stringify(version)));
    });
    const first = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(first)).toBe(true);
    expect(yield* service.get({ spec: "latest" })).toEqual({ version });
    expect(calls).toBe(2);
  }),
);

it.effect.each(["--registry=https://example.com"])(
  "rejects invalid release specs before spawning npm: %s",
  (spec) =>
    Effect.gen(function* () {
      const service = yield* makeService(() => Effect.die("invalid specs must not spawn npm"));
      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
    }),
);

it.effect("surfaces subprocess failure details when npm fails to complete the lookup", () =>
  Effect.gen(function* () {
    const withStderr = yield* makeService(() =>
      Effect.fail(
        new ProcessRunner.ProcessReadError({
          command: "npm",
          argumentCount: 6,
          stream: "exitCode",
          stderr: "dyld: Library not loaded: libsimdutf.36.dylib",
          cause: new Error("sigabrt"),
        }),
      ),
    );
    const failedWithStderr = yield* withStderr.get({ spec: version }).pipe(Effect.result);
    expect(Result.isFailure(failedWithStderr)).toBe(true);
    if (Result.isFailure(failedWithStderr)) {
      expect(failedWithStderr.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(failedWithStderr.failure.message).toContain("npm could not complete the lookup");
      expect(failedWithStderr.failure.message).toContain("libsimdutf");
    }

    const withoutStderr = yield* makeService(() =>
      Effect.fail(
        new ProcessRunner.ProcessReadError({
          command: "npm",
          argumentCount: 6,
          stream: "exitCode",
          cause: new Error("sigabrt"),
        }),
      ),
    );
    const failedWithoutStderr = yield* withoutStderr.get({ spec: version }).pipe(Effect.result);
    expect(Result.isFailure(failedWithoutStderr)).toBe(true);
    if (Result.isFailure(failedWithoutStderr)) {
      expect(failedWithoutStderr.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(failedWithoutStderr.failure.reason).toBe(
        "npm could not complete the lookup: Failed to read exitCode for process 'npm'",
      );
      expect(failedWithoutStderr.failure.message).not.toMatch(/:\s*$/);
    }
  }),
);
