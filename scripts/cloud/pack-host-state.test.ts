// oxlint-disable effecttsgo/node-builtin-import -- packs real files and unpacks the real tarball.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  packHostState,
  retireCarriedCodexLogins,
  writeSeedArchive,
  type HostConfig,
} from "./pack-host-state.ts";

const fixture = async (
  {
    skills,
    homeFiles,
    workspaceFiles,
    githubToken,
    ...extra
  }: Pick<HostConfig, "namespaceToken" | "modalTokenId" | "modalTokenSecret"> &
    Pick<
      NonNullable<HostConfig["provisioning"]>,
      "skills" | "homeFiles" | "workspaceFiles" | "githubToken"
    > = {},
  namespaceSession?: string,
  namespaceFederated?: boolean,
) => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pack-host-state-"));
  const write = async (path: string, data: string) => {
    await NodeFSP.mkdir(NodePath.dirname(NodePath.join(home, path)), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(home, path), data);
  };
  await write(
    ".codex/auth.json",
    '{"tokens":{"id_token":"eyJ.id.sig","access_token":"eyJ.access.sig","refresh_token":"rt_live","account_id":"acct-1"},"last_refresh":"2026-09-18T14:34:00Z"}',
  );
  await write("secrets/github.bin", "gh-secret");
  await write("plugins/review-skills/review/SKILL.md", "# Review\n");
  await write("cursor/pstack/skills/why/SKILL.md", "cursor why\n");
  await write("claude/pstack/skills/why/SKILL.md", "claude why\n");
  await write("provisioning/prepare-megpt-ios.sh", "echo prepare\n");
  await write("provisioning/api.env", "API_KEY=fixture\n");
  await write(".claude/.credentials.json", '{"token":"claude"}');
  await write(".claude.json", '{"oauthAccount":{"emailAddress":"work@example.com"}}');
  await write("gitconfig", "[user]\n");
  if (namespaceSession !== undefined) await write("ns/token.json", namespaceSession);
  const packed = await packHostState({
    config: {
      e2bApiKey: "e2b-key",
      ...extra,
      provisioning: {
        templateId: "t3-common",
        runtimeArtifacts: {
          macos: {
            path: NodePath.join(home, "runtime-macos.tar.gz"),
            sha256: "0".repeat(64),
            revision: "1".repeat(40),
            entrypoint: "dist/bin.mjs",
            runtimeExecutable: "node",
            install: "npm",
          },
        },
        egressAllow: ["registry.npmjs.org"],
        namespace: { size: "m" },
        modal: { imageId: "im-fixture", environment: "t3-sandboxes" },
        repositories: [
          {
            repository: "acme/ios",
            workspaceFiles: [{ source: NodePath.join(home, "ios.env"), destination: ".env" }],
            namespace: { prepareCommands: ["pod install"] },
          },
          { repository: "acme/web", e2b: { prepareCommands: ["npm ci"], warm: true } },
        ],
        claudeOAuthTokens: { claude_work: "sk-ant-oat01-work" },
        shellEnvironment: [{ name: "GH_TOKEN", source: NodePath.join(home, "secrets/github.bin") }],
        ...(githubToken ? { githubToken } : {}),
        ...(homeFiles
          ? {
              homeFiles: homeFiles.map((file) => ({
                ...file,
                source: NodePath.join(home, file.source),
              })),
            }
          : {}),
        ...(workspaceFiles
          ? {
              workspaceFiles: workspaceFiles.map((file) => ({
                ...file,
                source: NodePath.join(home, file.source),
              })),
            }
          : {}),
        skills: skills?.map((skill) => ({
          ...skill,
          source: NodePath.join(home, skill.source),
        })) ?? [{ source: NodePath.join(home, "plugins/review-skills"), name: "review" }],
      },
    },
    settings: {
      providerInstances: {
        codex: { driver: "codex", enabled: true },
        claude_work: { driver: "claudeAgent", displayName: "Claude · work" },
      },
    },
    host: { homedir: home, stateDir: NodePath.join(home, ".t3/userdata") },
    baseDir: "/data/t3",
    skillsDir: "/data/t3/skills",
    namespaceSession:
      namespaceSession === undefined ? undefined : NodePath.join(home, "ns/token.json"),
    namespaceFederated,
  });
  return { home, packed };
};

