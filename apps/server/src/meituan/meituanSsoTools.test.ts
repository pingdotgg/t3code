// oxlint-disable effecttsgo/global-date, effecttsgo/node-builtin-import -- Fixed epoch fixtures assert ISO strings and local-time parsing; the inline login test drives real Node files in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  binDirForNodeModules,
  buildAugmentedNodeEnv,
  findModernNodeExecutable,
  resolveMeituanSsoDeps,
  resolveOidcSdkInstallation,
  terminateActiveSsoSubprocesses,
  type MeituanSsoDeps,
  type MeituanSsoFileSystem,
  type SsoCommandInvocation,
  type SsoCommandResult,
} from "./meituanSsoEnv.ts";
import { ssoDoctor, ssoRefresh, ssoStatus, type MeituanSsoContext } from "./meituanSsoTools.ts";

const HOME = "/home/demo";
const NOW_MS = 1_800_000_000_000;
const NOW_SEC = NOW_MS / 1000;
const SDK_PACKAGE = `{"version":"1.4.5"}`;
const MTSSO_TOKEN = `AT_FAKE_TEST_TOKEN_1234567890**mtssoprod**FAKESIG**${Buffer.from(
  "100000001,demo.user,Demo User,demo@example.com",
  "utf8",
).toString("base64")}`;
const REFRESH_TOKEN = "RT_FAKE_TEST_TOKEN_1234567890";
const ATTESTATION = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(
  JSON.stringify({ exp: NOW_SEC + 86_400, sub: "demo.user" }),
  "utf8",
).toString("base64url")}.FAKE_SIGNATURE_1234567890`;
const EXPIRED_ATTESTATION = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(
  JSON.stringify({ exp: NOW_SEC - 3_600, sub: "demo.user" }),
  "utf8",
).toString("base64url")}.FAKE_SIGNATURE_EXPIRED`;

const PLUS_CONFIG = `${HOME}/.config/plus-cli/config.json`;
const TALOS_CONFIG = `${HOME}/.config/talos-cli-nodejs/config.json`;
const TALOS_TOKEN = `${HOME}/.config/talos-cli-nodejs/sso-token.json`;
const MTCURL_LOCAL_CONFIG = `${HOME}/.meituan_local_config.json`;
const MTCURL_SECRETS_DAT = `${HOME}/.meituan_sso/oidc_secrets.machine.dat`;
const CARGO_CONFIG = `${HOME}/Library/Preferences/cargo-cli-nodejs/config.json`;
const ONES2_CONFIG = `${HOME}/Library/Preferences/mep-ones-cli-nodejs/config.json`;
const CATPAW_CONFIG = `${HOME}/.catpaw/sso_config.json`;
const OIDC_ROOT_CONFIG = `${HOME}/.sso-web-oidc-cli-storage/product_f29616e499.json`;
const MTCURL_SDK_PACKAGE = `${HOME}/.local/share/mtcurl-oidc/node_modules/@mtfe/sso-web-oidc-cli/package.json`;
const MTCURL_SDK_NODE_MODULES = `${HOME}/.local/share/mtcurl-oidc/node_modules`;
const MTCURL_NODE = `${HOME}/.local/share/mtcurl-oidc/bin/node`;

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const commandResult = (overrides: Partial<SsoCommandResult> = {}): SsoCommandResult => ({
  exitCode: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  ...overrides,
});

interface VirtualFs {
  readonly fs: MeituanSsoFileSystem;
  readonly setFile: (path: string, content: string) => void;
  readonly setExecutable: (path: string) => void;
}

function virtualFs(
  input: {
    readonly files?: Readonly<Record<string, string>>;
    readonly executables?: ReadonlyArray<string>;
    readonly dirs?: ReadonlyArray<string>;
  } = {},
): VirtualFs {
  const files = new Map(Object.entries(input.files ?? {}));
  const executables = new Set(input.executables ?? []);
  const extraDirs = new Set(input.dirs ?? []);
  const allPaths = () => [...files.keys(), ...executables, ...extraDirs];
  const dirExists = (path: string) =>
    extraDirs.has(path) ||
    allPaths().some((candidate) => candidate.startsWith(path === "/" ? "/" : `${path}/`));
  return {
    fs: {
      exists: (path) => files.has(path) || executables.has(path) || dirExists(path),
      readText: (path) => files.get(path) ?? null,
      readdir: (dir) => {
        const prefix = dir.endsWith("/") ? dir : `${dir}/`;
        const names = new Set<string>();
        for (const candidate of allPaths()) {
          if (!candidate.startsWith(prefix)) continue;
          const first = candidate.slice(prefix.length).split("/")[0];
          if (first) names.add(first);
        }
        return [...names];
      },
      isExecutable: (path) => executables.has(path),
    },
    setFile: (path, content) => {
      files.set(path, content);
    },
    setExecutable: (path) => {
      executables.add(path);
    },
  };
}

function makeContext(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly homeDir?: string;
    readonly platform?: NodeJS.Platform;
    readonly deps?: MeituanSsoDeps;
  } = {},
): MeituanSsoContext {
  return {
    env: options.env ?? {},
    homeDir: options.homeDir ?? HOME,
    platform: options.platform ?? "darwin",
    deps: { now: () => NOW_MS, ...options.deps },
  };
}

const MT_CURL_EXPIRES_LOCAL = "2030-01-02 03:04:05";
const MT_CURL_EXPIRES_EPOCH = Math.floor(new Date(2030, 0, 2, 3, 4, 5).getTime() / 1000);

