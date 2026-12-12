// oxlint-disable effecttsgo/node-builtin-import -- tests use isolated temporary configuration files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { readConfig, resolveControlConfigPath } from "./config.ts";

it("loads private configuration and rejects ambiguous target mappings", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cloud-config-"));
  const path = NodePath.join(directory, "config.json");
  const target = {
    environmentId: "cloud",
    label: "Cloud",
    hostId: "host",
    operatorToken: "x".repeat(32),
    machine: { provider: "e2b", sandboxId: "sandbox", metadata: { owner: "test" } },
  };
  const config = {
    e2bApiKey: "test-key",
    namespaceIngressToken: "obsolete-expired-token",
    broker: {
      sandboxId: "broker",
      metadata: { owner: "test" },
      url: "https://controller.invalid",
      ingressKey: "test-ingress",
    },
    targets: [target],
  };
  try {
    await NodeFSP.writeFile(path, JSON.stringify(config), { mode: 0o600 });
    expect((await readConfig(path)).targets[0]?.environmentId).toBe("cloud");
    expect(await readConfig(path)).not.toHaveProperty("namespaceIngressToken");
    expect((await readConfig(path)).provisioning?.namespace?.prepareCommands).toBeUndefined();
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        ...config,
        provisioning: { namespace: { size: "m", prepareCommands: ["./prepare-native.sh"] } },
      }),
    );
    expect((await readConfig(path)).provisioning?.namespace?.prepareCommands).toEqual([
      "./prepare-native.sh",
    ]);
    await NodeFSP.writeFile(path, JSON.stringify({ ...config, targets: [target, target] }));
    await expect(readConfig(path)).rejects.toThrow("Duplicate managed environment");
    await NodeFSP.writeFile(
      path,
      JSON.stringify({ ...config, broker: { ...config.broker, metadata: {} } }),
    );
    await expect(readConfig(path)).rejects.toThrow("ownership metadata required");
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("reads a warm base refresh interval of zero or more hours and refuses a negative one", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cloud-config-"));
  const path = NodePath.join(directory, "config.json");
  const read = async (warmBaseRefreshHours: number) => {
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        e2bApiKey: "test-key",
        broker: {
          sandboxId: "broker",
          metadata: { owner: "test" },
          url: "https://controller.invalid",
          ingressKey: "test-ingress",
        },
        targets: [],
        provisioning: { warmBaseRefreshHours },
      }),
      { mode: 0o600 },
    );
    return readConfig(path).then(
      (config) => config.provisioning?.warmBaseRefreshHours,
      () => "refused",
    );
  };
  try {
    expect([await read(0), await read(6), await read(-1)]).toEqual([0, 6, "refused"]);
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("resolves cloud control configuration from the state directory by default", async () => {
  const seen: string[] = [];
  const path = await resolveControlConfigPath({
    stateDir: "/state",
    exists: async (candidate) => {
      seen.push(candidate);
      return true;
    },
  });
  expect(path).toBe("/state/environment-control.json");
  expect(seen).toEqual(["/state/environment-control.json"]);
});

it("loads Namespace preparation artifacts and rejects invalid SHA256 digests", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-artifact-config-"));
  const path = NodePath.join(directory, "config.json");
  const artifact = {
    path: "t3/ios/baseline.tar.gz",
    destination: ".t3/ios-baseline.tar.gz",
    sha256: "a".repeat(64),
  };
  const config = {
    e2bApiKey: "test-key",
    broker: {
      sandboxId: "broker",
      metadata: { owner: "test" },
      url: "https://controller.invalid",
      ingressKey: "test-ingress",
    },
    targets: [],
  };
  try {
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        ...config,
        provisioning: { namespace: { size: "m", artifacts: [artifact] } },
      }),
    );
    expect((await readConfig(path)).provisioning?.namespace?.artifacts).toEqual([artifact]);
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        ...config,
        provisioning: {
          namespace: { size: "m", artifacts: [{ ...artifact, sha256: "not-a-digest" }] },
        },
      }),
    );
    await expect(readConfig(path)).rejects.toThrow();
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("loads E2B and Namespace prepare commands marked background and refuses one with no command", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-background-config-"));
  const path = NodePath.join(directory, "config.json");
  const write = (prepareCommands: unknown) =>
    NodeFSP.writeFile(
      path,
      JSON.stringify({
        e2bApiKey: "test-key",
        broker: {
          sandboxId: "broker",
          metadata: { owner: "test" },
          url: "https://controller.invalid",
          ingressKey: "test-ingress",
        },
        targets: [],
        provisioning: {
          repositories: [
            {
              repository: "example/repo",
              e2b: { prepareCommands },
              namespace: { prepareCommands },
            },
          ],
        },
      }),
    );
  const commands = ["make setup", { command: "make serve", background: true }];
  try {
    await write(commands);
    const [entry] = (await readConfig(path)).provisioning?.repositories ?? [];
    expect([entry?.e2b?.prepareCommands, entry?.namespace?.prepareCommands]).toEqual([
      commands,
      commands,
    ]);
    await write([{ background: true }]);
    await expect(readConfig(path)).rejects.toThrow();
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("reports no cloud control configuration rather than failing when the default is absent", async () => {
  expect(await resolveControlConfigPath({ stateDir: "/state", exists: async () => false })).toBe(
    null,
  );
});

it("falls back to the machine-level configuration for isolated state directories", async () => {
  const fallback = "/home/andrew/.t3/environment-control.json";
  const seen: string[] = [];
  const path = await resolveControlConfigPath({
    stateDir: "/worktree/.t3/userdata",
    fallback,
    exists: async (candidate) => {
      seen.push(candidate);
      return candidate === fallback;
    },
  });
  expect(path).toBe(fallback);
  expect(seen).toEqual([
    "/worktree/.t3/userdata/environment-control.json",
    "/worktree/.t3/environment-control.json",
    fallback,
  ]);
});

it("prefers a home-dir pin over the machine-level fallback", async () => {
  const fallback = "/Users/andrew/.t3/environment-control.json";
  const home = "/Users/andrew/.t3/dev/environment-control.json";
  const seen: string[] = [];
  const path = await resolveControlConfigPath({
    stateDir: "/Users/andrew/.t3/dev/userdata",
    fallback,
    exists: async (candidate) => {
      seen.push(candidate);
      return candidate === home;
    },
  });
  expect(path).toBe(home);
  expect(seen).toEqual(["/Users/andrew/.t3/dev/userdata/environment-control.json", home]);
});

it("keeps an explicit path even when it is missing, so the mistake surfaces", async () => {
  // Naming a file that does not exist is a misconfiguration and has to fail
  // loudly downstream; reporting "no cloud controls" would hide it.
  expect(
    await resolveControlConfigPath({
      explicit: "/elsewhere/control.json",
      stateDir: "/state",
      exists: async () => false,
    }),
  ).toBe("/elsewhere/control.json");
});

it("treats a whitespace-only override as unset", async () => {
  expect(
    await resolveControlConfigPath({
      explicit: "   ",
      stateDir: "/state",
      exists: async () => false,
    }),
  ).toBe(null);
});

it("matches repository configuration exactly and rejects duplicates or escaping destinations", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cloud-repositories-"));
  const path = NodePath.join(directory, "config.json");
  const config = {
    e2bApiKey: "test",
    targets: [],
    broker: {
      sandboxId: "broker",
      metadata: { owner: "test" },
      url: "https://controller.invalid",
      ingressKey: "test",
    },
  };
  const write = (repositories: unknown) =>
    NodeFSP.writeFile(path, JSON.stringify({ ...config, provisioning: { repositories } }));
  try {
    await write([
      {
        repository: "owner/name",
        workspaceFiles: [],
        e2b: { prepareCommands: [], verifyCommands: ["./verify.sh"] },
      },
    ]);
    expect((await readConfig(path)).provisioning?.repositories?.[0]?.e2b?.verifyCommands).toEqual([
      "./verify.sh",
    ]);
    await write([
      { repository: "Owner/Name" },
      { repository: "https://github.com/owner/name.git" },
    ]);
    await expect(readConfig(path)).rejects.toThrow();
    for (const repository of [
      "owner/name/extra",
      "https://other.test/owner/name",
      "owner/name?token=x",
      "owner/../name",
    ]) {
      await write([{ repository }]);
      await expect(readConfig(path)).rejects.toThrow();
    }
    for (const destination of [
      "../outside",
      "/absolute",
      "nested/../../outside",
      "nested\\outside",
    ]) {
      await write([
        { repository: "owner/name", workspaceFiles: [{ source: "/source", destination }] },
      ]);
      await expect(readConfig(path)).rejects.toThrow();
    }
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("accepts an HTTPS skill bundle url and refuses another scheme or a named bundle", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cloud-config-"));
  const path = NodePath.join(directory, "config.json");
  const read = async (skill: { url: string; name?: string }) => {
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        e2bApiKey: "test-key",
        broker: {
          sandboxId: "broker",
          metadata: { owner: "test" },
          url: "https://controller.invalid",
          ingressKey: "test-ingress",
        },
        targets: [],
        provisioning: { skills: [{ source: "/srv/skills", ...skill }] },
      }),
      { mode: 0o600 },
    );
    return readConfig(path).then(
      (config) => config.provisioning?.skills?.[0]?.url,
      () => "refused",
    );
  };
  try {
    expect([
      await read({ url: "https://skills.invalid/pstack.tar.gz" }),
      await read({ url: "http://skills.invalid/pstack.tar.gz" }),
      await read({ url: "https://skills.invalid/pstack.tar.gz", name: "pstack" }),
    ]).toEqual(["https://skills.invalid/pstack.tar.gz", "refused", "refused"]);
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});
