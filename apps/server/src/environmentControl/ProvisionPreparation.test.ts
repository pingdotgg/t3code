// oxlint-disable effecttsgo/node-builtin-import -- tests exercise private immutable filesystem inputs.
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it as effectIt } from "@effect/vitest";
import { expect, it } from "vite-plus/test";
import {
  EnvironmentProvisionInput,
  ProviderInstanceId,
  ProvisionRequestConflict,
  ProvisionRequestId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import {
  DEFAULT_SERVER_SETTINGS,
  resolveProviderInstanceEnabled,
  ServerSettings,
} from "@t3tools/contracts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import {
  inheritedHostSettings,
  makeProvisionPreparationStore,
  spareKey,
  currentMacTemplate,
  frozenMacTemplate,
  provisionDigest,
  provisionProviders,
  serviceCommands,
  warmBaseKey,
  withCurrentSetup,
} from "./ProvisionPreparation.ts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import type { EnvironmentControlConfig } from "./config.ts";
import { guestProviderInstallCommand, withGuestProviderInstall } from "./guestProviderInstall.ts";
import {
  resolveProvisioningProfiles,
  type ProvisioningProviderProfile,
} from "./ProvisioningProviderProfile.ts";
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const evidence = {
  destination: ".repair/evidence.txt",
  sha256: provisionDigest("evidence"),
  contentsBase64: Buffer.from("evidence").toString("base64"),
};
const input = Schema.decodeSync(EnvironmentProvisionInput)({
  requestId: "05d43b4e-0b92-477b-9503-31a377147fb0",
  provider: "e2b",
  providerInstanceId: "codex",
  repository: "example/repo",
  workspaceFiles: [evidence],
  retentionDeadline: "2099-01-01T00:00:00.000Z",
});
/** An API-key login, which has no refresh token and travels unchanged. */
const fixtureCredential = '{"OPENAI_API_KEY":"sk-private-fixture"}';
async function fixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "provision-preparation-"));
  await NodeFSP.mkdir(NodePath.join(root, ".codex"));
  await NodeFSP.writeFile(NodePath.join(root, ".codex/auth.json"), fixtureCredential);
  await NodeFSP.writeFile(NodePath.join(root, "runtime.tar"), "artifact");
  const config: EnvironmentControlConfig = {
    targets: [],
    e2bApiKey: "fixture",
    broker: {
      sandboxId: "broker",
      metadata: {},
      url: "https://fixture.invalid",
      ingressKey: "fixture",
    },
    provisioning: {
      templateId: "mutable-alias",
      runtimeArtifacts: {
        linux: {
          path: NodePath.join(root, "runtime.tar"),
          sha256: provisionDigest("artifact"),
          revision: "c".repeat(40),
          entrypoint: "dist/bin.mjs",
          runtimeExecutable: "node",
        },
        macos: {
          path: NodePath.join(root, "runtime.tar"),
          sha256: provisionDigest("artifact"),
          revision: "c".repeat(40),
          entrypoint: "dist/bin.mjs",
          runtimeExecutable: "node",
        },
      },
    },
  };
  const profile: ProvisioningProviderProfile = {
    kind: "codex",
    instanceId: ProviderInstanceId.make("codex"),
    environment: [],
    credential: {
      kind: "file",
      source: NodePath.join(root, ".codex/auth.json"),
      destination: ".codex/auth.json",
    },
  };
  return {
    root,
    config,
    profile,
    store: makeProvisionPreparationStore(root),
    resolver: { template: async () => "canonical-template", revision: async () => "a".repeat(40) },
    cleanup: () => NodeFSP.rm(root, { recursive: true, force: true }),
  };
}
it("routes accounts for a new request only, so a retry cannot be refused by routing", async () => {
  const f = await fixture();
  try {
    const routings: Array<string> = [];
    const first = await f.store.freeze(input, f.config, f.resolver, async () => {
      routings.push("routed");
      return [f.profile];
    });
    const retry = await f.store.freeze(input, f.config, f.resolver, async () => {
      routings.push("routed again");
      throw new Error("The pinned account is over its usage limit.");
    });
    expect([routings, retry]).toEqual([["routed"], first]);
  } finally {
    await f.cleanup();
  }
});

it("keeps a chat's first message only until it settles, and still matches retries by it", async () => {
  const f = await fixture();
  try {
    const firstTurn = {
      messageId: "message-1",
      text: "a private first message",
      title: "first message",
      modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: "2026-10-01T00:01:27.000Z",
    };
    const withChat = decodeProvisionInput({
      ...input,
      chat: { threadId: "draft-thread", firstTurn },
    });
    const manifest = await f.store.freeze(withChat, f.config, f.resolver, [f.profile]);
    const frozen = await NodeFSP.readFile(
      NodePath.join(f.root, "provisioning", `${withChat.requestId}.json`),
      "utf8",
    );
    expect(frozen).not.toContain("a private first message");
    expect(await f.store.readFirstTurn(manifest)).toEqual(firstTurn);
    expect(await f.store.freeze(withChat, f.config, f.resolver, [f.profile])).toEqual(manifest);
    await expect(
      f.store.freeze(
        decodeProvisionInput({
          ...input,
          chat: { threadId: "draft-thread", firstTurn: { ...firstTurn, text: "another" } },
        }),
        f.config,
        f.resolver,
        [f.profile],
      ),
    ).rejects.toBeInstanceOf(ProvisionRequestConflict);

    expect(await f.store.listFirstTurns()).toEqual([withChat.requestId]);
    await f.store.forgetFirstTurn(withChat.requestId);
    expect(await f.store.readFirstTurn(manifest)).toBeNull();
    expect(await f.store.listFirstTurns()).toEqual([]);
    expect(await f.store.freeze(withChat, f.config, f.resolver, [f.profile])).toEqual(manifest);
  } finally {
    await f.cleanup();
  }
});

it("stores the pinned runtime artifact only when its content matches the pin", async () => {
  const f = await fixture();
  try {
    const directory = NodePath.join(f.root, "provisioning");
    const stored = NodePath.join(directory, `${provisionDigest("artifact")}.tar`);
    await NodeFSP.writeFile(NodePath.join(f.root, "runtime.tar"), "tampered");
    await expect(f.store.freeze(input, f.config, f.resolver, [f.profile])).rejects.toThrow(
      "The configured runtime artifact failed its content hash check.",
    );
    expect(await NodeFSP.readdir(directory)).toEqual([]);

    await NodeFSP.writeFile(NodePath.join(f.root, "runtime.tar"), "artifact");
    const manifest = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    expect([manifest.localArtifact.path, await NodeFSP.readFile(stored, "utf8")]).toEqual([
      stored,
      "artifact",
    ]);

    await NodeFSP.writeFile(stored, "tampered");
    await expect(
      f.store.freeze(
        decodeProvisionInput({ ...input, requestId: "0d9b3c1e-6f3a-4c55-9d7e-2b8f4a1c5e60" }),
        f.config,
        f.resolver,
        [f.profile],
      ),
    ).rejects.toThrow("Stored runtime artifact changed.");
  } finally {
    await f.cleanup();
  }
});

it("freezes source, template, artifact and credentials across manager restart and rejects changed intent", async () => {
  const f = await fixture();
  try {
    const first = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    await NodeFSP.writeFile(NodePath.join(f.root, "runtime.tar"), "changed");
    await NodeFSP.writeFile(NodePath.join(f.root, ".codex/auth.json"), "changed");
    const again = await makeProvisionPreparationStore(f.root).freeze(
      input,
      { ...f.config, provisioning: undefined },
      {
        template: async () => {
          throw new Error("must not resolve");
        },
        revision: async () => {
          throw new Error("must not resolve");
        },
      },
      [f.profile],
    );
    expect(again).toEqual(first);
    expect(first.request).toMatchObject({
      templateId: "canonical-template",
      retentionDeadline: input.retentionDeadline,
      sourceRevision: "a".repeat(40),
    });
    expect(
      first.preparation.files.find((file) => file.destination === ".codex/auth.json")
        ?.contentsBase64,
    ).toBe(Buffer.from(fixtureCredential).toString("base64"));
    expect(await NodeFSP.readFile(first.localArtifact.path, "utf8")).toBe("artifact");
    expect((await NodeFSP.stat(NodePath.join(f.root, "provisioning"))).mode & 0o777).toBe(0o700);
    expect(
      (await NodeFSP.stat(NodePath.join(f.root, "provisioning", `${input.requestId}.json`))).mode &
        0o777,
    ).toBe(0o600);
    await expect(
      f.store.freeze({ ...input, branch: "other" }, f.config, f.resolver, [f.profile]),
    ).rejects.toBeInstanceOf(ProvisionRequestConflict);
    await expect(
      f.store.freeze(
        { ...input, retentionDeadline: "2099-01-02T00:00:00.000Z" },
        f.config,
        f.resolver,
        [f.profile],
      ),
    ).rejects.toBeInstanceOf(ProvisionRequestConflict);
  } finally {
    await f.cleanup();
  }
});
it("records the routed account and keeps it when a retry would route elsewhere", async () => {
  const f = await fixture();
  const routed = (instanceId: string) => ({
    ...f.profile,
    instanceId: ProviderInstanceId.make(instanceId),
  });
  try {
    const first = await f.store.freeze(input, f.config, f.resolver, [routed("codex_spare")]);
    const retry = await makeProvisionPreparationStore(f.root).freeze(input, f.config, f.resolver, [
      routed("codex"),
    ]);
    expect([first.input.providerInstanceId, first.request.providerInstanceId]).toEqual([
      "codex",
      "codex_spare",
    ]);
    expect(retry.request.providerInstanceId).toBe("codex_spare");
  } finally {
    await f.cleanup();
  }
});
it("concurrent manager instances adopt one complete manifest when resolution differs", async () => {
  const f = await fixture();
  try {
    const results = await Promise.all(
      ["a", "b", "c"].map((sha) =>
        makeProvisionPreparationStore(f.root).freeze(
          input,
          f.config,
          { ...f.resolver, revision: async () => sha.repeat(40) },
          [f.profile],
        ),
      ),
    );
    expect(new Set(results.map((result) => result.request.preparationHash)).size).toBe(1);
    expect(results[0]).toEqual(results[1]);
    expect(results[1]).toEqual(results[2]);
    expect((await NodeFSP.readdir(NodePath.join(f.root, "provisioning"))).sort()).toEqual(
      [`${input.requestId}.json`, `${provisionDigest("artifact")}.tar`].sort(),
    );
  } finally {
    await f.cleanup();
  }
});
it("rejects corrupt files, escaping paths, duplicate destinations and unpinned legacy config", async () => {
  const f = await fixture();
  try {
    await expect(
      f.store.freeze(
        { ...input, workspaceFiles: [{ ...evidence, sha256: "0".repeat(64) }] },
        f.config,
        f.resolver,
        [f.profile],
      ),
    ).rejects.toThrow("hash check");
    await expect(
      f.store.freeze(
        { ...input, workspaceFiles: [{ ...evidence, destination: "../secret" }] },
        f.config,
        f.resolver,
        [f.profile],
      ),
    ).rejects.toThrow("relative path");
    await expect(
      f.store.freeze({ ...input, workspaceFiles: [evidence, evidence] }, f.config, f.resolver, [
        f.profile,
      ]),
    ).rejects.toThrow("duplicate");
    await expect(
      f.store.freeze(input, { ...f.config, provisioning: { templateId: "old" } }, f.resolver, [
        f.profile,
      ]),
    ).rejects.toThrow("pinned runtime artifact");
    const empty = await f.store.freeze({ ...input, repository: undefined }, f.config, f.resolver, [
      f.profile,
    ]);
    expect(empty.request.sourceRevision).toBeNull();
    expect(empty.preparation.repository).toBeNull();
  } finally {
    await f.cleanup();
  }
});