const extractSeed = async (home: string, state: Awaited<ReturnType<typeof packHostState>>) => {
  const output = NodePath.join(home, "seed.tgz");
  await writeSeedArchive({
    state,
    baseDir: "/data/t3",
    output,
    broker: {
      sandboxId: "none",
      metadata: { purpose: "t3-environment", account: "aws-host" },
      url: "https://host.example",
      ingressKey: "ingress-test",
    },
  });
  const extracted = NodePath.join(home, "extracted");
  await NodeFSP.mkdir(extracted);
  NodeChildProcess.execFileSync("tar", ["-xzf", output, "-C", extracted]);
  return extracted;
};

describe("packHostState", () => {
  it("places every file and config path under the base dir, leaving Namespace without a token", async () => {
    const { home, packed } = await fixture();
    try {
      assert.deepEqual(packed.accounts, ["codex", "claude_work"]);
      assert.deepEqual(
        packed.files.map((file) => [file.path, String(file.data)]),
        [
          [
            "/data/t3/userdata/settings.json",
            JSON.stringify({
              enableProviderUpdateChecks: false,
              providerInstances: {
                codex: {
                  driver: "codex",
                  enabled: true,
                  config: { homePath: "/data/t3/codex-homes/codex" },
                },
                claude_work: {
                  driver: "claudeAgent",
                  displayName: "Claude · work",
                  enabled: true,
                  environment: [
                    {
                      name: "CLAUDE_CODE_OAUTH_TOKEN",
                      value: "sk-ant-oat01-work",
                      sensitive: true,
                    },
                  ],
                  // Read from the local login, since the host's token cannot name it.
                  config: { accountEmail: "work@example.com" },
                },
              },
            }),
          ],
          [
            "/data/t3/codex-homes/codex/auth.json",
            `{
  "tokens": {
    "id_token": "eyJ.id.sig",
    "access_token": "eyJ.access.sig",
    "refresh_token": "t3-copy-cannot-refresh",
    "account_id": "acct-1"
  },
  "last_refresh": "2026-09-18T14:34:00Z"
}`,
          ],
          ["/data/t3/shell-environment/GH_TOKEN", "gh-secret"],
        ],
      );
      assert.deepEqual(packed.config, {
        e2bApiKey: "e2b-key",
        targets: [],
        provisioning: {
          templateId: "t3-common",
          egressAllow: ["registry.npmjs.org"],
          shellEnvironment: [{ name: "GH_TOKEN", source: "/data/t3/shell-environment/GH_TOKEN" }],
          skills: [{ source: "/data/t3/skills/0/review-skills", name: "review" }],
          repositories: [
            { repository: "acme/web", e2b: { prepareCommands: ["npm ci"], warm: true } },
          ],
        },
      });
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("carries Namespace settings with a namespaceToken, but no runtime artifact", async () => {
    const { home, packed } = await fixture({ namespaceToken: "nsc-token" });
    try {
      assert.deepEqual(packed.config, {
        e2bApiKey: "e2b-key",
        namespaceToken: "nsc-token",
        targets: [],
        provisioning: {
          templateId: "t3-common",
          egressAllow: ["registry.npmjs.org"],
          shellEnvironment: [{ name: "GH_TOKEN", source: "/data/t3/shell-environment/GH_TOKEN" }],
          skills: [{ source: "/data/t3/skills/0/review-skills", name: "review" }],
          namespace: { size: "m" },
          repositories: [
            { repository: "acme/ios", namespace: { prepareCommands: ["pod install"] } },
            { repository: "acme/web", e2b: { prepareCommands: ["npm ci"], warm: true } },
          ],
        },
      });
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("carries Modal settings only with both Modal token halves", async () => {
    const { home, packed } = await fixture({
      modalTokenId: "ak-modal",
      modalTokenSecret: "as-modal",
    });
    const half = await fixture({ modalTokenId: "ak-modal" });
    try {
      assert.equal(packed.config.modalTokenId, "ak-modal");
      assert.equal(packed.config.modalTokenSecret, "as-modal");
      assert.deepEqual(packed.config.provisioning.modal, {
        imageId: "im-fixture",
        environment: "t3-sandboxes",
      });
      assert.isUndefined(half.packed.config.modalTokenId);
      assert.isUndefined(half.packed.config.provisioning.modal);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
      await NodeFSP.rm(half.home, { recursive: true, force: true });
    }
  });

  it("carries a Namespace login session as a private ns/token.json with Namespace settings", async () => {
    const { home, packed } = await fixture(
      {},
      '{"session_token":"st_test","bearer_token":"nsct_stale"}',
    );
    try {
      assert.deepEqual(packed.files.at(-1), {
        path: "/data/t3/ns/token.json",
        data: '{"session_token":"st_test"}',
      });
      assert.deepEqual(packed.config, {
        e2bApiKey: "e2b-key",
        targets: [],
        provisioning: {
          templateId: "t3-common",
          egressAllow: ["registry.npmjs.org"],
          shellEnvironment: [{ name: "GH_TOKEN", source: "/data/t3/shell-environment/GH_TOKEN" }],
          skills: [{ source: "/data/t3/skills/0/review-skills", name: "review" }],
          namespace: { size: "m" },
          repositories: [
            { repository: "acme/ios", namespace: { prepareCommands: ["pod install"] } },
            { repository: "acme/web", e2b: { prepareCommands: ["npm ci"], warm: true } },
          ],
        },
      });
      const extracted = await extractSeed(home, packed);
      const token = NodePath.join(extracted, "ns/token.json");
      assert.equal(await NodeFSP.readFile(token, "utf8"), '{"session_token":"st_test"}');
      assert.equal((await NodeFSP.stat(token)).mode & 0o777, 0o600);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("carries Namespace settings with no credential for a federated host", async () => {
    const { home, packed } = await fixture({}, undefined, true);
    try {
      assert.isFalse(packed.files.some((file) => file.path.endsWith("/ns/token.json")));
      assert.isUndefined(packed.config.namespaceToken);
      assert.deepEqual(packed.config.provisioning.namespace, { size: "m" });
      assert.deepEqual(packed.config.provisioning.repositories, [
        { repository: "acme/ios", namespace: { prepareCommands: ["pod install"] } },
        { repository: "acme/web", e2b: { prepareCommands: ["npm ci"], warm: true } },
      ]);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
    // A packed credential would shadow or replace the host's own token file.
    const conflict = await fixture({ namespaceToken: "nsc-token" }, undefined, true).then(
      () => "resolved",
      (error: Error) => error.message,
    );
    assert.include(conflict, "--namespace-federated");
  });

  it("rejects a Namespace session file without quoting it", async () => {
    const rejection = async (contents: string) => {
      try {
        await fixture({}, contents);
        return "resolved";
      } catch (error) {
        return (error as Error).message.replace(/^.*\/ns\/token\.json/, "<file>");
      }
    };
    assert.equal(await rejection("st_secret"), "<file> is not a Namespace token.json");
    assert.equal(
      await rejection('{"bearer_token":"nsct_secret"}'),
      "<file> has no session_token; run `nsc login`",
    );
  });

  it("keeps each skill bundle's agent filter and a separate directory for same-named sources", async () => {
    const { home, packed } = await fixture({
      skills: [
        { source: "cursor/pstack/skills", agents: ["cursor"] },
        { source: "claude/pstack/skills", agents: ["claudeAgent", "codex"] },
      ],
    });
    try {
      assert.deepEqual(packed.config.provisioning.skills, [
        { source: "/data/t3/skills/0/skills", agents: ["cursor"] },
        { source: "/data/t3/skills/1/skills", agents: ["claudeAgent", "codex"] },
      ]);
      const extracted = await extractSeed(home, packed);
      assert.deepEqual(
        await Promise.all(
          ["skills/0/skills/why/SKILL.md", "skills/1/skills/why/SKILL.md"].map((path) =>
            NodeFSP.readFile(NodePath.join(extracted, path), "utf8"),
          ),
        ),
        ["cursor why\n", "claude why\n"],
      );
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("carries a url bundle as its url, outside the seed-owned skills tree", async () => {
    const url = "https://example.com/pstack-cursor.tar.gz";
    const { home, packed } = await fixture({
      skills: [
        { source: "not-on-this-mac/skills", url, agents: ["cursor"] },
        { source: "claude/pstack/skills", agents: ["claudeAgent", "codex"] },
      ],
    });
    try {
      assert.deepEqual(packed.config.provisioning.skills, [
        { source: "/data/t3/skill-bundles/0/skills", url, agents: ["cursor"] },
        { source: "/data/t3/skills/1/skills", agents: ["claudeAgent", "codex"] },
      ]);
      assert.deepEqual(
        packed.skills.map((skill) => skill.directory),
        ["/data/t3/skills/1"],
      );
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("carries configured home and workspace files, leaving account logins to the host", async () => {
    const { home, packed } = await fixture({
      homeFiles: [
        { source: "provisioning/prepare-megpt-ios.sh", destination: ".t3/prepare-megpt-ios.sh" },
        { source: ".claude/.credentials.json", destination: ".claude/.credentials.json" },
      ],
      workspaceFiles: [{ source: "provisioning/api.env", destination: "aura-hono-api/.env" }],
    });
    try {
      assert.deepEqual(packed.config.provisioning.homeFiles, [
        { source: "/data/t3/home-files/0", destination: ".t3/prepare-megpt-ios.sh" },
      ]);
      assert.deepEqual(packed.config.provisioning.workspaceFiles, [
        { source: "/data/t3/workspace-files/0", destination: "aura-hono-api/.env" },
      ]);
      assert.deepEqual(
        packed.skipped.filter(({ id }) => id.startsWith("homeFiles")),
        [
          {
            id: "homeFiles .claude/.credentials.json",
            reason: "the host installs each account's own login",
          },
        ],
      );
      const extracted = await extractSeed(home, packed);
      assert.deepEqual(
        await Promise.all(
          ["home-files/0", "workspace-files/0"].map((path) =>
            NodeFSP.readFile(NodePath.join(extracted, path), "utf8"),
          ),
        ),
        ["echo prepare\n", "API_KEY=fixture\n"],
      );
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("refuses a configured file it cannot read or that provisioning also writes", async () => {
    const rejection = (options: Parameters<typeof fixture>[0]) =>
      fixture(options).then(
        () => "resolved",
        (error: Error) => error.message.replace(/\S*t3-pack-host-state-[^/]+/, "<home>"),
      );
    assert.equal(
      await rejection({ workspaceFiles: [{ source: "missing.env", destination: "api/.env" }] }),
      "workspaceFiles source <home>/missing.env could not be read (ENOENT)",
    );
    assert.equal(
      await rejection({
        githubToken: "gh-token",
        homeFiles: [{ source: "gitconfig", destination: ".gitconfig" }],
      }),
      "homeFiles .gitconfig clashes with the file provisioning writes for githubToken",
    );
  });

  it("carries the host's own Codex login whole and a copy of this machine's otherwise", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pack-host-state-"));
    const write = async (path: string, data: string) => {
      await NodeFSP.mkdir(NodePath.dirname(NodePath.join(home, path)), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(home, path), data);
    };
    const login = (refreshToken: string) =>
      `{"tokens":{"id_token":"eyJ.id.sig","access_token":"eyJ.access.sig","refresh_token":"${refreshToken}","account_id":"acct-1"},"last_refresh":"2026-09-26T10:00:00Z"}`;
    try {
      await write(".codex/auth.json", login("rt_laptop"));
      await write(".codex_uci/auth.json", login("rt_laptop_uci"));
      await write("host-codex/codex/auth.json", login("rt_host"));
      const packed = await packHostState({
        config: { e2bApiKey: "e2b-key", provisioning: { templateId: "t3-common" } },
        settings: {
          providerInstances: {
            codex: { driver: "codex" },
            codex_uci: { driver: "codex", config: { homePath: "~/.codex_uci" } },
          },
        },
        host: { homedir: home, stateDir: NodePath.join(home, ".t3/userdata") },
        baseDir: "/data/t3",
        skillsDir: "/data/t3/skills",
        codexHostLogins: NodePath.join(home, "host-codex"),
      });
      assert.deepEqual(packed.codexLogins, { codex: "host", codex_uci: "copy" });
      const carried = (account: string) =>
        String(
          packed.files.find((file) => file.path === `/data/t3/codex-homes/${account}/auth.json`)
            ?.data,
        );
      assert.equal(carried("codex"), login("rt_host"));
      assert.equal(JSON.parse(carried("codex_uci")).tokens.refresh_token, "t3-copy-cannot-refresh");
      assert.equal(JSON.parse(carried("codex_uci")).tokens.access_token, "eyJ.access.sig");

      const hostLogins = NodePath.join(home, "host-codex");
      assert.deepEqual(
        await retireCarriedCodexLogins({
          directory: hostLogins,
          codexLogins: packed.codexLogins,
          label: "2026-09-27.1",
        }),
        [NodePath.join(hostLogins, "codex/auth.json.packed-2026-09-27.1")],
      );
      assert.deepEqual(await NodeFSP.readdir(NodePath.join(hostLogins, "codex")), [
        "auth.json.packed-2026-09-27.1",
      ]);
      assert.equal(
        await NodeFSP.readFile(
          NodePath.join(hostLogins, "codex/auth.json.packed-2026-09-27.1"),
          "utf8",
        ),
        login("rt_host"),
      );
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("refuses to pack a Codex login it cannot parse rather than carry it raw", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pack-host-state-"));
    try {
      await NodeFSP.mkdir(NodePath.join(home, ".codex"));
      await NodeFSP.writeFile(NodePath.join(home, ".codex/auth.json"), '{"tokens":{"access_tok');
      const packing = packHostState({
        config: { e2bApiKey: "e2b-key", provisioning: { templateId: "t3-common" } },
        settings: { providerInstances: { codex: { driver: "codex" } } },
        host: { homedir: home, stateDir: NodePath.join(home, ".t3/userdata") },
        baseDir: "/data/t3",
        skillsDir: "/data/t3/skills",
      });
      assert.equal(
        await packing.then(
          () => "packed",
          (error: Error) => error.message.replace(home, "<home>"),
        ),
        "<home>/.codex/auth.json is not a Codex login",
      );
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("refuses to pack a host login it cannot parse, leaving it in place", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pack-host-state-"));
    const hostLogin = NodePath.join(home, "host-codex/codex/auth.json");
    try {
      await NodeFSP.mkdir(NodePath.join(home, ".codex"));
      await NodeFSP.writeFile(
        NodePath.join(home, ".codex/auth.json"),
        '{"tokens":{"refresh_token":"rt_laptop"}}',
      );
      await NodeFSP.mkdir(NodePath.dirname(hostLogin), { recursive: true });
      await NodeFSP.writeFile(hostLogin, '{"tokens":{"refresh_tok');
      const packing = packHostState({
        config: { e2bApiKey: "e2b-key", provisioning: { templateId: "t3-common" } },
        settings: { providerInstances: { codex: { driver: "codex" } } },
        host: { homedir: home, stateDir: NodePath.join(home, ".t3/userdata") },
        baseDir: "/data/t3",
        skillsDir: "/data/t3/skills",
        codexHostLogins: NodePath.join(home, "host-codex"),
      });
      assert.equal(
        await packing.then(
          () => "packed",
          (error: Error) => error.message.replace(home, "<home>"),
        ),
        "<home>/host-codex/codex/auth.json is not a Codex login",
      );
      assert.deepEqual(await NodeFSP.readdir(NodePath.dirname(hostLogin)), ["auth.json"]);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("writes a seed tarball rooted at the base dir with private files", async () => {
    const { home, packed } = await fixture();
    try {
      const extracted = await extractSeed(home, packed);
      const entries = (await NodeFSP.readdir(extracted, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => NodePath.relative(extracted, NodePath.join(entry.parentPath, entry.name)))
        .toSorted();
      assert.deepEqual(entries, [
        "codex-homes/codex/auth.json",
        "environment-control.base.json",
        "shell-environment/GH_TOKEN",
        "skills/0/review-skills/review/SKILL.md",
        "userdata/settings.json",
      ]);
      const config = JSON.parse(
        await NodeFSP.readFile(NodePath.join(extracted, "environment-control.base.json"), "utf8"),
      );
      assert.equal(config.broker.url, "https://host.example");
      assert.equal(config.provisioning.runtimeArtifacts, undefined);
      const codexLogin = NodePath.join(extracted, "codex-homes/codex/auth.json");
      assert.equal((await NodeFSP.stat(codexLogin)).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(await NodeFSP.readFile(codexLogin, "utf8")).tokens, {
        id_token: "eyJ.id.sig",
        access_token: "eyJ.access.sig",
        refresh_token: "t3-copy-cannot-refresh",
        account_id: "acct-1",
      });
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });
});
