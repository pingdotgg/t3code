import { expect, it } from "vite-plus/test";
import {
  changeCloudEnv,
  cloudEnvDiff,
  decodeCloudEnv,
  parseCloudEnv,
  serializeCloudEnv,
} from "./cloudProjectEnv.ts";

const spec = decodeCloudEnv({
  projectSlug: "demo",
  displayName: "Demo",
  repositories: [{ url: "https://github.com/a/demo.git" }],
  runtime: {
    baseImage: "node:24",
    aptPackages: [],
    npmPackages: [],
    pythonPackages: [],
    setupCommands: [],
    envVarNames: ["API_KEY"],
  },
  persistence: { workspace: "named-volume" },
});

it("round trips portable JSON and deduplicates package additions", () => {
  const packages = {
    aptPackages: ["git"],
    npmPackages: ["@scope/cli@1.2.3"],
    pythonPackages: ["pytest==8.3.0"],
  };
  const next = changeCloudEnv(spec, packages);
  expect(cloudEnvDiff(spec, next)).toEqual(["runtime"]);
  expect(parseCloudEnv(serializeCloudEnv(next))).toEqual(next);
  expect(cloudEnvDiff(next, changeCloudEnv(next, packages))).toEqual([]);
});
it("rejects credential values, host paths, option injection and colliding folders", () => {
  for (const runtime of [
    { env: { ID: "value" } },
    { envVarNames: ["ID=value"] },
    { aptPackages: ["--help"] },
    { baseImage: "--privileged" },
  ]) {
    expect(() => decodeCloudEnv({ ...spec, runtime: { ...spec.runtime, ...runtime } })).toThrow();
  }
  for (const persistence of [
    { workspace: "named-volume", volumeName: "/host" },
    { workspace: "named-volume", volumeName: "foo,dst=/tmp" },
    { workspace: "container", volumeName: "stale" },
  ])
    expect(() => decodeCloudEnv({ ...spec, persistence })).toThrow();
  for (const repo of [
    { url: "https://token@github.com/o/r" },
    { url: "https://github.com/b/Demo" },
    { url: "https://github.com/o/r", path: "../out" },
    { url: "https://github.com/o/r", branch: "-c" },
  ]) {
    expect(() => changeCloudEnv(spec, repo)).toThrow();
  }
});