it("refuses a modified persisted preparation manifest", async () => {
  const f = await fixture();
  try {
    const first = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    const path = NodePath.join(f.root, "provisioning", `${input.requestId}.json`);
    await NodeFSP.writeFile(path, JSON.stringify({ ...first, egressAllow: ["changed.example"] }), {
      mode: 0o600,
    });
    await expect(f.store.freeze(input, f.config, f.resolver, [f.profile])).rejects.toThrow(
      "Stored preparation manifest changed",
    );
  } finally {
    await f.cleanup();
  }
});

const decodeProvisionInput = Schema.decodeUnknownSync(EnvironmentProvisionInput);
/** The same request, aimed at a different agent CLI and account. */
const inputFor = (agentDriver: string, providerInstanceId: string) =>
  decodeProvisionInput({
    requestId: "05d43b4e-0b92-477b-9503-31a377147fb0",
    provider: "e2b",
    providerInstanceId,
    agentDriver,
    repository: "example/repo",
    workspaceFiles: [evidence],
    retentionDeadline: "2099-01-01T00:00:00.000Z",
  });

it("records each companion's account and keeps it when a retry or resume would route elsewhere", async () => {
  const f = await fixture();
  const claude: ProvisioningProviderProfile = {
    kind: "claudeAgent",
    instanceId: ProviderInstanceId.make("claude_work"),
    environment: [{ name: "ANTHROPIC_API_KEY", value: "work-key", sensitive: true }],
    credential: { kind: "environment" },
  };
  const codex = async (instanceId: string, login: string) => {
    const source = NodePath.join(f.root, instanceId, "auth.json");
    await NodeFSP.mkdir(NodePath.dirname(source), { recursive: true });
    await NodeFSP.writeFile(source, login);
    return {
      ...f.profile,
      instanceId: ProviderInstanceId.make(instanceId),
      credential: { ...f.profile.credential, source },
    };
  };
  try {
    const request = inputFor("claudeAgent", "claudeAgent");
    const first = await f.store.freeze(request, f.config, f.resolver, [
      claude,
      await codex("codex_ac1", '{"OPENAI_API_KEY":"spare-login"}'),
    ]);
    const retry = await makeProvisionPreparationStore(f.root).freeze(
      request,
      f.config,
      f.resolver,
      [claude, await codex("codex", '{"OPENAI_API_KEY":"exhausted-login"}')],
    );
    const resumed = await makeProvisionPreparationStore(f.root).load(request.requestId);
    expect(
      [first, retry, resumed].map((manifest) => [
        manifest.request.providerInstanceId,
        manifest.request.companionInstanceIds,
        Buffer.from(
          homeFile(manifest, ".codex/auth.json")?.contentsBase64 ?? "",
          "base64",
        ).toString(),
      ]),
    ).toEqual([
      ["claude_work", ["codex_ac1"], '{"OPENAI_API_KEY":"spare-login"}'],
      ["claude_work", ["codex_ac1"], '{"OPENAI_API_KEY":"spare-login"}'],
      ["claude_work", ["codex_ac1"], '{"OPENAI_API_KEY":"spare-login"}'],
    ]);
  } finally {
    await f.cleanup();
  }
});

/** A skill bundle with nested content, as a real playbook directory has. */
async function skillBundle(root: string) {
  const source = NodePath.join(root, "bundles/pstack");
  await NodeFSP.mkdir(NodePath.join(source, "skills/why"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(source, "SKILL.md"), "---\nname: pstack\n---\n");
  await NodeFSP.writeFile(NodePath.join(source, "skills/why/SKILL.md"), "why\n");
  return source;
}
const homeFile = (
  manifest: Awaited<ReturnType<ReturnType<typeof makeProvisionPreparationStore>["freeze"]>>,
  destination: string,
) =>
  manifest.preparation.files.find(
    (item) => item.scope === "home" && item.destination === destination,
  );

it("writes a Codex login whose refresh token the environment cannot redeem", async () => {
  const f = await fixture();
  try {
    await NodeFSP.writeFile(
      NodePath.join(f.root, ".codex/auth.json"),
      '{"tokens":{"id_token":"eyJ.id.sig","access_token":"eyJ.access.sig","refresh_token":"rt_live","account_id":"acct-1"}}',
    );
    const manifest = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    expect(
      JSON.parse(
        Buffer.from(
          homeFile(manifest, ".codex/auth.json")?.contentsBase64 ?? "",
          "base64",
        ).toString(),
      ),
    ).toEqual({
      tokens: {
        id_token: "eyJ.id.sig",
        access_token: "eyJ.access.sig",
        refresh_token: "t3-copy-cannot-refresh",
        account_id: "acct-1",
      },
    });
  } finally {
    await f.cleanup();
  }
});

const hostLogin = (expiresAt: number, refreshToken: string) =>
  JSON.stringify({
    tokens: {
      id_token: "eyJ.id.sig",
      access_token: `eyJ.${Buffer.from(JSON.stringify({ exp: expiresAt })).toString("base64url")}.sig`,
      refresh_token: refreshToken,
      account_id: "acct-1",
    },
  });
const codexTokens = (authJson: string | Uint8Array) => JSON.parse(String(authJson)).tokens;
/** The access token's `exp`, in epoch seconds. */
const accessTokenExpiry = (accessToken: string): number =>
  JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString()).exp;

const hostOwnedCopy = (localAgentRuns: boolean) =>
  Effect.gen(function* () {
    const f = yield* Effect.promise(fixture);
    const now = Date.parse("2026-09-28T14:00:00Z");
    yield* TestClock.setTime(now);
    const authPath = NodePath.join(f.root, ".codex/auth.json");
    const refreshedAccounts: Array<string> = [];
    return yield* Effect.gen(function* () {
      yield* Effect.promise(() =>
        NodeFSP.writeFile(authPath, hostLogin(now / 1000 + 20 * 3600, "rt_host")),
      );
      const settings = decodeServerSettings({
        providerInstances: {
          claudeAgent: { driver: "claudeAgent", enabled: false },
          codex: { driver: "codex", enabled: false },
          codex_host: { driver: "codex", config: { homePath: NodePath.join(f.root, ".codex") } },
          cursor: { driver: "cursor", enabled: false },
        },
      });
      // Provisioning reads the credential only once routing has returned.
      const profiles = yield* resolveProvisioningProfiles(
        settings,
        { providerInstanceId: "codex_host" },
        undefined,
        { providers: [], now },
        {
          localAgentRuns,
          secretsDir: NodePath.join(f.root, "secrets"),
          refresh: (instanceId) =>
            Effect.promise(async () => {
              refreshedAccounts.push(instanceId);
              await NodeFSP.writeFile(authPath, hostLogin(now / 1000 + 240 * 3600, "rt_rotated"));
            }),
        },
      );
      const manifest = yield* Effect.promise(() =>
        f.store.freeze(
          { ...input, providerInstanceId: "codex_host" },
          f.config,
          f.resolver,
          profiles,
        ),
      );
      const boxCopy = codexTokens(
        Buffer.from(homeFile(manifest, ".codex/auth.json")?.contentsBase64 ?? "", "base64"),
      );
      const hostFile = codexTokens(yield* Effect.promise(() => NodeFSP.readFile(authPath)));
      return {
        refreshedAccounts,
        boxCopyExpiresAt: accessTokenExpiry(boxCopy.access_token),
        boxCopyRefreshToken: boxCopy.refresh_token,
        hostRefreshToken: hostFile.refresh_token,
      };
    }).pipe(Effect.ensuring(Effect.promise(f.cleanup)));
  }).pipe(Effect.provide(NodeServices.layer));

effectIt.effect(
  "a host refreshes its own Codex login due within a day before copying it, stripped",
  () =>
    Effect.gen(function* () {
      expect(yield* hostOwnedCopy(false)).toEqual({
        refreshedAccounts: ["codex_host"],
        // 2026-10-08T14:00:00Z, the refreshed login.
        boxCopyExpiresAt: 1791468000,
        boxCopyRefreshToken: "t3-copy-cannot-refresh",
        hostRefreshToken: "rt_rotated",
      });
    }),
);

effectIt.effect(
  "a server that runs agents copies its Codex login as it is and leaves refreshing to Codex",
  () =>
    Effect.gen(function* () {
      expect(yield* hostOwnedCopy(true)).toEqual({
        refreshedAccounts: [],
        // 2026-09-29T10:00:00Z, the login as it was.
        boxCopyExpiresAt: 1790676000,
        boxCopyRefreshToken: "t3-copy-cannot-refresh",
        hostRefreshToken: "rt_host",
      });
    }),
);