describe("ssoStatus", () => {
  it("summarizes every credential store without exposing any raw token", async () => {
    const vfs = virtualFs({
      files: {
        [PLUS_CONFIG]: JSON.stringify({
          token: MTSSO_TOKEN,
          refreshToken: REFRESH_TOKEN,
          expiresAt: NOW_SEC + 3600,
          updated_at: NOW_SEC - 100,
          auth_method: "browser_sso",
          environment: "product",
          operator: "demo.user",
        }),
        [TALOS_CONFIG]: JSON.stringify({
          ssoTokens: {
            plus: {
              accessToken: MTSSO_TOKEN,
              refreshToken: REFRESH_TOKEN,
              expiresAt: NOW_SEC - 100,
            },
          },
        }),
        [TALOS_TOKEN]: JSON.stringify({
          access_token: MTSSO_TOKEN,
          refresh_token: REFRESH_TOKEN,
          token_exchange_attestation: ATTESTATION,
          modified_at: NOW_MS - 1000,
        }),
        [MTCURL_LOCAL_CONFIG]: JSON.stringify({ user: { mis: "demo.user" } }),
        [MTCURL_SECRETS_DAT]: "FAKE_CIPHERTEXT_MUST_NOT_BE_READ",
        [CARGO_CONFIG]: JSON.stringify({
          ssoTokens: {
            access_token: MTSSO_TOKEN,
            refresh_token: REFRESH_TOKEN,
            token_exchange_attestation: ATTESTATION,
            modified_at: NOW_MS - 9 * 3600 * 1000,
          },
          operator: "demo.user",
        }),
        [ONES2_CONFIG]: JSON.stringify({
          environment: "test",
          operator: "demo.user",
          accessToken: MTSSO_TOKEN,
          ssoTokenUpdatedAt: NOW_MS - 3600 * 1000,
          refreshToken: REFRESH_TOKEN,
          oidcSession: {
            tokens: { token_exchange_attestation: ATTESTATION },
          },
          mepAccessToken: MTSSO_TOKEN,
          mepTokenUpdatedAt: NOW_MS - 10 * 3600 * 1000,
        }),
        [CATPAW_CONFIG]: JSON.stringify({
          ssoid: MTSSO_TOKEN,
          misId: "demo.user",
          updatedAt: NOW_MS - 3600 * 1000,
        }),
        [OIDC_ROOT_CONFIG]: JSON.stringify({
          access_token: MTSSO_TOKEN,
          refresh_token: REFRESH_TOKEN,
          token_exchange_attestation: ATTESTATION,
          modified_at: NOW_MS - 3600 * 1000,
        }),
      },
      executables: ["/fake/bin/mtcurl"],
    });
    const context = makeContext({
      env: { PATH: "/fake/bin" },
      deps: {
        fs: vfs.fs,
        runCommand: async (input) => {
          if (input.command === "/fake/bin/mtcurl" && input.args.includes("--auth-status")) {
            return commandResult({
              stdout: JSON.stringify({
                environment: "PROD",
                expires_at: MT_CURL_EXPIRES_LOCAL,
                logged_in: true,
                subject_known: true,
              }),
            });
          }
          return commandResult({ exitCode: 1, stderr: "unexpected command" });
        },
      },
    });

    const result = await ssoStatus({}, context);
    const byTarget = Object.fromEntries(result.tools.map((entry) => [entry.target, entry]));
    expect(result.summary).toEqual({
      total: 7,
      valid: 5,
      refreshable: 2,
      expired: 0,
      missing: 0,
      unreadable: 0,
      unknown: 0,
    });
    expect(result.mis).toBe("demo.user");
    expect(byTarget.plus).toMatchObject({
      status: "valid",
      mis: "demo.user",
      expires_at: iso(NOW_SEC + 3600),
      has_refresh_token: true,
      auth_method: "browser_sso",
      environment: "product",
    });
    expect(byTarget.talos).toMatchObject({
      status: "refreshable",
      mis: "demo.user",
      expires_at: iso(NOW_SEC - 100),
      session_expires_at: iso(NOW_SEC + 86_400),
      has_refresh_token: true,
    });
    expect(byTarget.mtcurl).toMatchObject({
      status: "valid",
      mis: "demo.user",
      environment: "PROD",
      logged_in: true,
      expires_at: iso(MT_CURL_EXPIRES_EPOCH),
      remaining_seconds: Math.floor(MT_CURL_EXPIRES_EPOCH - NOW_SEC),
      machine_secrets_present: true,
    });
    expect(byTarget.cargo).toMatchObject({
      status: "refreshable",
      mis: "demo.user",
      session_expires_at: iso(NOW_SEC + 86_400),
      note: expect.stringContaining("modified_at"),
    });
    expect(byTarget.ones2).toMatchObject({
      status: "valid",
      mis: "demo.user",
      environment: "test",
      expires_at: iso(NOW_SEC - 3600 + 8 * 3600),
      mep_token_valid: true,
      mep_token_expires_at: iso(NOW_SEC - 10 * 3600 + 48 * 3600),
    });
    expect(byTarget.catpaw).toMatchObject({
      status: "valid",
      mis: "demo.user",
      expires_at: iso(NOW_SEC - 3600 + 12 * 3600),
    });
    expect(byTarget.oidc_root).toMatchObject({
      status: "valid",
      session_expires_at: iso(NOW_SEC + 86_400),
    });

    const serialized = JSON.stringify(result);
    for (const raw of [MTSSO_TOKEN, REFRESH_TOKEN, ATTESTATION, "FAKESIG", "mtssoprod"]) {
      expect(serialized).not.toContain(raw);
    }
    expect(serialized).not.toContain("FAKE_CIPHERTEXT_MUST_NOT_BE_READ");
  });

  it("reports missing, expired and corrupt stores with redacted errors", async () => {
    const vfs = virtualFs({
      files: {
        [TALOS_CONFIG]: `{"token":"${MTSSO_TOKEN}"`,
        [OIDC_ROOT_CONFIG]: `{"access_token":"${MTSSO_TOKEN}", broken`,
        [MTCURL_LOCAL_CONFIG]: JSON.stringify({ user: { mis: "demo.user" } }),
        [CARGO_CONFIG]: JSON.stringify({
          ssoTokens: {
            access_token: MTSSO_TOKEN,
            refresh_token: REFRESH_TOKEN,
            token_exchange_attestation: EXPIRED_ATTESTATION,
            modified_at: NOW_MS - 10 * 3600 * 1000,
          },
        }),
        [ONES2_CONFIG]: JSON.stringify({
          accessToken: MTSSO_TOKEN,
          refreshToken: REFRESH_TOKEN,
          ssoTokenUpdatedAt: NOW_MS - 80 * 3600 * 1000,
          oidcSession: { tokens: { token_exchange_attestation: EXPIRED_ATTESTATION } },
        }),
        [CATPAW_CONFIG]: JSON.stringify({
          ssoid: MTSSO_TOKEN,
          updatedAt: NOW_MS - 13 * 3600 * 1000,
        }),
      },
      executables: [],
    });
    const result = await ssoStatus({}, makeContext({ env: { PATH: "" }, deps: { fs: vfs.fs } }));
    const byTarget = Object.fromEntries(result.tools.map((entry) => [entry.target, entry]));
    expect(byTarget.plus?.status).toBe("missing");
    expect(byTarget.talos?.status).toBe("unreadable");
    expect(byTarget.mtcurl?.status).toBe("missing");
    expect(byTarget.mtcurl?.mis).toBe("demo.user");
    expect(byTarget.cargo?.status).toBe("expired");
    expect(byTarget.ones2?.status).toBe("expired");
    expect(byTarget.catpaw?.status).toBe("expired");
    expect(byTarget.oidc_root?.status).toBe("unreadable");
    expect(result.summary).toEqual({
      total: 7,
      valid: 0,
      refreshable: 0,
      expired: 3,
      missing: 2,
      unreadable: 2,
      unknown: 0,
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(MTSSO_TOKEN);
    expect(serialized).not.toContain(REFRESH_TOKEN);
    expect(serialized).not.toContain(EXPIRED_ATTESTATION);
    expect(serialized).not.toContain("invalid JSON at");
  });

  it("filters a single target when requested", async () => {
    const vfs = virtualFs({
      files: {
        [PLUS_CONFIG]: JSON.stringify({
          token: MTSSO_TOKEN,
          refreshToken: REFRESH_TOKEN,
          expiresAt: NOW_SEC + 3600,
          updated_at: NOW_SEC,
          operator: "demo.user",
        }),
      },
    });
    const result = await ssoStatus({ target: "plus" }, makeContext({ deps: { fs: vfs.fs } }));
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]?.target).toBe("plus");
    expect(result.summary.total).toBe(1);
    expect(result.summary.valid).toBe(1);
  });
});

