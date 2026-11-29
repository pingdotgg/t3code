import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../../processRunner.ts";
import {
  compareDpVersions,
  dpErrorCode,
  type DpJsonRead,
  locateDp,
  runDpJson,
} from "./dpCommand.ts";
import { decodePairStatus } from "./pairStatus.ts";

const FAKE_DP = `${import.meta.dirname}/fixtures/fake-dp.sh`;

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);

const asText = (stdout: string): DpJsonRead<string> => ({ kind: "ok", value: stdout });

const tempDir = (prefix: string) =>
  FileSystem.FileSystem.use((fs) => fs.makeTempDirectoryScoped({ prefix }));

const writeExecutable = Effect.fnUntraced(function* (file: string, mode = 0o755) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, "#!/bin/sh\n");
  yield* fs.chmod(file, mode);
});

it.layer(services)("locateDp", (it) => {
  const locateWith = (home: string, pathDir: string) =>
    locateDp.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { PATH: pathDir }),
    );

  it.effect("falls back to ~/.local/bin/dp when PATH has no dp", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* tempDir("t3-dp-home-");
      const emptyBin = yield* tempDir("t3-dp-bin-");
      const fallback = path.join(home, ".local", "bin", "dp");
      yield* writeExecutable(fallback);
      expect(yield* locateWith(home, emptyBin)).toBe(fallback);
    }),
  );

  it.effect("prefers dp on PATH over the home fallback", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* tempDir("t3-dp-home-");
      const bin = yield* tempDir("t3-dp-bin-");
      yield* writeExecutable(path.join(home, ".local", "bin", "dp"));
      yield* writeExecutable(path.join(bin, "dp"));
      expect(yield* locateWith(home, bin)).toBe(path.join(bin, "dp"));
    }),
  );

  it.effect("returns null when neither PATH nor the fallback has an executable dp", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* tempDir("t3-dp-home-");
      const emptyBin = yield* tempDir("t3-dp-bin-");
      expect(yield* locateWith(home, emptyBin)).toBeNull();
      yield* writeExecutable(path.join(home, ".local", "bin", "dp"), 0o644);
      expect(yield* locateWith(home, emptyBin)).toBeNull();
    }),
  );
});

it.layer(services)("runDpJson", (it) => {
  const withFakeDpDir = <A, E, R>(dir: string, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, { ...process.env, FAKE_DP_DIR: dir }),
    );

  it.effect("runs dp as a real process and decodes what it printed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempDir("t3-fake-dp-");
      const read = yield* withFakeDpDir(
        dir,
        runDpJson(FAKE_DP, ["pair", "status", "--all", "--json"], decodePairStatus),
      );
      expect(read.kind).toBe("ok");
      expect(read.kind === "ok" ? read.value.map((record) => record.slug) : []).toEqual([
        "alpha-refactor",
        "beta-cleanup",
        "gamma-docs",
        "delta-sweep",
      ]);
      expect(yield* fs.readFileString(`${dir}/calls.log`)).toBe("pair\tstatus\t--all\t--json\n");
    }),
  );

  it.effect("reports a non-zero exit as failed with dp's error code, message and exit code", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempDir("t3-fake-dp-");
      yield* fs.writeFileString(`${dir}/next`, "1\n");
      yield* fs.writeFileString(`${dir}/1.out`, "");
      yield* fs.writeFileString(
        `${dir}/1.err`,
        "dp: no pair record for nope\nERROR_CODE=pair_not_found\n",
      );
      yield* fs.writeFileString(`${dir}/1.code`, "2\n");
      const read = yield* withFakeDpDir(
        dir,
        runDpJson(FAKE_DP, ["pair", "status", "nope", "--json"], asText),
      );
      expect(read).toEqual({
        kind: "failed",
        detail: "dp: no pair record for nope",
        code: "pair_not_found",
        exitCode: 2,
      });
      expect((yield* fs.readFileString(`${dir}/next`)).trim()).toBe("2");
    }),
  );

  it.effect("reports a dp path that cannot be spawned as failed with no exit code", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir("t3-missing-dp-");
      const read = yield* runDpJson(`${dir}/dp`, ["catalog", "--json"], asText);
      expect(read.kind).toBe("failed");
      expect(read.kind === "failed" ? [read.code, read.exitCode] : null).toEqual([null, null]);
    }),
  );

  it.effect("runs in the home directory unless a cwd is given", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.realPath(yield* tempDir("t3-dp-home-"));
      const other = yield* fs.realPath(yield* tempDir("t3-dp-cwd-"));
      const pwd = (options?: { cwd: string }) =>
        runDpJson("/bin/sh", ["-c", "pwd -P"], asText, options).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      expect(yield* pwd()).toEqual({ kind: "ok", value: `${home}\n` });
      expect(yield* pwd({ cwd: other })).toEqual({ kind: "ok", value: `${other}\n` });
    }),
  );
});

it.each([
  ["0.81.0", "0.81.1", -1],
  ["0.81.1", "0.82.0", -1],
  ["0.82.0", "0.81.1", 1],
  ["0.81.0", "0.81.0", 0],
  ["0.81.0-dev", "0.81.0", 0],
  ["0.9.0", "0.81.0", -1],
  ["1.0.0", "0.81.0", 1],
] as const)("compareDpVersions(%s, %s) is %i", (left, right, expected) => {
  expect(Math.sign(compareDpVersions(left, right))).toBe(expected);
});

it.each([
  ["the last ERROR_CODE line", "ERROR_CODE=first\ndp: failed\nERROR_CODE=second\n", "second"],
  ["a line padded with spaces", "  ERROR_CODE=pair_not_found  \n", "pair_not_found"],
  ["no ERROR_CODE line", "dp: something broke\n", null],
  ["empty stderr", "", null],
] as const)("dpErrorCode reads %s", (_, stderr, expected) => {
  expect(dpErrorCode(stderr)).toBe(expected);
});