it("refuses to copy a Codex login it cannot parse, and never hands it on raw", async () => {
  const f = await fixture();
  try {
    await NodeFSP.writeFile(
      NodePath.join(f.root, ".codex/auth.json"),
      '{"tokens":{"id_token":"eyJ.id.sig","access_token":"eyJ.acc',
    );
    await expect(f.store.freeze(input, f.config, f.resolver, [f.profile])).rejects.toThrow(
      "A Codex login on this manager could not be read, so it was not copied. Try again.",
    );
    await expect(
      NodeFSP.readdir(NodePath.join(f.root, "provisioning")).then((names) =>
        names.filter((name) => name.endsWith(".json")),
      ),
    ).resolves.toEqual([]);
  } finally {
    await f.cleanup();
  }
});

it("strips a Codex login copied as a configured home file when no Codex account is selected", async () => {
  const f = await fixture();
  try {
    await NodeFSP.writeFile(
      NodePath.join(f.root, ".codex/auth.json"),
      '{"tokens":{"id_token":"eyJ.id.sig","access_token":"eyJ.access.sig","refresh_token":"rt_live","account_id":"acct-1"}}',
    );
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        homeFiles: [
          { source: NodePath.join(f.root, ".codex/auth.json"), destination: ".codex/auth.json" },
        ],
      },
    };
    const manifest = await f.store.freeze(
      inputFor("claudeAgent", "claude_work"),
      config,
      f.resolver,
      [
        {
          kind: "claudeAgent",
          instanceId: ProviderInstanceId.make("claude_work"),
          environment: [{ name: "ANTHROPIC_API_KEY", value: "work-key", sensitive: true }],
          credential: { kind: "environment" },
        },
      ],
    );
    expect(
      JSON.parse(
        Buffer.from(
          homeFile(manifest, ".codex/auth.json")?.contentsBase64 ?? "",
          "base64",
        ).toString(),
      ).tokens,
    ).toEqual({
      id_token: "eyJ.id.sig",
      access_token: "eyJ.access.sig",
      refresh_token: "t3-copy-cannot-refresh",
      account_id: "acct-1",
    });
  } finally {
    await f.cleanup();
  }
});

it("uses staged HTTPS credentials for GitHub SSH dependency URLs", async () => {
  const f = await fixture();
  try {
    const token = "github-fixture-token";
    const manifest = await f.store.freeze(
      input,
      { ...f.config, provisioning: { ...f.config.provisioning, githubToken: token } },
      f.resolver,
      [f.profile],
    );
    const configFile = homeFile(manifest, ".gitconfig");
    if (!configFile) throw new Error("GitHub config was not staged");
    const config = Buffer.from(configFile.contentsBase64, "base64").toString("utf8");
    expect(config).not.toContain(token);
    const configPath = NodePath.join(f.root, "guest.gitconfig");
    await NodeFSP.writeFile(configPath, config);
    const git = NodeUtil.promisify(NodeChildProcess.execFile);
    for (const [url, expected] of [
      ["git@github.com:example/private.git", "https://github.com/example/private.git"],
      ["ssh://git@github.com/example/private.git", "https://github.com/example/private.git"],
      ["https://github.com/example/private.git", "https://github.com/example/private.git"],
      ["git@gitlab.com:example/private.git", "git@gitlab.com:example/private.git"],
      ["ssh://git@gitlab.com/example/private.git", "ssh://git@gitlab.com/example/private.git"],
      [
        "ssh://git@github.com.evil.test/example/private.git",
        "ssh://git@github.com.evil.test/example/private.git",
      ],
    ] as const) {
      // --get-url resolves insteadOf locally without contacting a remote.
      const result = await git("git", ["ls-remote", "--get-url", url], {
        cwd: f.root,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: configPath,
        },
      });
      expect(result.stdout.trim()).toBe(expected);
    }
  } finally {
    await f.cleanup();
  }
});