describe("ssoDoctor", () => {
  it("resolves an SDK installed under nvm and warns when NODE_PATH is unset", async () => {
    const vfs = virtualFs({
      files: {
        [`${HOME}/.nvm/versions/node/v20.20.2/lib/node_modules/@mtfe/sso-web-oidc-cli/package.json`]:
          SDK_PACKAGE,
      },
      executables: [`${HOME}/.nvm/versions/node/v22.7.0/bin/node`],
    });
    const sdk = resolveOidcSdkInstallation({
      env: { PATH: "" },
      homeDir: HOME,
      deps: { fs: vfs.fs },
    });
    expect(sdk.found).toBe(true);
    expect(sdk.sdk_version).toBe("1.4.5");
    expect(sdk.recommended_node_path).toBe(`${HOME}/.nvm/versions/node/v20.20.2/lib/node_modules`);
    expect(sdk.sdk_root_dir).toBe(`${HOME}/.nvm/versions/node/v20.20.2/lib`);
    expect(sdk.current_node_path).toBe(`${HOME}/.nvm/versions/node/v22.7.0/bin/node`);
    expect(sdk.node_path_configured).toBe(false);
    expect(sdk.nvm_versions).toEqual(["v22.7.0", "v20.20.2"]);

    const doctor = await ssoDoctor(
      { ports: [] },
      makeContext({ env: { PATH: "" }, deps: { fs: vfs.fs } }),
    );
    expect(doctor.ok).toBe(true);
    expect(doctor.node_path).toMatchObject({
      current: null,
      configured: false,
      recommended: `${HOME}/.nvm/versions/node/v20.20.2/lib/node_modules`,
      active_node: `${HOME}/.nvm/versions/node/v22.7.0/bin/node`,
    });
    expect(doctor.node_path.nvm_versions).toEqual(["v22.7.0", "v20.20.2"]);
    const nodePathIssue = doctor.issues.find((issue) => issue.code === "node_path_unset");
    expect(nodePathIssue).toMatchObject({ severity: "warning" });
    expect(nodePathIssue?.fix).toContain("NODE_PATH=");
  });

  it("resolves the mtcurl-oidc SDK directory and honors configured NODE_PATH", async () => {
    const vfs = virtualFs({
      files: {
        [MTCURL_SDK_PACKAGE]: SDK_PACKAGE,
        [`/custom/node_modules/@mtfe/sso-web-oidc-cli/package.json`]: `{"version":"1.5.0"}`,
      },
    });
    const local = resolveOidcSdkInstallation({
      env: { PATH: "" },
      homeDir: HOME,
      deps: { fs: vfs.fs },
    });
    expect(local.found).toBe(true);
    expect(local.recommended_node_path).toBe(MTCURL_SDK_NODE_MODULES);
    expect(local.sdk_root_dir).toBe(`${HOME}/.local/share/mtcurl-oidc`);
    expect(local.node_path_configured).toBe(false);

    const configuredEnv = { PATH: "", NODE_PATH: "/custom/node_modules" };
    const configured = resolveOidcSdkInstallation({
      env: configuredEnv,
      homeDir: HOME,
      deps: { fs: vfs.fs },
    });
    expect(configured.found).toBe(true);
    expect(configured.sdk_version).toBe("1.5.0");
    expect(configured.recommended_node_path).toBe("/custom/node_modules");
    expect(configured.node_path_configured).toBe(true);
    expect(configured.searched_candidates[0]).toBe("/custom/node_modules");

    const doctor = await ssoDoctor(
      { ports: [] },
      makeContext({ env: configuredEnv, deps: { fs: vfs.fs } }),
    );
    expect(doctor.ok).toBe(true);
    expect(doctor.issues.some((issue) => issue.code === "node_path_unset")).toBe(false);
    expect(doctor.issues.some((issue) => issue.code === "node_path_sdk_missing")).toBe(false);
  });

  it("diagnoses mtsso-moa-local-exchange presence and never returns env secrets", async () => {
    const vfs = virtualFs({
      files: {
        [MTCURL_SDK_PACKAGE]: SDK_PACKAGE,
        [`${HOME}/.local/share/mtcurl-oidc/node_modules/@mtfe/mtsso-auth-official/package.json`]: `{"version":"1.0.10"}`,
        [`${HOME}/agent-config.json`]: "{}",
        [`${HOME}/.openclaw/sso/agent_info`]: "agent",
        [`${HOME}/.mtsso/agents/one.json`]: "{}",
        [`${HOME}/.mtsso/agents/two.json`]: "{}",
      },
      executables: ["/fake/bin/mtsso-moa-local-exchange"],
    });
    const env = {
      PATH: "/fake/bin",
      MTSSO_AGENT_CONFIG_PATH: `${HOME}/agent-config.json`,
      AGENT_SSO_CLIENT_ID: "demo-client-id",
      AGENT_SSO_CLIENT_SECRET: "DEMO_FAKE_SECRET_VALUE",
    };
    const present = await ssoDoctor({ ports: [] }, makeContext({ env, deps: { fs: vfs.fs } }));
    expect(present.mtsso_official).toMatchObject({
      installed: true,
      package_version: "1.0.10",
      moa_local_exchange_path: "/fake/bin/mtsso-moa-local-exchange",
      config: {
        mtsso_agent_config_path_set: true,
        mtsso_agent_config_path_target_exists: true,
        agent_sso_client_id_set: true,
        agent_sso_client_secret_set: true,
        openclaw_agent_info_exists: true,
        mtsso_agents_count: 2,
      },
    });
    expect(present.issues.some((issue) => issue.code === "mtsso_moa_local_exchange_missing")).toBe(
      false,
    );
    expect(JSON.stringify(present)).not.toContain("DEMO_FAKE_SECRET_VALUE");
    expect(JSON.stringify(present)).not.toContain("demo-client-id");

    const missingFs = virtualFs({
      files: {
        [MTCURL_SDK_PACKAGE]: SDK_PACKAGE,
        [`${HOME}/.local/share/mtcurl-oidc/node_modules/@mtfe/mtsso-auth-official/package.json`]: `{"version":"1.0.10"}`,
      },
      executables: [],
    });
    const missing = await ssoDoctor(
      { ports: [] },
      makeContext({
        env: { PATH: "/fake/bin" },
        deps: { fs: missingFs.fs },
      }),
    );
    expect(missing.mtsso_official.moa_local_exchange_path).toBeNull();
    const issue = missing.issues.find((entry) => entry.code === "mtsso_moa_local_exchange_missing");
    expect(issue).toMatchObject({ severity: "warning" });
    expect(issue?.fix).toContain("@mtfe/mtsso-auth-official");
  });

  it("parses and redacts the non-interactive mtsso feature probe", async () => {
    const vfs = virtualFs({
      files: {
        [MTCURL_SDK_PACKAGE]: SDK_PACKAGE,
        [`${HOME}/.local/share/mtcurl-oidc/node_modules/@mtfe/mtsso-auth-official/package.json`]: `{"version":"1.0.10"}`,
      },
      executables: ["/fake/bin/mtsso-moa-feature-probe"],
    });
    const calls: SsoCommandInvocation[] = [];
    const doctor = await ssoDoctor(
      { ports: [] },
      makeContext({
        env: { PATH: "/fake/bin", ELECTRON_RUN_AS_NODE: "1" },
        deps: {
          fs: vfs.fs,
          runCommand: async (input) => {
            calls.push(input);
            return commandResult({
              stdout: JSON.stringify({
                ok: true,
                support_type: "moa_wss_msgtype_120",
                connected_to_moa: true,
                reason: `ok Authorization: Bearer ${MTSSO_TOKEN}`,
              }),
            });
          },
        },
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "/fake/bin/mtsso-moa-feature-probe",
      args: [],
      timeoutMs: 5000,
    });
    expect(calls[0]?.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(doctor.mtsso_official.feature_probe).toMatchObject({
      available: true,
      support_type: "moa_wss_msgtype_120",
      connected_to_moa: true,
    });
    expect(doctor.mtsso_official.feature_probe.reason).toContain("[REDACTED");
    expect(JSON.stringify(doctor)).not.toContain(MTSSO_TOKEN);
  });

  it("detects a real occupied callback port and reports its owner", async () => {
    const vfs = virtualFs({
      files: { [MTCURL_SDK_PACKAGE]: SDK_PACKAGE },
    });
    const server = NodeNet.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const doctor = await ssoDoctor(
        { ports: [port] },
        makeContext({
          env: { PATH: "", NODE_PATH: MTCURL_SDK_NODE_MODULES },
          deps: {
            fs: vfs.fs,
            runCommand: async (input) => {
              if (input.command === "lsof") {
                return commandResult({ stdout: "p4242\ncnode\n" });
              }
              return commandResult({ exitCode: 1 });
            },
          },
        }),
      );
      expect(doctor.callback_ports).toEqual([
        { port, used_by: null, available: false, owner_hint: "node (pid 4242)" },
      ]);
      expect(doctor.issues.some((issue) => issue.code === "callback_port_in_use")).toBe(true);
      expect(doctor.ok).toBe(true);
      const serialized = JSON.stringify(doctor);
      expect(serialized).not.toContain("FAKE_TEST_TOKEN");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("treats empty NODE_PATH segments as unconfigured and warns", async () => {
    const vfs = virtualFs({ files: { [MTCURL_SDK_PACKAGE]: SDK_PACKAGE } });
    const env = { PATH: "", NODE_PATH: ":" };
    const sdk = resolveOidcSdkInstallation({
      env,
      homeDir: HOME,
      deps: { fs: vfs.fs },
    });
    expect(sdk.found).toBe(true);
    expect(sdk.node_path_configured).toBe(false);
    expect(sdk.searched_candidates).not.toContain(process.cwd());
    const doctor = await ssoDoctor({ ports: [] }, makeContext({ env, deps: { fs: vfs.fs } }));
    expect(doctor.node_path.configured).toBe(false);
    expect(doctor.issues.some((issue) => issue.code === "node_path_unset")).toBe(true);
  });

  it("resolves sibling node bins for nvm and Homebrew SDK locations", () => {
    expect(binDirForNodeModules(`${HOME}/.nvm/versions/node/v20.20.2/lib/node_modules`)).toBe(
      `${HOME}/.nvm/versions/node/v20.20.2/bin`,
    );
    expect(binDirForNodeModules("/opt/homebrew/lib/node_modules")).toBe("/opt/homebrew/bin");
    expect(binDirForNodeModules(`${HOME}/.local/share/mtcurl-oidc/node_modules`)).toBe(
      `${HOME}/.local/share/mtcurl-oidc/bin`,
    );

    const homebrew = virtualFs({
      files: { "/opt/homebrew/lib/node_modules/@mtfe/sso-web-oidc-cli/package.json": SDK_PACKAGE },
      executables: ["/opt/homebrew/bin/node"],
    });
    const homebrewSdk = resolveOidcSdkInstallation({
      env: { PATH: "" },
      homeDir: HOME,
      deps: { fs: homebrew.fs },
    });
    expect(homebrewSdk.recommended_node_path).toBe("/opt/homebrew/lib/node_modules");
    const homebrewNode = findModernNodeExecutable({ PATH: "" }, HOME, homebrewSdk, {
      fs: homebrew.fs,
    });
    expect(homebrewNode).toBe("/opt/homebrew/bin/node");
    expect(
      buildAugmentedNodeEnv({ PATH: "" }, HOME, homebrewSdk, { fs: homebrew.fs }).PATH?.split(
        ":",
      )[0],
    ).toBe("/opt/homebrew/bin");

    const nvm = virtualFs({
      files: { [MTCURL_SDK_PACKAGE]: SDK_PACKAGE },
      executables: ["/old/bin/node", `${HOME}/.nvm/versions/node/v20.20.2/bin/node`],
    });
    const nvmSdk = resolveOidcSdkInstallation({
      env: { PATH: "/old/bin" },
      homeDir: HOME,
      deps: { fs: nvm.fs },
    });
    expect(nvmSdk.recommended_node_path).toBe(MTCURL_SDK_NODE_MODULES);
    expect(findModernNodeExecutable({ PATH: "/old/bin" }, HOME, nvmSdk, { fs: nvm.fs })).toBe(
      `${HOME}/.nvm/versions/node/v20.20.2/bin/node`,
    );
    const augmented = buildAugmentedNodeEnv({ PATH: "/old/bin" }, HOME, nvmSdk, {
      fs: nvm.fs,
    });
    const pathEntries = (augmented.PATH ?? "").split(":");
    expect(pathEntries.indexOf(`${HOME}/.nvm/versions/node/v20.20.2/bin`)).toBeGreaterThanOrEqual(
      0,
    );
    expect(pathEntries.indexOf(`${HOME}/.nvm/versions/node/v20.20.2/bin`)).toBeLessThan(
      pathEntries.indexOf("/old/bin"),
    );
  });

  it("maps callback ports to the tools that own them", async () => {
    const vfs = virtualFs({});
    const doctor = await ssoDoctor(
      { ports: [8080, 9152, 27890] },
      makeContext({
        env: { PATH: "" },
        deps: {
          fs: vfs.fs,
          probePort: async (port) => ({ port, available: true, owner_hint: null }),
        },
      }),
    );
    expect(doctor.callback_ports.map((entry) => [entry.port, entry.used_by])).toEqual([
      [8080, "plus-cli / ones2"],
      [9152, "sso-oidc / mtcurl / T3 OIDC"],
      [27890, "cargo-cli"],
    ]);
    expect(doctor.ok).toBe(false);
    expect(doctor.issues.some((issue) => issue.code === "oidc_sdk_not_found")).toBe(true);
  });
});

describe("ssoRefresh", () => {
  const sdkFixtures = {
    files: {
      [MTCURL_SDK_PACKAGE]: SDK_PACKAGE,
    },
    executables: [MTCURL_NODE],
  };

  it("fails fast when the OIDC SDK is missing", async () => {
    const vfs = virtualFs({});
    const calls: SsoCommandInvocation[] = [];
    const result = await ssoRefresh(
      { target: "plus" },
      makeContext({
        env: { PATH: "" },
        deps: {
          fs: vfs.fs,
          runCommand: async (input) => {
            calls.push(input);
            return commandResult();
          },
        },
      }),
    );
    expect(result).toMatchObject({
      target: "plus",
      ok: false,
      error_code: "sdk_not_found",
    });
    expect(result.suggestion).toContain("@mtfe/sso-web-oidc-cli");
    expect(calls).toHaveLength(0);
  });

  it("fails fast when the callback port is already in use", async () => {
    const vfs = virtualFs(sdkFixtures);
    const calls: SsoCommandInvocation[] = [];
    const result = await ssoRefresh(
      { target: "plus" },
      makeContext({
        env: { PATH: "" },
        deps: {
          fs: vfs.fs,
          probePort: async (port) => ({
            port,
            available: false,
            owner_hint: "node (pid 777)",
          }),
          runCommand: async (input) => {
            calls.push(input);
            return commandResult();
          },
        },
      }),
    );
    expect(result).toMatchObject({
      target: "plus",
      ok: false,
      error_code: "port_in_use",
      port: 8080,
      occupied_by: "node (pid 777)",
    });
    expect(result.suggestion).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("redacts tokens printed by the login subprocess on success", async () => {
    const vfs = virtualFs(sdkFixtures);
    const calls: SsoCommandInvocation[] = [];
    const result = await ssoRefresh(
      { target: "plus" },
      makeContext({
        env: { PATH: "", ELECTRON_RUN_AS_NODE: "1" },
        deps: {
          fs: vfs.fs,
          probePort: async (port) => ({ port, available: true, owner_hint: null }),
          runCommand: async (input) => {
            calls.push(input);
            vfs.setFile(
              PLUS_CONFIG,
              JSON.stringify({
                token: MTSSO_TOKEN,
                refreshToken: REFRESH_TOKEN,
                expiresAt: NOW_SEC + 3600,
                updated_at: NOW_SEC - 10,
                operator: "demo.user",
              }),
            );
            return commandResult({
              stdout: JSON.stringify({
                success: true,
                token: MTSSO_TOKEN,
                refreshToken: REFRESH_TOKEN,
              }),
              stderr: `[Browser SSO] Authorization: Bearer ${MTSSO_TOKEN}`,
            });
          },
        },
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe(MTCURL_NODE);
    expect(calls[0]?.args.slice(0, 2)).toEqual(["--no-deprecation", "-e"]);
    expect(calls[0]?.env?.NODE_PATH).toContain(MTCURL_SDK_NODE_MODULES);
    expect(calls[0]?.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(result).toMatchObject({
      target: "plus",
      ok: true,
      mis: "demo.user",
      expires_at: iso(NOW_SEC + 3600),
    });
    expect(result.stdout).toContain("[REDACTED");
    expect(result.stderr).toContain("[REDACTED");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(MTSSO_TOKEN);
    expect(serialized).not.toContain(REFRESH_TOKEN);
    expect(serialized).not.toContain("mtssoprod");
  });

  it("fails fast with empty_credential when the command exits zero without valid credentials", async () => {
    const vfs = virtualFs(sdkFixtures);
    const result = await ssoRefresh(
      { target: "plus" },
      makeContext({
        env: { PATH: "" },
        deps: {
          fs: vfs.fs,
          probePort: async (port) => ({ port, available: true, owner_hint: null }),
          runCommand: async () =>
            commandResult({
              stdout: JSON.stringify({ success: true, token: MTSSO_TOKEN }),
              stderr: `stored ${REFRESH_TOKEN}`,
            }),
        },
      }),
    );
    expect(result).toMatchObject({
      target: "plus",
      ok: false,
      error_code: "empty_credential",
    });
    expect(result.suggestion).toBeTruthy();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(MTSSO_TOKEN);
    expect(serialized).not.toContain(REFRESH_TOKEN);
  });

  it("annotates every uninstalled target in all mode", async () => {
    const vfs = virtualFs({});
    const calls: SsoCommandInvocation[] = [];
    const result = await ssoRefresh(
      { target: "all", timeout_seconds: 30 },
      makeContext({
        env: { PATH: "" },
        deps: {
          fs: vfs.fs,
          probePort: async (port) => ({ port, available: true, owner_hint: null }),
          runCommand: async (input) => {
            calls.push(input);
            return commandResult();
          },
        },
      }),
    );
    expect(result.target).toBe("all");
    expect(result.ok).toBe(false);
    const results = result.results ?? [];
    expect(results.map((entry) => entry.target)).toEqual(["plus", "mtcurl", "ones2", "cargo"]);
    expect(results.map((entry) => entry.error_code)).toEqual([
      "sdk_not_found",
      "cli_not_found",
      "cli_not_found",
      "cli_not_found",
    ]);
    for (const entry of results) expect(entry.suggestion).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("parses ISO-8601 mtcurl expiries with an explicit timezone without shifting", async () => {
    const vfs = virtualFs({
      files: { [MTCURL_LOCAL_CONFIG]: JSON.stringify({ user: { mis: "demo.user" } }) },
      executables: ["/fake/bin/mtcurl"],
    });
    const run = (expiresAt: string) =>
      ssoStatus(
        { target: "mtcurl" },
        makeContext({
          env: { PATH: "/fake/bin" },
          deps: {
            fs: vfs.fs,
            runCommand: async () =>
              commandResult({
                stdout: JSON.stringify({
                  logged_in: true,
                  environment: "PROD",
                  expires_at: expiresAt,
                }),
              }),
          },
        }),
      );
    for (const isoValue of ["2030-01-02T03:04:05Z", "2030-01-02T03:04:05+00:00"]) {
      const result = await run(isoValue);
      expect(result.tools[0]).toMatchObject({
        target: "mtcurl",
        status: "valid",
        expires_at: "2030-01-02T03:04:05.000Z",
      });
    }
  });

  it("verifies the requested talos credential instead of plus", async () => {
    const vfs = virtualFs({
      files: {
        ...sdkFixtures.files,
        [PLUS_CONFIG]: JSON.stringify({
          token: MTSSO_TOKEN,
          refreshToken: REFRESH_TOKEN,
          expiresAt: NOW_SEC + 3600,
          updated_at: NOW_SEC - 10,
          operator: "demo.user",
        }),
      },
      executables: sdkFixtures.executables,
    });
    const missing = await ssoRefresh(
      { target: "talos" },
      makeContext({
        env: { PATH: "" },
        deps: {
          fs: vfs.fs,
          probePort: async (port) => ({ port, available: true, owner_hint: null }),
          runCommand: async () => commandResult(),
        },
      }),
    );
    expect(missing).toMatchObject({ target: "talos", ok: false, error_code: "empty_credential" });

    vfs.setFile(
      TALOS_CONFIG,
      JSON.stringify({
        ssoTokens: {
          plus: { accessToken: MTSSO_TOKEN, expiresAt: NOW_SEC - 100 },
        },
      }),
    );
    const expired = await ssoRefresh(
      { target: "talos" },
      makeContext({
        env: { PATH: "" },
        deps: {
          fs: vfs.fs,
          probePort: async (port) => ({ port, available: true, owner_hint: null }),
          runCommand: async () => commandResult(),
        },
      }),
    );
    expect(expired).toMatchObject({
      target: "talos",
      ok: false,
      error_code: "credential_invalid",
    });
  });

  it("fails mtcurl refresh on command error or timeout even when the old credential is valid", async () => {
    const vfs = virtualFs({
      files: {
        ...sdkFixtures.files,
        [MTCURL_LOCAL_CONFIG]: JSON.stringify({ user: { mis: "demo.user" } }),
      },
      executables: [...sdkFixtures.executables, "/fake/bin/mtcurl"],
    });
    const runRefresh = (outcome: Partial<SsoCommandResult>) =>
      ssoRefresh(
        { target: "mtcurl", timeout_seconds: 15 },
        makeContext({
          env: { PATH: "/fake/bin" },
          deps: {
            fs: vfs.fs,
            probePort: async (port) => ({ port, available: true, owner_hint: null }),
            runCommand: async (input) => {
              if (input.args.includes("--auth-status")) {
                return commandResult({
                  stdout: JSON.stringify({
                    logged_in: true,
                    environment: "PROD",
                    expires_at: MT_CURL_EXPIRES_LOCAL,
                  }),
                });
              }
              return commandResult(outcome);
            },
          },
        }),
      );
    expect(await runRefresh({ exitCode: 1 })).toMatchObject({
      target: "mtcurl",
      ok: false,
      error_code: "refresh_failed",
    });
    expect(await runRefresh({ exitCode: 0, timedOut: true })).toMatchObject({
      target: "mtcurl",
      ok: false,
      error_code: "refresh_timeout",
    });
  });

  it("fails ones2 and cargo refreshes when the command fails or times out with a valid old credential", async () => {
    const vfs = virtualFs({
      files: {
        ...sdkFixtures.files,
        [ONES2_CONFIG]: JSON.stringify({
          accessToken: MTSSO_TOKEN,
          refreshToken: REFRESH_TOKEN,
          ssoTokenUpdatedAt: NOW_MS - 3600 * 1000,
          operator: "demo.user",
        }),
        [CARGO_CONFIG]: JSON.stringify({
          ssoTokens: {
            access_token: MTSSO_TOKEN,
            refresh_token: REFRESH_TOKEN,
            modified_at: NOW_MS - 3600 * 1000,
          },
          operator: "demo.user",
        }),
      },
      executables: [...sdkFixtures.executables, "/fake/bin/ones2", "/fake/bin/cargo-cli"],
    });
    const runTarget = (target: "ones2" | "cargo", outcome: Partial<SsoCommandResult>) =>
      ssoRefresh(
        { target, timeout_seconds: 15 },
        makeContext({
          env: { PATH: "/fake/bin" },
          deps: {
            fs: vfs.fs,
            probePort: async (port) => ({ port, available: true, owner_hint: null }),
            runCommand: async () => commandResult(outcome),
          },
        }),
      );
    for (const target of ["ones2", "cargo"] as const) {
      expect(await runTarget(target, { exitCode: 1 })).toMatchObject({
        target,
        ok: false,
        error_code: "refresh_failed",
      });
      expect(await runTarget(target, { exitCode: 0, timedOut: true })).toMatchObject({
        target,
        ok: false,
        error_code: "refresh_timeout",
      });
    }
  });

  it("refreshes ones2 silently when the refresh token window is still valid", async () => {
    const ones2Bin = "/fake/bin/ones2";
    const vfs = virtualFs({
      files: {
        ...sdkFixtures.files,
        [ONES2_CONFIG]: JSON.stringify({
          accessToken: MTSSO_TOKEN,
          refreshToken: REFRESH_TOKEN,
          ssoTokenUpdatedAt: NOW_MS - 10 * 3600 * 1000,
          operator: "demo.user",
          oidcSession: { tokens: { token_exchange_attestation: EXPIRED_ATTESTATION } },
        }),
      },
      executables: [...sdkFixtures.executables, ones2Bin],
    });
    let probeCalled = false;
    const calls: SsoCommandInvocation[] = [];
    const result = await ssoRefresh(
      { target: "ones2" },
      makeContext({
        env: { PATH: "/fake/bin" },
        deps: {
          fs: vfs.fs,
          probePort: async (port) => {
            probeCalled = true;
            return { port, available: false, owner_hint: "blocker" };
          },
          runCommand: async (input) => {
            calls.push(input);
            vfs.setFile(
              ONES2_CONFIG,
              JSON.stringify({
                accessToken: MTSSO_TOKEN,
                refreshToken: REFRESH_TOKEN,
                ssoTokenUpdatedAt: NOW_MS,
                operator: "demo.user",
              }),
            );
            return commandResult({ stdout: `token=${MTSSO_TOKEN}` });
          },
        },
      }),
    );
    expect(probeCalled).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: ones2Bin, args: ["sso", "refresh"] });
    expect(result).toMatchObject({ target: "ones2", ok: true, mis: "demo.user" });
    expect(JSON.stringify(result)).not.toContain(MTSSO_TOKEN);
  });

  it("runs the inline login script and preserves storage-written OIDC tokens", async () => {
    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sso-login-"));
    const homeDir = NodePath.join(tempRoot, "home");
    const nodeModules = NodePath.join(tempRoot, "node_modules");
    const sdkDir = NodePath.join(nodeModules, "@mtfe", "sso-web-oidc-cli");
    NodeFS.mkdirSync(sdkDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sdkDir, "package.json"), SDK_PACKAGE);
    NodeFS.writeFileSync(
      NodePath.join(sdkDir, "index.js"),
      `
class SSOCliClient {
  constructor(options) {
    this.options = options;
  }
  async login() {
    const existing = (await this.options.tokenStorage.get()) || {};
    await this.options.tokenStorage.set({
      ...existing,
      token_exchange_attestation: "STUB_ATTESTATION_TOKEN",
      id_token: "STUB_ID_TOKEN_VALUE",
    });
    return {
      access_token: ${JSON.stringify(MTSSO_TOKEN)},
      refresh_token: ${JSON.stringify(REFRESH_TOKEN)},
      expires_in: 3600,
    };
  }
}
const SSOAccessEnvType = { test: "test", product: "product" };
module.exports = { SSOCliClient, SSOAccessEnvType };
`,
    );
    try {
      const result = await ssoRefresh(
        { target: "plus" },
        makeContext({
          homeDir,
          env: {
            PATH: NodePath.dirname(process.execPath),
            NODE_PATH: nodeModules,
            HOME: homeDir,
          },
          deps: {
            now: () => 1_700_000_000_000,
            probePort: async (port) => ({ port, available: true, owner_hint: null }),
          },
        }),
      );
      expect(result).toMatchObject({ target: "plus", ok: true, mis: "demo.user" });

      const talosDir = NodePath.join(homeDir, ".config", "talos-cli-nodejs");
      const tokenFile = NodePath.join(talosDir, "sso-token.json");
      const plusDir = NodePath.join(homeDir, ".config", "plus-cli");
      const token = JSON.parse(NodeFS.readFileSync(tokenFile, "utf8")) as Record<string, unknown>;
      expect(token).toMatchObject({
        access_token: MTSSO_TOKEN,
        refresh_token: REFRESH_TOKEN,
        token_exchange_attestation: "STUB_ATTESTATION_TOKEN",
        id_token: "STUB_ID_TOKEN_VALUE",
      });
      expect(NodeFS.statSync(tokenFile).mode & 0o777).toBe(0o600);
      expect(NodeFS.statSync(talosDir).mode & 0o777).toBe(0o700);
      expect(NodeFS.statSync(NodePath.join(plusDir, "config.json")).mode & 0o777).toBe(0o600);
      expect(NodeFS.statSync(plusDir).mode & 0o777).toBe(0o700);
      expect(NodeFS.readdirSync(talosDir).some((name) => name.includes(".tmp."))).toBe(false);
      expect(NodeFS.readdirSync(plusDir).some((name) => name.includes(".tmp."))).toBe(false);
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("SSO subprocess cleanup", () => {
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  const awaitWithTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- a watchdog for a hung child subprocess, not a wait for a milestone; it must never fire.
          timer = setTimeout(() => reject(new Error("timed out waiting for cleanup")), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const waitUntil = async (condition: () => boolean, timeoutMs: number): Promise<boolean> => {
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- a watchdog deadline for a real subprocess fixture, not an elapsed-time assertion.
    const deadline = Date.now() + timeoutMs;
    // oxlint-disable-next-line t3code/no-polling-loop-in-tests, t3code/no-wall-clock-in-tests -- polls real OS process liveness after SIGKILL; no event marks init reaping a reparented grandchild.
    while (Date.now() < deadline) {
      if (condition()) return true;
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- yields to the OS for the child fixture; no event marks init reaping the grandchild.
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return condition();
  };

  it("kills a detached child and its pipe-holding grandchild and restores signal listeners", async () => {
    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sso-subprocess-"));
    const infoFile = NodePath.join(tempRoot, "pids.json");
    const baselineSigterm = process.listenerCount("SIGTERM");
    const baselineSigint = process.listenerCount("SIGINT");
    const runCommand = resolveMeituanSsoDeps().runCommand;
    const childScript = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const infoFile = process.argv[process.argv.length - 1];
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: ["ignore", "inherit", "inherit"],
});
fs.writeFileSync(
  infoFile,
  JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }),
);
setInterval(() => {}, 1000);
`;
    let childPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      const resultPromise = runCommand({
        command: process.execPath,
        args: ["-e", childScript, infoFile],
        timeoutMs: 60_000,
        maxOutputBytes: 4096,
      });
      const infoReady = await waitUntil(() => {
        try {
          return JSON.parse(NodeFS.readFileSync(infoFile, "utf8")).grandchildPid !== undefined;
        } catch {
          return false;
        }
      }, 5000);
      expect(infoReady).toBe(true);
      const info = JSON.parse(NodeFS.readFileSync(infoFile, "utf8")) as {
        childPid: number;
        grandchildPid: number;
      };
      childPid = info.childPid;
      grandchildPid = info.grandchildPid;
      expect(isAlive(childPid)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);
      expect(process.listenerCount("SIGTERM")).toBeGreaterThan(baselineSigterm);

      terminateActiveSsoSubprocesses();
      const result = await awaitWithTimeout(resultPromise, 5000);
      expect(result.timedOut).toBe(false);
      expect(await waitUntil(() => !isAlive(childPid!) && !isAlive(grandchildPid!), 5000)).toBe(
        true,
      );
      expect(process.listenerCount("SIGTERM")).toBe(baselineSigterm);
      expect(process.listenerCount("SIGINT")).toBe(baselineSigint);
    } finally {
      terminateActiveSsoSubprocesses();
      for (const pid of [childPid, grandchildPid]) {
        if (pid !== undefined && isAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
