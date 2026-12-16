import { it, expect } from "@effect/vitest";
import { decodeCloudEnv, CloudEnvError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { cloudDocker, cloudEnvDigest } from "./cloudProjectEnv.ts";
const spec = decodeCloudEnv({
  projectSlug: "demo",
  displayName: "Demo",
  repositories: [
    { url: "https://github.com/a/api", shallow: true },
    { url: "https://github.com/a/web", branch: "release/v1" },
  ],
  runtime: {
    baseImage: "node:24",
    aptPackages: ["jq"],
    npmPackages: ["pnpm"],
    pythonPackages: ["pytest"],
    setupCommands: ["npm --version"],
    envVarNames: ["TOKEN"],
  },
  persistence: { workspace: "named-volume" },
});
function host(record = "", stamp = "", fail = "") {
  const calls: Array<readonly string[]> = [];
  const docker = cloudDocker((args, stage) =>
    Effect.gen(function* () {
      calls.push(args);
      if (stage === fail) return yield* new CloudEnvError({ stage: "sync" });
      if (args[0] === "ps") return record;
      if (args[0] === "run") return "new-id";
      if (args[0] === "volume" && record)
        return args[1] === "inspect" ? "demo" : "t3-cloud-demo-workspace";
      return args[4]?.startsWith("cat ") ? stamp : "";
    }),
  );
  return { calls, docker };
}
it.effect("creates one persistent volume and syncs both repositories before setup", () =>
  Effect.gen(function* () {
    const { calls, docker } = host();
    yield* docker.reconcile(spec);
    expect(calls.find((c) => c[0] === "run")).toEqual(
      expect.arrayContaining([
        "unless-stopped",
        "type=volume,src=t3-cloud-demo-workspace,dst=/workspace",
      ]),
    );
    expect(calls.filter((c) => c.includes("checkout")).map((c) => c.slice(-4))).toEqual([
      ["api", "https://github.com/a/api", "", "true"],
      ["web", "https://github.com/a/web", "release/v1", "false"],
    ]);
    expect(calls.at(-2)).toContain("npm --version");
    expect(calls.at(-1)).toContain(cloudEnvDigest(spec.runtime));
    expect(calls.flat()).not.toContain("TOKEN");
  }),
);
it.effect("restarts a stopped project, reuses dependencies and only forwards names on opt-in", () =>
  Effect.gen(function* () {
    const record = "id|exited|demo|" + cloudEnvDigest(spec.runtime.baseImage);
    const { calls, docker } = host(record, cloudEnvDigest(spec.runtime));
    yield* docker.reconcile(spec);
    expect(calls).toContainEqual(["start", "id"]);
    expect(calls.flat()).not.toContain("apt-get");
    expect(calls.filter((c) => c.includes("checkout"))).toHaveLength(2);
    const live = host(record.replace("exited", "running"));
    yield* live.docker.control(spec, ["pwd"], true);
    expect(live.calls.at(-1)).toEqual(["exec", "-e", "TOKEN", "id", "pwd"]);
    yield* live.docker.control(spec);
    expect(live.calls.at(-1)).toEqual(["stop", "id"]);
  }),
);
it.effect(
  "refuses foreign names, preserves the volume on rebuild and never stamps failed sync",
  () =>
    Effect.gen(function* () {
      const foreign = host("abc|running|other|hash");
      expect((yield* Effect.flip(foreign.docker.reconcile(spec, true))).stage).toBe("conflict");
      expect(foreign.calls).toHaveLength(3);
      const { calls, docker } = host("abc|running|demo|old", "", "sync");
      expect((yield* Effect.flip(docker.reconcile(spec))).stage).toBe("rebuild-required");
      expect((yield* Effect.flip(docker.reconcile(spec, true))).stage).toBe("sync");
      expect(calls).toContainEqual(["rm", "abc"]);
      expect(calls.some((c) => c[0] === "volume" && c[1] === "rm")).toBe(false);
      expect(calls.flat()).not.toContain("stamp");
    }),
);

it.effect("passes private GitHub authentication by name only to checkout processes", () =>
  Effect.gen(function* () {
    const { docker, calls } = host();
    yield* docker.reconcile(spec, false, true);
    const withAuth = calls.filter((c) => c.includes("GH_TOKEN"));
    expect(withAuth).toHaveLength(2);
    expect(withAuth.every((c) => c.includes("checkout") && c[1] === "-e")).toBe(true);
  }),
);

it.effect("keeps old volumes when switching storage and supports container-only workspaces", () =>
  Effect.gen(function* () {
    const custom = decodeCloudEnv({
      ...spec,
      persistence: { workspace: "named-volume", volumeName: "demo_data" },
    });
    const first = host();
    yield* first.docker.reconcile(custom);
    expect(first.calls.flat()).toContain("type=volume,src=demo_data,dst=/workspace");
    const existing = host("id|running|demo|" + cloudEnvDigest(spec.runtime.baseImage));
    const transient = decodeCloudEnv({ ...spec, persistence: { workspace: "container" } });
    expect((yield* existing.docker.status(transient)).state).toBe("rebuild-required");
    yield* existing.docker.reconcile(transient, true);
    expect(existing.calls.flat()).not.toContain("--mount");
    expect(existing.calls.some((args) => args[0] === "volume")).toBe(false);
  }),
);

it.effect(
  "reports power separately and can stop the original container after saving a different image",
  () =>
    Effect.gen(function* () {
      const changed = { ...spec, runtime: { ...spec.runtime, baseImage: "node:22" } };
      for (const state of ["running", "exited"]) {
        const { docker, calls } = host(
          "old-id|" + state + "|demo|" + cloudEnvDigest(spec.runtime.baseImage),
        );
        expect(yield* docker.status(changed)).toMatchObject({
          state: "rebuild-required",
          running: state === "running",
        });
        yield* docker.control(changed);
        expect(calls.filter((args) => args[0] === "stop")).toEqual(
          state === "running" ? [["stop", "old-id"]] : [],
        );
        expect(calls.some((args) => args[0] === "rm")).toBe(false);
      }
    }),
);