it("does not install GitHub URL rewrites without a staged token", async () => {
  const f = await fixture();
  try {
    const manifest = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    expect(homeFile(manifest, ".gitconfig")).toBeUndefined();
    expect(homeFile(manifest, ".git-credentials")).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it("leaves installed dependencies and Git history out of a skill bundle", async () => {
  const f = await fixture();
  try {
    const source = await skillBundle(f.root);
    await NodeFSP.mkdir(NodePath.join(source, "scripts/node_modules/typescript/lib"), {
      recursive: true,
    });
    await NodeFSP.writeFile(
      NodePath.join(source, "scripts/node_modules/typescript/lib/tsc"),
      "a host binary\n",
    );
    await NodeFSP.mkdir(NodePath.join(source, ".git"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(source, ".git/HEAD"), "ref: refs/heads/main\n");
    await NodeFSP.writeFile(NodePath.join(source, "scripts/run.sh"), "echo hi\n");
    const config = {
      ...f.config,
      provisioning: { ...f.config.provisioning!, skills: [{ source, name: "pstack" }] },
    };
    const manifest = await f.store.freeze(input, config, f.resolver, [f.profile]);
    expect(homeFile(manifest, ".codex/skills/pstack/scripts/run.sh")?.sha256).toBe(
      provisionDigest("echo hi\n"),
    );
    expect(
      manifest.preparation.files.filter(
        (item) => item.destination.includes("node_modules") || item.destination.includes(".git/"),
      ),
    ).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

it("loads the configured skill bundle into the root the selected agent reads", async () => {
  const f = await fixture();
  try {
    const source = await skillBundle(f.root);
    const config = {
      ...f.config,
      provisioning: { ...f.config.provisioning!, skills: [{ source, name: "pstack" }] },
    };
    const manifest = await f.store.freeze(input, config, f.resolver, [f.profile]);
    // Codex is the default driver. A bundle is copied whole, because a
    // playbook that references a nested file is useless without that file.
    expect(homeFile(manifest, ".codex/skills/pstack/SKILL.md")?.sha256).toBe(
      provisionDigest("---\nname: pstack\n---\n"),
    );
    expect(homeFile(manifest, ".codex/skills/pstack/skills/why/SKILL.md")?.sha256).toBe(
      provisionDigest("why\n"),
    );
    // Never the checkout, which is what the agent opens a pull request from.
    expect(
      manifest.preparation.files.some(
        (item) => item.scope === "workspace" && item.destination.includes("skills"),
      ),
    ).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it("follows the selected agent when the same bundle is provisioned for Cursor", async () => {
  const f = await fixture();
  try {
    await NodeFSP.mkdir(NodePath.join(f.root, ".t3/userdata/cursor-homes/cursor/.cursor"), {
      recursive: true,
    });
    await NodeFSP.writeFile(
      NodePath.join(f.root, ".t3/userdata/cursor-homes/cursor/.cursor/auth.json"),
      "cursor-fixture-credential",
    );
    const source = await skillBundle(f.root);
    const config = {
      ...f.config,
      provisioning: { ...f.config.provisioning!, skills: [{ source, name: "pstack" }] },
    };
    const cursorProfile: ProvisioningProviderProfile = {
      kind: "cursor",
      instanceId: ProviderInstanceId.make("cursor"),
      environment: [],
      credential: {
        kind: "file",
        source: NodePath.join(f.root, ".t3/userdata/cursor-homes/cursor/.cursor/auth.json"),
        destination: ".t3/userdata/provider-auth/cursor/cursor.json",
      },
    };
    const manifest = await f.store.freeze(inputFor("cursor", "cursor"), config, f.resolver, [
      cursorProfile,
    ]);
    expect(homeFile(manifest, ".cursor/skills/pstack/SKILL.md")).toBeDefined();
    expect(homeFile(manifest, ".codex/skills/pstack/SKILL.md")).toBeUndefined();
    expect(homeFile(manifest, ".t3/userdata/provider-auth/cursor/cursor.json")?.sha256).toBe(
      provisionDigest("cursor-fixture-credential"),
    );
  } finally {
    await f.cleanup();
  }
});

it("runs a Cursor guest on the selected account, not a copied credential", async () => {
  const f = await fixture();
  try {
    const selected = NodePath.join(f.root, ".t3/userdata/cursor-homes/cursor_other/.cursor");
    await NodeFSP.mkdir(selected, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(selected, "auth.json"), "selected-account");
    await NodeFSP.mkdir(NodePath.join(f.root, ".cursor"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(f.root, ".cursor/auth.json"), "install-wide-account");
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        // An operator who once pinned one account leaves this behind, and a
        // Linux guest reads exactly this path.
        homeFiles: [
          {
            source: NodePath.join(f.root, ".cursor/auth.json"),
            destination: ".config/cursor/auth.json",
          },
        ],
      },
    };
    const manifest = await f.store.freeze(inputFor("cursor", "cursor_other"), config, f.resolver, [
      {
        kind: "cursor",
        instanceId: ProviderInstanceId.make("cursor_other"),
        environment: [],
        credential: {
          kind: "file",
          source: NodePath.join(selected, "auth.json"),
          destination: ".t3/userdata/provider-auth/cursor/cursor.json",
        },
      },
    ]);
    expect(homeFile(manifest, ".t3/userdata/provider-auth/cursor/cursor.json")?.sha256).toBe(
      provisionDigest("selected-account"),
    );
    // A cursor-agent login left in the configured files is one more copy of a live login.
    expect(homeFile(manifest, ".config/cursor/auth.json")).toBeUndefined();
    expect(homeFile(manifest, ".cursor/auth.json")).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it("installs a Claude sign-in where that CLI reads it", async () => {
  const f = await fixture();
  try {
    await NodeFSP.mkdir(NodePath.join(f.root, ".claude"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(f.root, ".claude/.credentials.json"),
      "claude-fixture-credential",
    );
    const source = await skillBundle(f.root);
    const config = {
      ...f.config,
      provisioning: { ...f.config.provisioning!, skills: [{ source, name: "pstack" }] },
    };
    const claudeProfile: ProvisioningProviderProfile = {
      kind: "claudeAgent",
      instanceId: ProviderInstanceId.make("claudeAgent"),
      environment: [],
      credential: {
        kind: "file",
        source: NodePath.join(f.root, ".claude/.credentials.json"),
        destination: ".claude/.credentials.json",
      },
    };
    const manifest = await f.store.freeze(
      inputFor("claudeAgent", "claudeAgent"),
      config,
      f.resolver,
      [claudeProfile],
    );
    // Claude Code keeps a dotfile credential rather than the auth.json the
    // other drivers use, and its skills follow the same profile.
    expect(homeFile(manifest, ".claude/.credentials.json")?.sha256).toBe(
      provisionDigest("claude-fixture-credential"),
    );
    expect(homeFile(manifest, ".claude/skills/pstack/SKILL.md")).toBeDefined();
    expect(homeFile(manifest, ".codex/skills/pstack/SKILL.md")).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it.each([false, true])("exports a usable Claude setup-token (%s)", async (valueRedacted) => {
  const f = await fixture();
  try {
    const manifest = await f.store.freeze(
      inputFor("claudeAgent", "claude_personal"),
      f.config,
      f.resolver,
      [
        {
          kind: "claudeAgent",
          instanceId: ProviderInstanceId.make("claude_personal"),
          environment: [
            {
              name: "CLAUDE_CODE_OAUTH_TOKEN",
              value: "sk-ant-oat01-cloud-only",
              sensitive: true,
              ...(valueRedacted ? { valueRedacted: true } : {}),
            },
          ],
          credential: { kind: "environment" },
        },
      ],
    );
    const settings = homeFile(manifest, ".t3/userdata/settings.json");
    expect(
      JSON.parse(Buffer.from(settings?.contentsBase64 ?? "", "base64").toString()).providerInstances
        .claudeAgent.environment,
    ).toEqual([
      { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-cloud-only", sensitive: true },
    ]);
    expect(homeFile(manifest, ".claude/.credentials.json")).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it("records the routed Claude account's email on the box's instance", async () => {
  const f = await fixture();
  try {
    const manifest = await f.store.freeze(
      inputFor("claudeAgent", "claude_personal"),
      f.config,
      f.resolver,
      [
        {
          kind: "claudeAgent",
          instanceId: ProviderInstanceId.make("claude_personal"),
          accountEmail: "personal@example.com",
          environment: [
            { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-cloud-only", sensitive: true },
          ],
          credential: { kind: "environment" },
        },
      ],
    );
    const settings = homeFile(manifest, ".t3/userdata/settings.json");
    expect(
      JSON.parse(Buffer.from(settings?.contentsBase64 ?? "", "base64").toString()).providerInstances
        .claudeAgent.config,
    ).toEqual({ accountEmail: "personal@example.com" });
  } finally {
    await f.cleanup();
  }
});

it("drops a copied credential file that the cloud token replaces", async () => {
  const f = await fixture();
  try {
    await NodeFSP.mkdir(NodePath.join(f.root, ".claude"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(f.root, ".claude/.credentials.json"), "stale-login");
    await NodeFSP.writeFile(NodePath.join(f.root, ".gitignore-global"), "node_modules\n");
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        homeFiles: [
          {
            source: NodePath.join(f.root, ".claude/.credentials.json"),
            destination: ".claude/.credentials.json",
          },
          { source: NodePath.join(f.root, ".codex/auth.json"), destination: ".codex/auth.json" },
          { source: NodePath.join(f.root, ".gitignore-global"), destination: ".gitignore-global" },
        ],
      },
    };
    const manifest = await f.store.freeze(
      inputFor("claudeAgent", "claude_personal"),
      config,
      f.resolver,
      [
        {
          kind: "claudeAgent",
          instanceId: ProviderInstanceId.make("claude_personal"),
          environment: [
            { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-cloud-only", sensitive: true },
          ],
          credential: { kind: "environment" },
        },
      ],
    );
    expect(homeFile(manifest, ".claude/.credentials.json")).toBeUndefined();
    // Only the selected driver's login is replaced. Copying the others is why
    // homeFiles exists.
    expect(homeFile(manifest, ".codex/auth.json")?.sha256).toBe(provisionDigest(fixtureCredential));
    expect(homeFile(manifest, ".gitignore-global")?.sha256).toBe(provisionDigest("node_modules\n"));
  } finally {
    await f.cleanup();
  }
});

it("hands a cloud box the setup its repository needs", async () => {
  const f = await fixture();
  try {
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        repositories: [
          {
            repository: "example/repo",
            e2b: { prepareCommands: ["npm install --global vite-plus"] },
          },
          { repository: "example/other", e2b: { prepareCommands: ["never"] } },
        ],
      },
    };
    const manifest = await f.store.freeze(inputFor("codex", "codex"), config, f.resolver, [
      f.profile,
    ]);
    expect(manifest.preparation.prepareCommands).toEqual(["npm install --global vite-plus"]);
    // A prepared checkout is a different machine from an unprepared one, so
    // two requests only match when their setup matches.
    const bare = await makeProvisionPreparationStore(f.root + "-bare").freeze(
      inputFor("codex", "codex"),
      f.config,
      f.resolver,
      [f.profile],
    );
    expect(bare.request.buildHash).not.toBe(manifest.request.buildHash);
    await NodeFSP.rm(f.root + "-bare", { recursive: true, force: true });
  } finally {
    await f.cleanup();
  }
});

it("hands the repository's setup the operator's shell environment, minus other drivers' keys", async () => {
  const f = await fixture();
  try {
    await NodeFSP.writeFile(NodePath.join(f.root, "auth-url"), "https://auth.example\n");
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        repositories: [{ repository: "example/repo", e2b: { prepareCommands: ["make setup"] } }],
        shellEnvironment: [
          { name: "MIND_BEDROCK_AUTH_URL", source: NodePath.join(f.root, "auth-url") },
          { name: "ANTHROPIC_API_KEY", source: NodePath.join(f.root, "missing") },
        ],
      },
    };
    const manifest = await f.store.freeze(inputFor("codex", "codex"), config, f.resolver, [
      f.profile,
    ]);
    expect(manifest.preparation.prepareEnvironment).toEqual([
      { name: "MIND_BEDROCK_AUTH_URL", value: "https://auth.example" },
    ]);
  } finally {
    await f.cleanup();
  }
});

it("refuses a skill bundle that links out of itself", async () => {
  const f = await fixture();
  try {
    const source = await skillBundle(f.root);
    await NodeFSP.symlink(
      NodePath.join(f.root, ".codex/auth.json"),
      NodePath.join(source, "escape.json"),
    );
    const config = {
      ...f.config,
      provisioning: { ...f.config.provisioning!, skills: [{ source, name: "pstack" }] },
    };
    // A bundle is copied into an environment that then holds whatever it
    // names, so a link out of it is refused rather than resolved.
    await expect(f.store.freeze(input, config, f.resolver, [f.profile])).rejects.toThrow(
      /escape\.json/,
    );
  } finally {
    await f.cleanup();
  }
});

it("carries a link that stays inside the bundle", async () => {
  const f = await fixture();
  try {
    const source = await skillBundle(f.root);
    await NodeFSP.mkdir(NodePath.join(source, "skills/.bin"), { recursive: true });
    // The shape npm leaves behind in a skill that has its own scripts.
    await NodeFSP.symlink("../why/SKILL.md", NodePath.join(source, "skills/.bin/why"));
    const config = {
      ...f.config,
      provisioning: { ...f.config.provisioning!, skills: [{ source, name: "pstack" }] },
    };
    const manifest = await f.store.freeze(input, config, f.resolver, [f.profile]);
    expect(homeFile(manifest, ".codex/skills/pstack/skills/.bin/why")?.sha256).toBe(
      provisionDigest("why\n"),
    );
  } finally {
    await f.cleanup();
  }
});

it("lands a skill bundle only in the skill roots of the drivers it names", async () => {
  const f = await fixture();
  try {
    await NodeFSP.mkdir(NodePath.join(f.root, "cursor"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(f.root, "cursor/auth.json"), "cursor-login");
    const bundle = async (name: string, skill: string) => {
      const source = NodePath.join(f.root, "bundles", name);
      await NodeFSP.mkdir(NodePath.join(source, skill), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(source, skill, "SKILL.md"), `${name}\n`);
      return source;
    };
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        skills: [
          { source: await bundle("cursor-pstack", "why"), agents: ["cursor"] as const },
          {
            source: await bundle("claude-pstack", "why"),
            agents: ["claudeAgent", "codex"] as const,
          },
          { source: await bundle("shared", "review") },
        ],
      },
    };
    const manifest = await f.store.freeze(input, config, f.resolver, [
      f.profile,
      {
        kind: "cursor",
        instanceId: ProviderInstanceId.make("cursor"),
        environment: [],
        credential: {
          kind: "file",
          source: NodePath.join(f.root, "cursor/auth.json"),
          destination: ".t3/userdata/provider-auth/cursor/cursor.json",
        },
      },
      {
        kind: "claudeAgent",
        instanceId: ProviderInstanceId.make("claude_work"),
        environment: [
          { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-x", sensitive: true },
        ],
        credential: { kind: "environment" },
      },
    ]);
    expect(
      manifest.preparation.files
        .filter((item) => item.scope === "home" && item.destination.includes("/skills/"))
        .map((item) => [item.destination, item.sha256])
        .toSorted(),
    ).toEqual([
      [".claude/skills/review/SKILL.md", provisionDigest("shared\n")],
      [".claude/skills/why/SKILL.md", provisionDigest("claude-pstack\n")],
      [".codex/skills/review/SKILL.md", provisionDigest("shared\n")],
      [".codex/skills/why/SKILL.md", provisionDigest("claude-pstack\n")],
      [".cursor/skills/review/SKILL.md", provisionDigest("shared\n")],
      [".cursor/skills/why/SKILL.md", provisionDigest("cursor-pstack\n")],
    ]);
  } finally {
    await f.cleanup();
  }
});

it("lands a plugin holding many skills flat, where the CLI will find each one", async () => {
  const f = await fixture();
  try {
    const source = NodePath.join(f.root, "bundles/pstack-skills");
    for (const name of ["why", "interrogate"]) {
      await NodeFSP.mkdir(NodePath.join(source, name), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(source, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    const config = {
      ...f.config,
      provisioning: { ...f.config.provisioning!, skills: [{ source }] },
    };
    const manifest = await f.store.freeze(input, config, f.resolver, [f.profile]);
    // Every supported CLI resolves `<root>/<directory>/SKILL.md` and looks no
    // deeper, so nesting these under a bundle name would hide all of them.
    expect(homeFile(manifest, ".codex/skills/why/SKILL.md")).toBeDefined();
    expect(homeFile(manifest, ".codex/skills/interrogate/SKILL.md")).toBeDefined();
  } finally {
    await f.cleanup();
  }
});
it("provisions without a url bundle the manager has not downloaded yet", async () => {
  const f = await fixture();
  try {
    const source = NodePath.join(f.root, "bundles/pstack-skills");
    await NodeFSP.mkdir(NodePath.join(source, "why"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(source, "why", "SKILL.md"), "---\nname: why\n---\n");
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        skills: [
          {
            source: NodePath.join(f.root, "skill-bundles/0/skills"),
            url: "https://example.com/pstack-skills.tgz",
          },
          { source },
        ],
      },
    };
    const manifest = await f.store.freeze(input, config, f.resolver, [f.profile]);
    expect(
      manifest.preparation.files
        .filter((item) => item.destination.startsWith(".codex/skills/"))
        .map((item) => item.destination),
    ).toEqual([".codex/skills/why/SKILL.md"]);
  } finally {
    await f.cleanup();
  }
});
it("keeps the /tmp root an existing E2B box froze before the root moved", async () => {
  const f = await fixture();
  try {
    const frozen = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    const preparation = { ...frozen.preparation, root: "/tmp/t3-provision/box" };
    const path = NodePath.join(f.root, "provisioning", `${input.requestId}.json`);
    const stored = JSON.parse(await NodeFSP.readFile(path, "utf8"));
    stored.preparation = preparation;
    stored.request.preparationHash = provisionDigest(
      stableStringify({ preparation, egressAllow: frozen.egressAllow }),
    );
    await NodeFSP.writeFile(path, JSON.stringify(stored), { mode: 0o600 });

    const again = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    expect(again.preparation.root).toBe("/tmp/t3-provision/box");
  } finally {
    await f.cleanup();
  }
});
const namespaceToken = `e30.${Buffer.from(
  JSON.stringify({ actor_id: "user-test", tenant_id: "tenant-test", exp: 4102444800 }),
).toString("base64url")}.signature`;
it("roots a Namespace preparation on the retained Devbox volume and every E2B box at one home root", async () => {
  const f = await fixture();
  try {
    const e2b = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    expect(e2b.preparation.root).toBe("/home/user/.t3-provision");
    expect(e2b.preparation.artifact.archivePath).toBe(
      `/tmp/t3-runtime-${provisionDigest("artifact")}.tar`,
    );
    const artifact = f.config.provisioning?.runtimeArtifacts?.linux;
    if (!artifact) throw new Error("Fixture has no runtime artifact");
    const namespace = await f.store.freeze(
      decodeProvisionInput({
        ...input,
        requestId: "6b0e2d4f-1c3a-4e5b-8f7d-9a0b1c2d3e4f",
        provider: "namespace",
      }),
      {
        ...f.config,
        namespaceToken,
        provisioning: {
          ...f.config.provisioning,
          namespace: { size: "m" },
          runtimeArtifacts: { macos: artifact },
        },
      },
      f.resolver,
      [f.profile],
    );
    expect(namespace.preparation.root).toBe(
      "/Volumes/devbox/t3-provision/6b0e2d4f-1c3a-4e5b-8f7d-9a0b1c2d3e4f",
    );
    expect(namespace.preparation.artifact.archivePath).toBe(
      `/Volumes/devbox/t3-runtime-${provisionDigest("artifact")}.tar`,
    );
    const settings = namespace.preparation.files.find(
      (file) => file.destination === ".t3/userdata/settings.json",
    );
    expect(
      JSON.parse(Buffer.from(settings?.contentsBase64 ?? "", "base64").toString()),
    ).toMatchObject({
      enableDeviceSupport: true,
      enableAgentDeviceAccess: true,
      providerInstances: {
        codex: {
          config: {
            homePath:
              "/Volumes/devbox/t3-provision/6b0e2d4f-1c3a-4e5b-8f7d-9a0b1c2d3e4f/home/.codex",
          },
        },
      },
    });
    const e2bSettings = e2b.preparation.files.find(
      (file) => file.destination === ".t3/userdata/settings.json",
    );
    const parsedE2bSettings = JSON.parse(
      Buffer.from(e2bSettings?.contentsBase64 ?? "", "base64").toString(),
    );
    expect(Object.prototype.hasOwnProperty.call(parsedE2bSettings, "enableDeviceSupport")).toBe(
      false,
    );
    expect(Object.prototype.hasOwnProperty.call(parsedE2bSettings, "enableAgentDeviceAccess")).toBe(
      false,
    );
    // An upgrade restarts a guest's server mid-run, with nobody there to resume it.
    expect(parsedE2bSettings.continueThreadsAfterServerUpdate).toBe(true);
  } finally {
    await f.cleanup();
  }
});

it("carries the host's changed chat settings into a box's settings, and nothing at defaults", async () => {
  const f = await fixture();
  try {
    const boxSettings = async (requestId: string, host: ServerSettings) => {
      const manifest = await f.store.freeze(
        decodeProvisionInput({ ...input, requestId }),
        f.config,
        f.resolver,
        [f.profile],
        undefined,
        undefined,
        inheritedHostSettings(host),
      );
      return JSON.parse(
        Buffer.from(
          homeFile(manifest, ".t3/userdata/settings.json")?.contentsBase64 ?? "",
          "base64",
        ).toString(),
      );
    };
    const changed = await boxSettings("1f0e2d4f-1c3a-4e5b-8f7d-9a0b1c2d3e4f", {
      ...DEFAULT_SERVER_SETTINGS,
      continuationPrompt: "keep going",
      autoApproveFullAccessPrompts: true,
      autoResumeLimitedThreads: true,
      autoPickProviderAccounts: false,
    });
    expect(changed).toMatchObject({
      continuationPrompt: "keep going",
      autoApproveFullAccessPrompts: true,
      continueThreadsAfterServerUpdate: true,
      providerInstances: { codex: { driver: "codex", enabled: true } },
    });
    expect(changed).not.toHaveProperty("autoResumeLimitedThreads");
    expect(changed).not.toHaveProperty("autoPickProviderAccounts");
    const defaults = await boxSettings(
      "2f0e2d4f-1c3a-4e5b-8f7d-9a0b1c2d3e4f",
      DEFAULT_SERVER_SETTINGS,
    );
    expect(defaults).not.toHaveProperty("continuationPrompt");
    expect(defaults).not.toHaveProperty("autoApproveFullAccessPrompts");
    expect(defaults.continueThreadsAfterServerUpdate).toBe(true);
  } finally {
    await f.cleanup();
  }
});

it("hands a cloud Mac the artifacts configured for it, by identity rather than by URL", async () => {
  const f = await fixture();
  try {
    const baseline = {
      path: "baseline/xcode.tar.zst",
      destination: "baseline.tar.zst",
      sha256: "1".repeat(64),
    };
    const override = {
      path: "baseline/repo.tar.zst",
      destination: "repo.tar.zst",
      sha256: "2".repeat(64),
    };
    const config = {
      ...f.config,
      namespaceToken,
      provisioning: {
        ...f.config.provisioning!,
        namespace: { size: "m", artifacts: [baseline] },
        repositories: [{ repository: "example/other", namespace: { artifacts: [override] } }],
      },
    };
    const platform = await f.store.freeze(
      decodeProvisionInput({ ...input, provider: "namespace" }),
      config,
      f.resolver,
      [f.profile],
    );
    expect(platform.preparation.artifacts).toEqual([baseline]);
    const repository = await makeProvisionPreparationStore(f.root + "-repo").freeze(
      decodeProvisionInput({
        ...input,
        requestId: "6b0e2d4f-1c3a-4e5b-8f7d-9a0b1c2d3e4f",
        provider: "namespace",
        repository: "example/other",
      }),
      config,
      f.resolver,
      [f.profile],
    );
    expect(repository.preparation.artifacts).toEqual([override]);
    expect(repository.request.buildHash).not.toBe(platform.request.buildHash);
    const e2b = await makeProvisionPreparationStore(f.root + "-e2b").freeze(
      input,
      config,
      f.resolver,
      [f.profile],
    );
    expect(e2b.preparation.artifacts).toBeUndefined();
  } finally {
    for (const suffix of ["-repo", "-e2b"])
      await NodeFSP.rm(f.root + suffix, { recursive: true, force: true });
    await f.cleanup();
  }
});

/**
 * Every account the guest could run a turn on, as its own provider registry
 * resolves them from the settings this preparation wrote. An enabled driver
 * contributes an implicit instance keyed by its driver kind, so reading the
 * written `providerInstances` map alone would miss an account the guest offers.
 */
function guestAccounts(
  manifest: Awaited<ReturnType<ReturnType<typeof makeProvisionPreparationStore>["freeze"]>>,
  driver: string,
) {
  const written = homeFile(manifest, ".t3/userdata/settings.json");
  const settings = decodeServerSettings(
    JSON.parse(Buffer.from(written?.contentsBase64 ?? "", "base64").toString()),
  );
  return Object.entries(deriveProviderInstanceConfigMap(settings))
    .filter(
      ([, instance]) => instance.driver === driver && resolveProviderInstanceEnabled(instance),
    )
    .map(([instanceId, instance]) => ({
      instanceId,
      config: instance.config as Record<string, unknown> | undefined,
      environment: (instance.environment ?? []).map(({ name }) => name),
    }));
}

it("runs a named Claude account's chat on the token it installed, and carries no other account's key", async () => {
  const f = await fixture();
  try {
    await NodeFSP.writeFile(NodePath.join(f.root, "cursor-key"), "cursor-api-key\n");
    await NodeFSP.writeFile(NodePath.join(f.root, "linear-key"), "linear-api-key\n");
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        shellEnvironment: [
          { name: "CURSOR_API_KEY", source: NodePath.join(f.root, "cursor-key") },
          { name: "LINEAR_API_KEY", source: NodePath.join(f.root, "linear-key") },
        ],
      },
    };
    const manifest = await f.store.freeze(
      inputFor("claudeAgent", "claude_acai13"),
      config,
      f.resolver,
      [
        {
          kind: "claudeAgent",
          instanceId: ProviderInstanceId.make("claude_acai13"),
          environment: [
            { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-cloud-only", sensitive: true },
          ],
          credential: { kind: "environment" },
        },
      ],
    );
    // A guest holds one account. Offering a second, credential-less one is how
    // a turn reached the CLI with no login and failed on "Not logged in".
    expect(guestAccounts(manifest, "claudeAgent")).toEqual([
      {
        instanceId: "claudeAgent",
        config: undefined,
        // Another driver's key is not this account's to carry.
        environment: ["LINEAR_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
      },
    ]);
    // One agent CLI is installed, so any other driver is a dead account.
    expect(guestAccounts(manifest, "codex")).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

it("runs every provisioned driver on its own account and login, with skills for each", async () => {
  const f = await fixture();
  try {
    await NodeFSP.mkdir(NodePath.join(f.root, "cursor"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(f.root, "cursor/auth.json"), "cursor-login");
    await NodeFSP.writeFile(NodePath.join(f.root, "anthropic-key"), "anthropic-api-key\n");
    await NodeFSP.writeFile(NodePath.join(f.root, "linear-key"), "linear-api-key\n");
    await NodeFSP.writeFile(NodePath.join(f.root, "openai-key"), "openai-api-key\n");
    const source = await skillBundle(f.root);
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        skills: [{ source, name: "pstack" }],
        shellEnvironment: [
          { name: "ANTHROPIC_API_KEY", source: NodePath.join(f.root, "anthropic-key") },
          { name: "LINEAR_API_KEY", source: NodePath.join(f.root, "linear-key") },
          // No provisioned driver reads this one, so its source is never opened.
          { name: "OPENAI_API_KEY", source: NodePath.join(f.root, "missing") },
        ],
      },
    };
    const manifest = await f.store.freeze(
      inputFor("claudeAgent", "claude_acai13"),
      config,
      f.resolver,
      [
        {
          kind: "claudeAgent",
          instanceId: ProviderInstanceId.make("claude_acai13"),
          displayName: "Claude · acai13",
          environment: [
            { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-cloud-only", sensitive: true },
          ],
          credential: { kind: "environment" },
        },
        {
          kind: "cursor",
          instanceId: ProviderInstanceId.make("cursor"),
          environment: [],
          credential: {
            kind: "file",
            source: NodePath.join(f.root, "cursor/auth.json"),
            destination: ".t3/userdata/provider-auth/cursor/cursor.json",
          },
        },
      ],
    );
    expect(guestAccounts(manifest, "claudeAgent")).toEqual([
      {
        instanceId: "claudeAgent",
        config: undefined,
        environment: ["ANTHROPIC_API_KEY", "LINEAR_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
      },
    ]);
    expect(guestAccounts(manifest, "cursor")).toEqual([
      {
        instanceId: "cursor",
        config: undefined,
        environment: ["LINEAR_API_KEY", "AGENT_CLI_CREDENTIAL_STORE"],
      },
    ]);
    expect(guestAccounts(manifest, "codex")).toEqual([]);
    expect(homeFile(manifest, ".t3/userdata/provider-auth/cursor/cursor.json")?.sha256).toBe(
      provisionDigest("cursor-login"),
    );
    expect(homeFile(manifest, ".claude/.credentials.json")).toBeUndefined();
    expect(
      [".claude/skills", ".cursor/skills", ".codex/skills"].map(
        (root) => homeFile(manifest, `${root}/pstack/skills/why/SKILL.md`)?.sha256,
      ),
    ).toEqual([provisionDigest("why\n"), provisionDigest("why\n"), undefined]);
    expect(manifest.preparation.providerInstall).toBe(
      `${guestProviderInstallCommand("claudeAgent")} && ${guestProviderInstallCommand("cursor")}`,
    );
  } finally {
    await f.cleanup();
  }
});

it("installs what a manifest froze, and what a manifest from before that field always installed", async () => {
  const f = await fixture();
  try {
    const frozen = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    const { providerInstall: _, ...preparation } = frozen.preparation;
    const legacy = {
      ...frozen,
      preparation,
      request: {
        ...frozen.request,
        preparationHash: provisionDigest(
          stableStringify({ preparation, egressAllow: frozen.egressAllow }),
        ),
      },
    };
    await NodeFSP.writeFile(
      NodePath.join(f.root, "provisioning", `${input.requestId}.json`),
      stableStringify(legacy),
      { mode: 0o600 },
    );
    const loaded = await makeProvisionPreparationStore(f.root).load(input.requestId);
    expect(withGuestProviderInstall({ ...loaded.preparation }, "codex").providerInstall).toBe(
      'npm install --global --no-fund --no-audit @openai/codex@latest && "$HOME/.local/bin/codex" --version',
    );
    expect(withGuestProviderInstall({ ...frozen.preparation }, "cursor").providerInstall).toBe(
      guestProviderInstallCommand("codex"),
    );
  } finally {
    await f.cleanup();
  }
});

it("runs a named Codex account's chat on the provisioned home", async () => {
  const f = await fixture();
  try {
    const manifest = await f.store.freeze(
      inputFor("codex", "codex_andrewca78"),
      f.config,
      f.resolver,
      [{ ...f.profile, instanceId: ProviderInstanceId.make("codex_andrewca78") }],
    );
    const accounts = guestAccounts(manifest, "codex");
    expect(accounts.length).toBe(1);
    expect(accounts[0]?.config?.homePath).toBe(`${manifest.preparation.root}/home/.codex`);
  } finally {
    await f.cleanup();
  }
});

it("names the guest's provider instance after the account the manager selected", async () => {
  const f = await fixture();
  try {
    const manifest = await f.store.freeze(input, f.config, f.resolver, [
      { ...f.profile, displayName: "Codex · andrewcai083@gmail.com" },
    ]);
    const settings = homeFile(manifest, ".t3/userdata/settings.json");
    expect(
      JSON.parse(Buffer.from(settings?.contentsBase64 ?? "", "base64").toString()).providerInstances
        .codex.displayName,
    ).toBe("Codex · andrewcai083@gmail.com");
  } finally {
    await f.cleanup();
  }
});

it("leaves the guest's provider instance unnamed when the manager has no display name for it", async () => {
  const f = await fixture();
  try {
    const manifest = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    const settings = homeFile(manifest, ".t3/userdata/settings.json");
    expect(
      Object.prototype.hasOwnProperty.call(
        JSON.parse(Buffer.from(settings?.contentsBase64 ?? "", "base64").toString())
          .providerInstances.codex,
        "displayName",
      ),
    ).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it("records a requested runtime build beside the frozen manifest and leaves the manifest unchanged", async () => {
  const f = await fixture();
  try {
    const manifest = await f.store.freeze(input, f.config, f.resolver, [f.profile]);
    expect(await f.store.readRuntime(input.requestId)).toBeNull();
    await NodeFSP.writeFile(NodePath.join(f.root, "runtime-next.tar"), "next artifact");
    const next = {
      path: NodePath.join(f.root, "runtime-next.tar"),
      sha256: provisionDigest("next artifact"),
      revision: "d".repeat(40),
      entrypoint: "dist/bin.mjs",
      runtimeExecutable: "node",
    };
    const recorded = await f.store.setRuntime(input.requestId, next);
    await NodeFSP.writeFile(NodePath.join(f.root, "runtime-next.tar"), "changed after");
    expect(recorded).toEqual({
      ...next,
      path: NodePath.join(f.root, "provisioning", `${next.sha256}.tar`),
    });
    expect(await NodeFSP.readFile(recorded.path, "utf8")).toBe("next artifact");
    expect(await makeProvisionPreparationStore(f.root).readRuntime(input.requestId)).toEqual(
      recorded,
    );
    expect(await f.store.load(input.requestId)).toEqual(manifest);
    await expect(
      f.store.setRuntime(input.requestId, { ...next, sha256: "0".repeat(64) }),
    ).rejects.toThrow("content hash");
    expect(await f.store.readRuntime(input.requestId)).toEqual(recorded);
  } finally {
    await f.cleanup();
  }
});

it("offers each cloud platform only when its runtime and defaults are configured", () => {
  const runtime = {
    path: "/runtime.tar",
    sha256: "a".repeat(64),
    revision: "c".repeat(40),
    entrypoint: "dist/bin.mjs",
    runtimeExecutable: "node",
  };
  const configWith = (provisioning: EnvironmentControlConfig["provisioning"]) => ({
    targets: [],
    e2bApiKey: "fixture",
    broker: { sandboxId: "broker", metadata: {}, url: "https://fixture.invalid", ingressKey: "k" },
    ...(provisioning ? { provisioning } : {}),
  });

  expect(provisionProviders(configWith(undefined))).toEqual([]);
  expect(
    provisionProviders(configWith({ templateId: "t3", runtimeArtifacts: { linux: runtime } })),
  ).toEqual(["e2b"]);
  expect(
    provisionProviders(
      configWith({
        templateId: "t3",
        runtimeArtifacts: { linux: runtime },
        namespace: { size: "m" },
      }),
    ),
  ).toEqual(["e2b"]);
  expect(provisionProviders(configWith({ runtimeArtifacts: { linux: runtime } }))).toEqual([]);
  expect(provisionProviders(configWith({ runtimeArtifacts: { macos: runtime } }))).toEqual([]);
  expect(
    provisionProviders(
      configWith({ runtimeArtifacts: { macos: runtime }, namespace: { size: "m" } }),
    ),
  ).toEqual(["namespace"]);
  expect(
    provisionProviders(
      configWith({
        templateId: "t3",
        runtimeArtifacts: { linux: runtime, macos: runtime },
        namespace: { size: "m" },
      }),
    ),
  ).toEqual(["e2b", "namespace"]);
  const modal = { imageId: "im-1" };
  expect(
    provisionProviders(
      configWith({ templateId: "t3", runtimeArtifacts: { linux: runtime }, modal }),
    ),
  ).toEqual(["e2b"]);
  expect(
    provisionProviders({
      ...configWith({ runtimeArtifacts: { linux: runtime }, modal }),
      modalTokenId: "ak-1",
      modalTokenSecret: "as-1",
    }),
  ).toEqual(["modal"]);
});

it("freezes a Modal chat on the E2B box's root and setup, with the configured image and sizing", async () => {
  const f = await fixture();
  try {
    const config = {
      ...f.config,
      modalTokenId: "ak-1",
      modalTokenSecret: "as-1",
      provisioning: {
        ...f.config.provisioning,
        modal: { imageId: "im-1", cpu: 4, memoryMiB: 16_384 },
        repositories: [
          { repository: "example/repo", e2b: { prepareCommands: ["npm ci"], warm: true } },
        ],
      },
    };
    const manifest = await f.store.freeze(
      decodeProvisionInput({ ...input, provider: "modal", repository: "example/repo" }),
      config,
      f.resolver,
      [f.profile],
      async () => {
        throw new Error("a Modal chat never starts from a warm E2B base");
      },
    );
    expect([
      manifest.request,
      manifest.preparation.root,
      manifest.preparation.artifact.archivePath,
      manifest.preparation.prepareCommands,
      manifest.warmKey,
    ]).toEqual([
      expect.objectContaining({
        provider: "modal",
        app: "t3-cloud-chats",
        imageId: "im-1",
        sizing: { cpu: 4, cpuLimit: 8, memoryMiB: 16_384, memoryLimitMiB: 32_768 },
      }),
      "/home/user/.t3-provision",
      `/tmp/t3-runtime-${manifest.preparation.artifact.sha256}.tar`,
      ["npm ci"],
      undefined,
    ]);
    await expect(
      makeProvisionPreparationStore(f.root + "-unconfigured").freeze(
        decodeProvisionInput({ ...input, provider: "modal" }),
        f.config,
        f.resolver,
        [f.profile],
      ),
    ).rejects.toThrow("Configure Modal credentials");
  } finally {
    await NodeFSP.rm(f.root + "-unconfigured", { recursive: true, force: true });
    await f.cleanup();
  }
});

function warmConfig(
  config: EnvironmentControlConfig,
  prepareCommands = ["npm ci"],
  flags: { warm?: boolean } = { warm: true },
) {
  return {
    ...config,
    provisioning: {
      ...config.provisioning!,
      repositories: [{ repository: "example/repo", e2b: { prepareCommands, ...flags } }],
    },
  };
}

it("starts a chat from its repository's warm base when one fits, and cold otherwise", async () => {
  const f = await fixture();
  try {
    const config = warmConfig(f.config);
    const key = await warmBaseKey(config, "example/repo", f.resolver);
    const asked: Array<[string, string]> = [];
    const warm = await f.store.freeze(input, config, f.resolver, [f.profile], async (...args) => {
      asked.push(args);
      return "warm-snapshot";
    });
    const cold = await makeProvisionPreparationStore(f.root + "-cold").freeze(
      input,
      config,
      f.resolver,
      [f.profile],
      async () => null,
    );
    const unwarmed = await makeProvisionPreparationStore(f.root + "-unwarmed").freeze(
      input,
      f.config,
      f.resolver,
      [f.profile],
      async () => "warm-snapshot",
    );
    expect(asked).toEqual([["example/repo", key]]);
    expect(
      [warm, cold, unwarmed].map((manifest) => [
        manifest.request.provider === "e2b" ? manifest.request.strategy : null,
        manifest.request.provider === "e2b" ? manifest.request.templateId : null,
        manifest.warmKey === key,
        manifest.preparation.root,
      ]),
    ).toEqual([
      ["direct", "warm-snapshot", true, "/home/user/.t3-provision"],
      ["fork", "canonical-template", true, "/home/user/.t3-provision"],
      ["fork", "canonical-template", false, "/home/user/.t3-provision"],
    ]);
    expect(unwarmed.warmKey).toBeUndefined();
  } finally {
    for (const suffix of ["-cold", "-unwarmed"])
      await NodeFSP.rm(f.root + suffix, { recursive: true, force: true });
    await f.cleanup();
  }
});

it("keys a warm base on what its disk holds, not on the credentials a chat brings", async () => {
  const f = await fixture();
  try {
    const config = warmConfig(f.config);
    const linux = config.provisioning.runtimeArtifacts!.linux!;
    const base = await warmBaseKey(config, "example/repo", f.resolver);
    const variants = [
      warmConfig(f.config, ["npm ci", "make"]),
      {
        ...config,
        provisioning: {
          ...config.provisioning,
          runtimeArtifacts: { linux: { ...linux, sha256: provisionDigest("next build") } },
        },
      },
      {
        ...config,
        provisioning: {
          ...config.provisioning,
          homeFiles: [{ source: NodePath.join(f.root, ".codex/auth.json"), destination: ".x" }],
        },
      },
    ];
    const keys = [];
    for (const variant of variants)
      keys.push(await warmBaseKey(variant, "example/repo", f.resolver));
    keys.push(await warmBaseKey(config, "Example/Repo", f.resolver));
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    expect(keys.map((key) => key === base)).toEqual([false, false, true, true]);
    expect([
      await warmBaseKey(f.config, "example/repo", f.resolver),
      await warmBaseKey(warmConfig(f.config, ["npm ci"], {}), "example/repo", f.resolver),
      await warmBaseKey(
        warmConfig(f.config, ["npm ci"], { warm: false }),
        "example/repo",
        f.resolver,
      ),
      await warmBaseKey(
        { ...config, provisioning: { ...config.provisioning, warmBaseRefreshHours: 0 } },
        "example/repo",
        f.resolver,
      ),
    ]).toEqual([null, null, null, null]);
  } finally {
    await f.cleanup();
  }
});

function spareConfig(config: EnvironmentControlConfig, namespace: object = { spare: true }) {
  return {
    ...config,
    namespaceToken,
    provisioning: {
      ...config.provisioning!,
      namespace: { size: "m", prepareCommands: ["make setup"] },
      repositories: [{ repository: "example/repo", namespace }],
    },
  };
}
const SPARE = ProvisionRequestId.make("0d1e2f30-4a5b-4c6d-8e7f-a0b1c2d3e4f5");

it("runs a chat that claims a spare on the spare's Devbox and root, and cold when it loses the claim", async () => {
  const f = await fixture();
  try {
    const config = spareConfig(f.config);
    const key = await spareKey(config, "example/repo");
    const chat = decodeProvisionInput({ ...input, provider: "namespace" });
    const asked: unknown[] = [];
    const spares = (won: boolean) => ({
      select: async (...args: [string, string]) => {
        asked.push(args);
        return SPARE;
      },
      claim: async (...args: [string, string]) => {
        asked.push(args);
        return won;
      },
    });
    const claimed = await f.store.freeze(
      chat,
      config,
      f.resolver,
      [f.profile],
      undefined,
      spares(true),
    );
    const lost = await makeProvisionPreparationStore(f.root + "-lost").freeze(
      chat,
      config,
      f.resolver,
      [f.profile],
      undefined,
      spares(false),
    );
    expect(asked).toEqual([
      ["example/repo", key],
      [SPARE, chat.requestId],
      ["example/repo", key],
      [SPARE, chat.requestId],
    ]);
    expect(
      [claimed, lost].map((manifest) => [
        manifest.request.provider === "namespace" ? manifest.request.devboxName : null,
        manifest.preparation.root,
        manifest.warmKey === key,
      ]),
    ).toEqual([
      [`t3-${SPARE}`, `/Volumes/devbox/t3-provision/${SPARE}`, true],
      [undefined, `/Volumes/devbox/t3-provision/${chat.requestId}`, true],
    ]);
    const settings = claimed.preparation.files.find(
      (file) => file.destination === ".t3/userdata/settings.json",
    );
    expect(
      JSON.parse(Buffer.from(settings?.contentsBase64 ?? "", "base64").toString()).providerInstances
        .codex.config.homePath,
    ).toBe(`/Volumes/devbox/t3-provision/${SPARE}/home/.codex`);
  } finally {
    await NodeFSP.rm(f.root + "-lost", { recursive: true, force: true });
    await f.cleanup();
  }
});

it("freezes a repository on the instance engine at the cache volume's one root, without a spare", async () => {
  const f = await fixture();
  try {
    const config = spareConfig(f.config, {
      spare: true,
      engine: "instance",
      derivedHomePaths: [".local/share/mind-python"],
    });
    const chat = decodeProvisionInput({ ...input, provider: "namespace" });
    const asked: unknown[] = [];
    const manifest = await f.store.freeze(chat, config, f.resolver, [f.profile], undefined, {
      select: async (...args: [string, string]) => {
        asked.push(args);
        return SPARE;
      },
      claim: async () => true,
    });
    expect(asked, "an instance-engine chat never claims a Devbox spare").toEqual([]);
    expect([
      manifest.request.provider === "namespace" ? manifest.request.engine : null,
      manifest.preparation.root,
      manifest.preparation.artifact.archivePath,
      manifest.warmKey,
      manifest.derivedHomePaths,
    ]).toEqual([
      "instance",
      "/Volumes/t3/root",
      `/Volumes/t3/t3-runtime-${manifest.preparation.artifact.sha256}.tar`,
      undefined,
      [".local/share/mind-python"],
    ]);
    const other = await makeProvisionPreparationStore(f.root + "-devbox").freeze(
      decodeProvisionInput({ ...input, provider: "namespace", requestId: SPARE }),
      spareConfig(f.config, { engine: "devbox" }),
      f.resolver,
      [f.profile],
    );
    expect([
      other.request.provider === "namespace" ? other.request.engine : null,
      other.preparation.root,
    ]).toEqual([undefined, `/Volumes/devbox/t3-provision/${SPARE}`]);
  } finally {
    await NodeFSP.rm(f.root + "-devbox", { recursive: true, force: true });
    await f.cleanup();
  }
});

it("freezes every prepare command for a chat and only the foreground ones for a template builder", async () => {
  const f = await fixture();
  try {
    const serve = "make serve &";
    const marked = ["make setup", { command: "make serve", background: true }];
    const started = '{ make serve\n} >> "$T3CODE_HOME/background-commands.log" 2>&1 < /dev/null &';
    const frozen = await Promise.all(
      (
        [
          ["instance", marked],
          ["instance", ["make setup", serve]],
          ["devbox", marked],
        ] as const
      ).map(([engine, prepareCommands], index) =>
        makeProvisionPreparationStore(`${f.root}-${index}`).freeze(
          decodeProvisionInput({ ...input, provider: "namespace" }),
          spareConfig(f.config, { engine, prepareCommands }),
          f.resolver,
          [f.profile],
        ),
      ),
    );
    expect(
      frozen.map((manifest) => [
        manifest.preparation.prepareCommands,
        manifest.buildPrepareCommands,
      ]),
    ).toEqual([
      [["make setup", started], ["make setup"]],
      [["make setup", serve], undefined],
      [["make setup", started], undefined],
    ]);
    const config = spareConfig(f.config, { engine: "instance", prepareCommands: marked });
    const current = currentMacTemplate(config, "example/repo");
    expect(current, "a chat frozen now builds the current template").toEqual(
      frozenMacTemplate(frozen[0]!, null),
    );
    expect(
      frozenMacTemplate(frozen[1]!, null).key,
      "a chat frozen before the marker builds another",
    ).not.toBe(current?.key);
    const repinned = {
      ...config,
      provisioning: {
        ...config.provisioning,
        runtimeArtifacts: {
          ...config.provisioning.runtimeArtifacts,
          macos: { ...config.provisioning.runtimeArtifacts!.macos!, sha256: "f".repeat(64) },
        },
      },
    };
    expect(currentMacTemplate(repinned, "example/repo")?.runtimeSha256).toBe("f".repeat(64));
  } finally {
    for (const index of [0, 1, 2])
      await NodeFSP.rm(`${f.root}-${index}`, { recursive: true, force: true });
    await f.cleanup();
  }
});

it("keeps a spare only for a repository that opts in, keyed on the machine and what its disk holds", async () => {
  const f = await fixture();
  try {
    const config = spareConfig(f.config);
    const base = await spareKey(config, "example/repo");
    const provisioning = config.provisioning;
    const variants = [
      {
        ...config,
        provisioning: { ...provisioning, namespace: { ...provisioning.namespace, size: "l" } },
      },
      spareConfig(f.config, { spare: true, prepareCommands: ["make other"] }),
      spareConfig(f.config, {
        spare: true,
        artifacts: [{ path: "seed.tar", destination: ".t3/seed.tar", sha256: "f".repeat(64) }],
      }),
      {
        ...config,
        provisioning: {
          ...provisioning,
          homeFiles: [{ source: NodePath.join(f.root, ".codex/auth.json"), destination: ".x" }],
        },
      },
    ];
    const keys = [];
    for (const variant of variants) keys.push(await spareKey(variant, "example/repo"));
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    expect(keys.map((key) => key === base)).toEqual([false, false, false, true]);
    expect([
      await spareKey(spareConfig(f.config, {}), "example/repo"),
      await spareKey(config, "example/other"),
      await spareKey(
        { ...config, provisioning: { ...provisioning, warmBaseRefreshHours: 0 } },
        "example/repo",
      ),
    ]).toEqual([null, null, null]);
  } finally {
    await f.cleanup();
  }
});

/** A repository entry that names its own workspace file, beside a global one it overrides. */
async function scopedFilesConfig(f: Awaited<ReturnType<typeof fixture>>) {
  const globalSource = NodePath.join(f.root, "global.env");
  const repositorySource = NodePath.join(f.root, "repository.env");
  await NodeFSP.writeFile(globalSource, "GLOBAL=1");
  await NodeFSP.writeFile(repositorySource, "SECRET=1");
  const config = {
    ...f.config,
    namespaceToken,
    provisioning: {
      ...f.config.provisioning!,
      namespace: { size: "m", prepareCommands: ["make setup"] },
      workspaceFiles: [{ source: globalSource, destination: "global.env" }],
      repositories: [
        {
          repository: "example/repo",
          workspaceFiles: [{ source: repositorySource, destination: "api/.env" }],
          e2b: { prepareCommands: ["npm ci"], warm: true },
          namespace: { spare: true },
        },
      ],
    },
  };
  return { config, globalSource, repositorySource };
}

it("installs a repository entry's workspace files in place of the global ones, in chats and base builds alike", async () => {
  const f = await fixture();
  try {
    const { config } = await scopedFilesConfig(f);
    const workspaceFiles = async (repository: string) =>
      (
        await makeProvisionPreparationStore(NodePath.join(f.root, repository)).freeze(
          { ...input, repository },
          config,
          f.resolver,
          [f.profile],
        )
      ).preparation.files.flatMap((item) =>
        item.scope === "workspace"
          ? [[item.destination, Buffer.from(item.contentsBase64, "base64").toString()]]
          : [],
      );
    expect([await workspaceFiles("example/repo"), await workspaceFiles("example/other")]).toEqual([
      [
        [".repair/evidence.txt", "evidence"],
        ["api/.env", "SECRET=1"],
      ],
      [
        [".repair/evidence.txt", "evidence"],
        ["global.env", "GLOBAL=1"],
      ],
    ]);
  } finally {
    await f.cleanup();
  }
});

it("keys a repository's warm base and spare on its entry's workspace files, not the global ones it overrides", async () => {
  const f = await fixture();
  try {
    const { config, globalSource, repositorySource } = await scopedFilesConfig(f);
    const keys = async () => [
      await warmBaseKey(config, "example/repo", f.resolver),
      await spareKey(config, "example/repo"),
    ];
    const base = await keys();
    await NodeFSP.writeFile(globalSource, "GLOBAL=2");
    const globalChanged = await keys();
    await NodeFSP.writeFile(repositorySource, "SECRET=2");
    const repositoryChanged = await keys();
    expect(base.every((key) => key !== null)).toBe(true);
    expect(
      [globalChanged, repositoryChanged].map((next) => next.map((key, i) => key === base[i])),
    ).toEqual([
      [true, true],
      [false, false],
    ]);
  } finally {
    await f.cleanup();
  }
});

it("hands a chat frozen earlier the setup the manager is configured with now, without agent logins", async () => {
  const f = await fixture();
  try {
    const configured = (
      prepareCommands: Array<string>,
      shellEnvironment: Array<{ name: string; source: string }> = [],
    ) => ({
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        repositories: [{ repository: "example/repo", e2b: { prepareCommands } }],
        shellEnvironment,
      },
    });
    const manifest = await f.store.freeze(input, configured(["node prepare.mjs"]), f.resolver, [
      f.profile,
    ]);
    await NodeFSP.writeFile(NodePath.join(f.root, "bedrock-url"), "https://auth.example\n");
    await NodeFSP.writeFile(NodePath.join(f.root, "anthropic-key"), "anthropic-api-key\n");
    const current = await withCurrentSetup(
      configured(
        ["node --env-file-if-exists=.env prepare.mjs"],
        [
          { name: "MIND_BEDROCK_AUTH_URL", source: NodePath.join(f.root, "bedrock-url") },
          { name: "ANTHROPIC_API_KEY", source: NodePath.join(f.root, "anthropic-key") },
        ],
      ),
      manifest,
    );
    expect([current.preparation.prepareCommands, current.setup]).toEqual([
      ["node prepare.mjs"],
      {
        commands: ["node --env-file-if-exists=.env prepare.mjs"],
        environment: [{ name: "MIND_BEDROCK_AUTH_URL", value: "https://auth.example" }],
      },
    ]);
  } finally {
    await f.cleanup();
  }
});

it("starts an E2B chat's services without waiting, and gives its copies only those, as written", async () => {
  const f = await fixture();
  try {
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        repositories: [
          {
            repository: "example/repo",
            e2b: {
              prepareCommands: [
                "node prepare.mjs",
                { command: "bash backend.sh install", background: false },
                { command: "bash backend.sh start", background: true },
              ],
            },
          },
        ],
      },
    };
    const manifest = await withCurrentSetup(
      config,
      await f.store.freeze(input, config, f.resolver, [f.profile]),
    );
    expect([
      manifest.setup?.commands,
      serviceCommands(config, "https://github.com/Example/Repo.git"),
      serviceCommands(config, "example/other"),
      serviceCommands(config, null),
    ]).toEqual([
      [
        "node prepare.mjs",
        "bash backend.sh install",
        '{ bash backend.sh start\n} >> "$T3CODE_HOME/background-commands.log" 2>&1 < /dev/null &',
      ],
      ["bash backend.sh start"],
      [],
      [],
    ]);
  } finally {
    await f.cleanup();
  }
});

it("hands a chat frozen earlier its current setup without a variable whose source is gone", async () => {
  const f = await fixture();
  try {
    const config = {
      ...f.config,
      provisioning: {
        ...f.config.provisioning!,
        repositories: [
          { repository: "example/repo", e2b: { prepareCommands: ["node prepare.mjs"] } },
        ],
      },
    };
    const manifest = await f.store.freeze(input, config, f.resolver, [f.profile]);
    await NodeFSP.writeFile(NodePath.join(f.root, "bedrock-url"), "https://auth.example\n");
    const current = await withCurrentSetup(
      {
        ...config,
        provisioning: {
          ...config.provisioning,
          shellEnvironment: [
            { name: "MIND_BEDROCK_AUTH_URL", source: NodePath.join(f.root, "bedrock-url") },
            { name: "MIND_KEY", source: NodePath.join(f.root, "gone") },
          ],
        },
      },
      manifest,
    );
    expect(current.setup).toEqual({
      commands: ["node prepare.mjs"],
      environment: [{ name: "MIND_BEDROCK_AUTH_URL", value: "https://auth.example" }],
      unreadable: ["MIND_KEY"],
    });
  } finally {
    await f.cleanup();
  }
});
