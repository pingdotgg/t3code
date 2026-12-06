// @effect-diagnostics nodeBuiltinImport:off - Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { assertConnectBuildConfig, loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_JWT_TEMPLATE=template_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nT3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_local\nT3CODE_CLERK_JWT_TEMPLATE=template_local\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nT3CODE_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).T3CODE_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
          T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          T3CODE_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
      VITE_CLERK_JWT_TEMPLATE: "template_ci",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template_ci",
      T3CODE_RELAY_URL: "https://ci.example.test",
      VITE_T3CODE_RELAY_URL: "https://ci.example.test",
    });
  });
});

describe("assertConnectBuildConfig", () => {
  it("rejects missing and malformed settings and accepts the public build configuration", () => {
    const repoRoot = makeTemporaryDirectory();
    const validate = (env: ReturnType<typeof loadRepoEnv>) =>
      assertConnectBuildConfig(env, isSecureRelayUrl);
    expect(() => validate(loadRepoEnv({ baseEnv: {}, repoRoot }))).toThrow(
      /T3CODE_CLERK_PUBLISHABLE_KEY, T3CODE_CLERK_JWT_TEMPLATE, T3CODE_RELAY_URL/,
    );

    const config = loadRepoEnv({
      baseEnv: {
        EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("clerk.example.test$")}`,
        EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "t3-relay",
        T3CODE_RELAY_URL: "https://relay.example.test",
      },
      repoRoot,
    });
    expect(() => validate(config)).not.toThrow();
    expect(() =>
      validate({
        ...config,
        T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_placeholder",
        T3CODE_RELAY_URL: "http://relay.example.test",
      }),
    ).toThrow(/T3CODE_CLERK_PUBLISHABLE_KEY, T3CODE_RELAY_URL/);
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
